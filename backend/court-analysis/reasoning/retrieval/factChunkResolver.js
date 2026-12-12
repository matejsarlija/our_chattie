'use strict';

const FACT_FIELDS = ['documentParties', 'amounts', 'propertyFlow', 'proceduralEvents'];

// Diacritic/case-folded, punctuation-spacing-tolerant normalization for quote
// matching. Matching runs against the ORIGINAL text, so the resulting regex
// spans map back to true original offsets (unlike a normalized-string search).
function normalizeQuoteForMatch(quote) {
    return String(quote || '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\|/g, ' ')
        .replace(/\s+([,.;:!?)\]])/g, '$1')
        .replace(/([(\[])\s+/g, '$1')
        .replace(/\b01b\b/g, 'oib')
        .replace(/\bolb\b/g, 'oib')
        .replace(/\b0ib\b/g, 'oib')
        .replace(/\s+/g, ' ')
        .trim();
}

// Letters that OCR commonly confuses with digits or each other, expanded into
// char classes so the match stays diacritic- and OCR-tolerant.
const FLEX_CHAR_CLASS = { c: 'cčć', s: 'sš', z: 'zž', d: 'dđ', o: 'o0', i: 'i1l' };

function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const MAX_QUOTE_PATTERN_CHARS = 220;

// Builds a regex over the ORIGINAL text from a normalized quote: whitespace runs
// become [\s|]+ (line wraps, Markdown pipes), punctuation is matched with
// optional non-overlapping whitespace ("28 , OIB:" vs "28, OIB:"), and letters
// use diacritic/OCR-tolerant classes. Capped to avoid backtracking on long misses.
function quoteMatchPattern(quote) {
    const normalized = normalizeQuoteForMatch(quote).slice(0, MAX_QUOTE_PATTERN_CHARS).trim();
    if (!normalized) return null;
    const tokens = [];
    for (let i = 0; i < normalized.length; i += 1) {
        const ch = normalized[i];
        if (/\s/.test(ch)) {
            if (tokens[tokens.length - 1] !== '[\\s|]+') tokens.push('[\\s|]+');
        } else if (/[a-z0-9]/.test(ch)) {
            const cls = FLEX_CHAR_CLASS[ch];
            tokens.push(cls ? `[${cls}]` : ch);
        } else {
            const prevIsSpace = tokens[tokens.length - 1] === '[\\s|]+';
            const nextIsSpace = i + 1 < normalized.length && /\s/.test(normalized[i + 1]);
            const left = prevIsSpace ? '' : '[\\s|]*';
            const right = nextIsSpace ? '' : '[\\s|]*';
            tokens.push(`${left}${escapeRegExp(ch)}${right}`);
        }
    }
    return tokens.join('');
}

function segmentBounds(text, segment) {
    const lower = Math.max(0, Number.isFinite(segment?.startIndex) ? segment.startIndex : 0);
    const upper = Math.min(text.length, Number.isFinite(segment?.endIndex) ? segment.endIndex : text.length);
    return { lower, upper };
}

function findQuoteSpan(text, quote, lower, upper) {
    if (!quote) return null;
    const match = text.indexOf(quote, lower);
    if (match >= 0 && match < upper) return { start: match, end: Math.min(text.length, match + quote.length) };
    const pattern = quoteMatchPattern(quote);
    if (!pattern) return null;
    const slice = text.slice(lower, upper);
    const re = new RegExp(pattern, 'iu');
    const m = re.exec(slice);
    if (m) return { start: lower + m.index, end: lower + m.index + m[0].length };
    return null;
}

// Safe anchor fallback: an exact 11-digit OIB (digit groups may be separated by
// spaces/hyphens in the source) or the party/creditor name, searched within the
// fact's own segment bounds. Never defaults to chunk 0 — returns null on miss.
function findAnchorSpan(text, fact, lower, upper) {
    const slice = text.slice(lower, upper);
    if (!slice) return null;
    const oibCandidates = [];
    for (const key of ['oib', 'recipientOib', 'payerOib']) {
        if (typeof fact?.[key] === 'string' && /^\d{11}$/.test(fact[key])) oibCandidates.push(fact[key]);
    }
    for (const match of String(fact?.quote || '').matchAll(/\b\d{11}\b/g)) {
        oibCandidates.push(match[0]);
    }
    for (const oib of [...new Set(oibCandidates)]) {
        const pattern = oib.split('').join('[\\s-]*');
        const re = new RegExp(`(?<![0-9])${pattern}(?![0-9])`);
        const m = re.exec(slice);
        if (m) return { start: lower + m.index, end: lower + m.index + m[0].length, anchor: 'oib' };
    }
    const name = String(fact?.recipientName || fact?.creditor || fact?.name || '').trim();
    if (name.length >= 4) {
        const pattern = quoteMatchPattern(name);
        if (pattern) {
            const re = new RegExp(pattern, 'iu');
            const m = re.exec(slice);
            if (m) return { start: lower + m.index, end: lower + m.index + m[0].length, anchor: 'party-name' };
        }
    }
    return null;
}

function resolveFactRetrievalChunkIds(aiResult, retrievalChunks, fullText, segments = []) {
    const text = String(fullText || '');
    if (!aiResult || !Array.isArray(retrievalChunks) || retrievalChunks.length === 0) return aiResult;
    const segmentFor = (fact) => segments.find((segment) => segment?.id === fact?.sourceChunkId) || null;
    for (const field of FACT_FIELDS) {
        if (!Array.isArray(aiResult[field])) continue;
        aiResult[field] = aiResult[field].map((fact) => {
            if (!fact || typeof fact !== 'object') return fact;
            const { lower, upper } = segmentBounds(text, segmentFor(fact));
            const span = findQuoteSpan(text, fact.quote, lower, upper) || findAnchorSpan(text, fact, lower, upper);
            if (!span) {
                return { ...fact, sourceChunkId: null, sourceStartIndex: null, sourceEndIndex: null };
            }
            const candidates = retrievalChunks.map((chunk) => {
                const start = Number(chunk.metadata?.startIndex) || 0;
                const end = Number(chunk.metadata?.endIndex) || start + chunk.text.length;
                const overlap = Math.max(0, Math.min(end, span.end) - Math.max(start, span.start));
                return { chunk, start, end, overlap };
            });
            const selected = candidates.sort((a, b) => b.overlap - a.overlap)[0];
            if (!selected || selected.overlap <= 0) {
                return { ...fact, sourceChunkId: null, sourceStartIndex: null, sourceEndIndex: null };
            }
            let startIndex = Math.max(0, span.start - selected.start);
            let endIndex = Math.min(selected.chunk.text.length, span.end - selected.start);
            if (endIndex <= startIndex) { startIndex = 0; endIndex = Math.min(1, selected.chunk.text.length); }
            return { ...fact, sourceChunkId: selected.chunk.id, sourceStartIndex: startIndex, sourceEndIndex: endIndex };
        });
    }
    return aiResult;
}

module.exports = { resolveFactRetrievalChunkIds };
