'use strict';

const FACT_FIELDS = ['documentParties', 'amounts', 'propertyFlow', 'proceduralEvents'];

// Diacritic/case-folded, punctuation-spacing-tolerant normalization for quote
// matching. Matching runs against the ORIGINAL text, so the resulting regex
// spans map back to true original offsets (unlike a normalized-string search).
// Wave 2: NFKD is symmetric — superscripts (m² → m2), typographic dashes and
// quotes, and ellipses (…) are folded here and mirrored in the match classes.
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

// NFKD folds ² → 2, but the SOURCE still carries ²; mirror that in the class.
const SUPERSCRIPT_DIGITS = { 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹' };
const DASH_CLASS = '-–—−';
const QUOTE_CLASS = '"“”\'‘’„«»';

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
        } else if (/\.{3}/.test(normalized.slice(i, i + 3))) {
            // ellipsis ("..." after NFKD, or "…" kept by folding) in quote or source
            tokens.push('(?:\\.\\.\\.|…)');
            i += 2;
        } else if (/[a-z0-9]/.test(ch)) {
            const cls = FLEX_CHAR_CLASS[ch];
            const superscript = SUPERSCRIPT_DIGITS[ch];
            tokens.push(cls ? `[${cls}${superscript || ''}]` : (superscript ? `[${ch}${superscript}]` : ch));
        } else if (ch === '-') {
            tokens.push(DASH_CLASS);
        } else if (ch === '"' || ch === "'") {
            tokens.push(`[${QUOTE_CLASS}]`);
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

// Splits a quote on ellipsis markers ("..." / "…") into ordered fragments so
// trimmed quotes match the longest fragments within the segment bounds.
function splitQuoteOnEllipsis(quote) {
    const normalized = normalizeQuoteForMatch(quote);
    const fragments = normalized.split(/\.{3,}|…/).map((fragment) => fragment.trim()).filter(Boolean);
    return fragments.length > 1 ? fragments : null;
}

// Finds the ordered ellipsis fragments inside [lower, upper); the returned
// span covers from the first fragment's start to the last fragment's end.
function findEllipsisSpan(text, quote, lower, upper) {
    const fragments = splitQuoteOnEllipsis(quote);
    if (!fragments) return null;
    let cursor = lower;
    let firstStart = null;
    let lastEnd = null;
    for (const fragment of fragments) {
        const pattern = quoteMatchPattern(fragment);
        if (!pattern) return null;
        const re = new RegExp(pattern, 'iu');
        const slice = text.slice(cursor, upper);
        const match = re.exec(slice);
        if (!match) return null;
        const start = cursor + match.index;
        const end = start + match[0].length;
        if (firstStart === null) firstStart = start;
        lastEnd = end;
        cursor = end;
    }
    if (firstStart === null || lastEnd === null || lastEnd <= firstStart) return null;
    return { start: firstStart, end: lastEnd, anchor: 'ellipsis' };
}

// Normalizes a source slice with an offset map back to the ORIGINAL text, so
// the token-window fallback can scan NFKD-folded text yet still return true
// original offsets.
function buildNormalizedSlice(text, lower, upper) {
    const normChars = [];
    const map = [];
    for (let i = lower; i < upper; i += 1) {
        const folded = text[i].normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
        for (const ch of folded) {
            normChars.push(ch);
            map.push(i);
        }
    }
    return { norm: normChars.join(''), map };
}

// Token-window span localization: any quote that passed isQuoteGrounded's 80%
// token-overlap check resolves here to the highest-density matching window
// inside [lower, upper) instead of returning null.
function findTokenWindowSpan(text, quote, lower, upper, sliceCache = null) {
    const quoteNorm = normalizeQuoteForMatch(quote);
    const quoteTokens = quoteNorm.split(/[^a-z0-9]+/).filter((token) => token.length >= 3);
    if (quoteTokens.length < 3) return null;
    const quoteTokenSet = new Map();
    for (const token of quoteTokens) quoteTokenSet.set(token, (quoteTokenSet.get(token) || 0) + 1);
    const cacheKey = `${lower}:${upper}`;
    let slice = sliceCache?.get(cacheKey);
    if (!slice && sliceCache) {
        slice = buildNormalizedSlice(text, lower, upper);
        sliceCache.set(cacheKey, slice);
    }
    if (!slice) slice = buildNormalizedSlice(text, lower, upper);
    const { norm, map } = slice;
    if (!norm) return null;
    // token positions in the normalized slice
    const tokenSpans = [];
    for (const match of norm.matchAll(/[a-z0-9]{3,}/g)) {
        tokenSpans.push({ token: match[0], start: match.index, end: match.index + match[0].length });
    }
    if (tokenSpans.length < quoteTokens.length) return null;
    const windowTokens = Math.min(tokenSpans.length, Math.max(quoteTokens.length, Math.ceil(quoteTokens.length * 1.5)));
    // Anchor candidate windows on occurrences of quote tokens instead of
    // sliding over every token position (keeps large documents cheap:
    // O(occurrences x window) instead of O(tokens x window)). A window with
    // density >= 0.8 must contain at least one quote token.
    const candidates = [];
    for (let i = 0; i < tokenSpans.length; i += 1) {
        if (quoteTokenSet.has(tokenSpans[i].token)) candidates.push(i);
    }
    let best = null;
    const evaluate = (tokenStartIndex) => {
        if (tokenStartIndex < 0 || tokenStartIndex + windowTokens > tokenSpans.length) return;
        const counts = new Map();
        for (let i = tokenStartIndex; i < tokenStartIndex + windowTokens; i += 1) {
            const token = tokenSpans[i].token;
            if (quoteTokenSet.has(token)) counts.set(token, (counts.get(token) || 0) + 1);
        }
        let hits = 0;
        for (const [token, needed] of quoteTokenSet) hits += Math.min(needed, counts.get(token) || 0);
        const density = hits / quoteTokens.length;
        if (!best || density > best.density) {
            best = {
                density,
                start: map[tokenSpans[tokenStartIndex].start],
                end: map[Math.min(map.length - 1, tokenSpans[tokenStartIndex + windowTokens - 1].end - 1)] + 1,
            };
        }
    };
    for (const idx of candidates) {
        // the best window ends at or after this occurrence
        for (let back = 0; back < windowTokens; back += 1) evaluate(idx - back);
    }
    if (!best && candidates.length === 0) return null;
    if (!best || best.density < 0.8) return null;
    return { start: best.start, end: Math.max(best.end, best.start + 1), anchor: 'token-window' };
}

function segmentBounds(text, segment) {
    const lower = Math.max(0, Number.isFinite(segment?.startIndex) ? segment.startIndex : 0);
    const upper = Math.min(text.length, Number.isFinite(segment?.endIndex) ? segment.endIndex : text.length);
    return { lower, upper };
}

function findQuoteSpan(text, quote, lower, upper, sliceCache = null) {
    if (!quote) return null;
    const match = text.indexOf(quote, lower);
    if (match >= 0 && match < upper) return { start: match, end: Math.min(text.length, match + quote.length) };
    // Wave 2: ellipsis-split fragments (quote trimmed with "..." / "…") match
    // the longest ordered fragments within the segment bounds.
    const ellipsisSpan = findEllipsisSpan(text, quote, lower, upper);
    if (ellipsisSpan) return ellipsisSpan;
    const pattern = quoteMatchPattern(quote);
    if (!pattern) return null;
    const slice = text.slice(lower, upper);
    const re = new RegExp(pattern, 'iu');
    const m = re.exec(slice);
    if (m) return { start: lower + m.index, end: lower + m.index + m[0].length };
    // Wave 2: token-window span localization fallback — any quote that passed
    // isQuoteGrounded's 80% token-overlap check resolves to the highest-density
    // matching span inside its segment instead of null.
    return findTokenWindowSpan(text, quote, lower, upper, sliceCache);
}

// Safe anchor fallback: an exact 11-digit OIB (digit groups may be separated by
// spaces/hyphens in the source), the party/creditor name, or — Wave 2 —
// propertyFlow/proceduralEvents anchors (transferor/transferee names+OIBs,
// affectedParties, filingReference, caseNumber), searched within the fact's own
// segment bounds. Never defaults to chunk 0 — returns null on miss.
function findAnchorSpan(text, fact, lower, upper) {
    const slice = text.slice(lower, upper);
    if (!slice) return null;
    const oibCandidates = [];
    const nameCandidates = [];
    for (const key of ['oib', 'recipientOib', 'payerOib', 'transferorOib', 'transfereeOib']) {
        if (typeof fact?.[key] === 'string' && /^\d{11}$/.test(fact[key])) oibCandidates.push(fact[key]);
    }
    for (const affected of Array.isArray(fact?.affectedParties) ? fact.affectedParties : []) {
        if (typeof affected?.oib === 'string' && /^\d{11}$/.test(affected.oib)) oibCandidates.push(affected.oib);
        if (typeof affected?.name === 'string' && affected.name.trim().length >= 4) nameCandidates.push(affected.name);
    }
    const parties = fact?.parties || {};
    for (const key of ['transferorOib', 'transfereeOib', 'recipientOib', 'payerOib']) {
        if (typeof parties?.[key] === 'string' && /^\d{11}$/.test(parties[key])) oibCandidates.push(parties[key]);
    }
    for (const key of ['transferor', 'transferee', 'recipientName', 'payerName', 'name', 'creditor']) {
        const value = String(fact?.[key] ?? parties?.[key] ?? '').trim();
        if (value.length >= 4) nameCandidates.push(value);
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
    for (const name of [...new Set(nameCandidates)]) {
        const pattern = quoteMatchPattern(name);
        if (pattern) {
            const re = new RegExp(pattern, 'iu');
            const m = re.exec(slice);
            if (m) return { start: lower + m.index, end: lower + m.index + m[0].length, anchor: 'party-name' };
        }
    }
    // Wave 2: filing references / case numbers as text anchors
    for (const key of ['filingReference', 'targetFilingReference', 'caseNumber']) {
        const value = String(fact?.[key] || '').trim();
        if (value.length < 4) continue;
        const pattern = quoteMatchPattern(value);
        if (!pattern) continue;
        const re = new RegExp(pattern, 'iu');
        const m = re.exec(slice);
        if (m) return { start: lower + m.index, end: lower + m.index + m[0].length, anchor: key };
    }
    return null;
}

function resolveFactRetrievalChunkIds(aiResult, retrievalChunks, fullText, segments = []) {
    const text = String(fullText || '');
    if (!aiResult || !Array.isArray(retrievalChunks) || retrievalChunks.length === 0) return aiResult;
    const segmentFor = (fact) => segments.find((segment) => segment?.id === fact?.sourceChunkId) || null;
    // Memoized NFKD-folded slices (keyed by bounds) keep the token-window
    // fallback cheap when many facts share the same (whole-document) segment.
    const sliceCache = new Map();
    for (const field of FACT_FIELDS) {
        if (!Array.isArray(aiResult[field])) continue;
        aiResult[field] = aiResult[field].map((fact) => {
            if (!fact || typeof fact !== 'object') return fact;
            const { lower, upper } = segmentBounds(text, segmentFor(fact));
            const span = findQuoteSpan(text, fact.quote, lower, upper, sliceCache) || findAnchorSpan(text, fact, lower, upper);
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

module.exports = {
    resolveFactRetrievalChunkIds,
    findQuoteSpan,
    findAnchorSpan,
    findEllipsisSpan,
    findTokenWindowSpan,
    normalizeQuoteForMatch,
    quoteMatchPattern,
};
