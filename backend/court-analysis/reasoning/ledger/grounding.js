// backend/court-analysis/reasoning/grounding.js
//
// Per-document grounding check: deterministic quote-containment verification
// applied at extraction time (one stage earlier than cluster-level
// isClaimCited). Reuses normalizeText from indexer.js; tolerant of
// whitespace/line-break/OCR noise via whitespace collapsing.
//
// Never throws: empty/missing quotes degrade to grounded:false.
// Forward-only: no retroactive re-verification of cached analyses.

const { normalizeText } = require('../retrieval/indexer');

function collapseWhitespace(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
}

// Normalization shared by quote containment and party-quote matching. Beyond
// diacritic folding + whitespace collapsing it repairs formatting noise that
// otherwise breaks verbatim containment: Markdown table pipes, spaces before
// punctuation ("Užarska 28 , OIB:"), and OCR letter substitutions in the word
// "OIB" itself ("01B:", "OlB:", "0IB:").
function normalizeForGroundingRaw(value) {
    return collapseWhitespace(
        normalizeText(value)
            .replace(/\s+([,.;:!?)\]])/g, '$1')
            .replace(/([(\[])\s+/g, '$1')
            .replace(/\b01b\b/g, 'oib')
            .replace(/\bolb\b/g, 'oib')
            .replace(/\b0ib\b/g, 'oib'),
    );
}

function normalizeForGrounding(value) {
    // Markdown pipes become spaces for quote containment.
    return collapseWhitespace(normalizeForGroundingRaw(value).replace(/\|/g, ' '));
}

// Token-overlap fallback threshold. Exact containment above stays the fast
// path; this only rescues quotes with a single paraphrased/OCR-mangled
// token out of several — a wholly invented quote still fails (see tests).
// MIN_TOKENS is 5, not 4: at 4 tokens a single mismatch is 3/4 = 0.75,
// which fails the 0.8 threshold, so "tolerates one mismatched word" only
// actually holds true starting at 5 tokens (4/5 = 0.8).
const GROUNDING_TOKEN_OVERLAP_THRESHOLD = 0.8;
const GROUNDING_FUZZY_MIN_TOKENS = 5;

function groundingTokens(value) {
    return normalizeForGrounding(value).split(/[^a-z0-9]+/).filter((token) => token.length >= 3);
}

// Memoized source normalization (LRU, tiny cap): applyGroundingToAnalysis and
// the replay harness re-verify many quotes against the SAME document text,
// so the O(n) normalize must not run per quote.
const NORMALIZED_SOURCE_CACHE_MAX = 4;
const normalizedSourceCache = new Map();
const evidenceSourceCache = new Map();

function normalizedSourceFor(sourceText) {
    const cached = normalizedSourceCache.get(sourceText);
    if (cached !== undefined) {
        normalizedSourceCache.delete(sourceText);
        normalizedSourceCache.set(sourceText, cached);
        return cached;
    }
    const normalized = normalizeForGrounding(sourceText);
    normalizedSourceCache.set(sourceText, normalized);
    while (normalizedSourceCache.size > NORMALIZED_SOURCE_CACHE_MAX) {
        normalizedSourceCache.delete(normalizedSourceCache.keys().next().value);
    }
    return normalized;
}

// ---------------------------------------------------------------------------
// Wave 2 — quote-to-number grounding: every extracted numeric amount must be
// parseable from its own verbatim quote. Handles Croatian ("1.234.567,89")
// and US ("1,234,567.89") formats. Catches 100x / decimal-shift hallucinations
// and OIB/MBS-register-number-as-amount confusion. Pure $0, never throws.
// ---------------------------------------------------------------------------

const NUMBER_TOKEN_RE = /\d[\d.,]*\d|\d/g;

// Parses one numeric token in Croatian or US format (same rule as the table
// parsers: when both separators appear, the last one is the decimal separator;
// a lone separator followed by exactly 3 digits is a thousands separator).
function parseNumericToken(token) {
    const raw = String(token || '');
    if (!/\d/.test(raw)) return null;
    const hasDot = raw.includes('.');
    const hasComma = raw.includes(',');
    let normalized;
    if (hasDot && hasComma) {
        normalized = raw.lastIndexOf(',') > raw.lastIndexOf('.')
            ? raw.replace(/\./g, '').replace(',', '.')
            : raw.replace(/,/g, '');
    } else if (hasComma) {
        normalized = /,\d{3}(?:[^\d]|$)/.test(raw) && !/,\d{1,2}(?:[^\d]|$)/.test(raw)
            ? raw.replace(/,/g, '')
            : raw.replace(',', '.');
    } else if (hasDot) {
        const dots = (raw.match(/\./g) || []).length;
        normalized = dots > 1 || /\.\d{3}(?:[^\d]|$)/.test(raw) ? raw.replace(/\./g, '') : raw;
    } else {
        normalized = raw;
    }
    const parsed = Number(normalized);
    return Number.isFinite(parsed) ? parsed : null;
}

function extractNumbersFromText(text) {
    const out = [];
    for (const match of String(text || '').matchAll(NUMBER_TOKEN_RE)) {
        const value = parseNumericToken(match[0]);
        if (value !== null) out.push({ value, index: match.index, raw: match[0] });
    }
    return out;
}

const AMOUNT_TOLERANCE = 0.01;

function amountMatchesNumbers(amount, numbers) {
    return numbers.some((entry) => Math.abs(entry.value - amount) <= Math.max(AMOUNT_TOLERANCE, Math.abs(amount) * 1e-9));
}

// 100x / decimal-shift hallucination: extracted amount is the quote number
// shifted by a power of ten (or the same digit sequence re-grouped).
function isDecimalShiftOf(amount, number) {
    if (!Number.isFinite(amount) || !Number.isFinite(number) || number === 0 || amount === 0) return false;
    const ratio = amount / number;
    for (let k = -3; k <= 3; k += 1) {
        if (Math.abs(ratio - 10 ** k) / 10 ** k < 0.01) return true;
    }
    const amountDigits = String(Math.round(Math.abs(amount))).replace(/[^\d]/g, '');
    const numberDigits = String(Math.round(Math.abs(number))).replace(/[^\d]/g, '');
    return amountDigits.length >= 6 && amountDigits === numberDigits;
}

const REGISTER_LABEL_RE = /(oib|mbs|mb\b|matični\s+broj|oib\s*:)/i;

// OIB-as-amount / register-number-as-amount: an 11-digit (or >=9-digit)
// integer amount that appears in the quote next to an OIB/MBS label.
function isOibOrRegisterNumberAsAmount(amount, quote, numbers) {
    if (!Number.isInteger(amount) || Math.abs(amount) < 1e8) return false;
    const digits = String(Math.abs(amount));
    if (digits.length < 9) return false;
    for (const entry of numbers) {
        if (entry.value !== amount) continue;
        if (digits.length === 11) return true; // exact 11-digit OIB in quote
        const before = String(quote || '').slice(Math.max(0, entry.index - 16), entry.index);
        if (REGISTER_LABEL_RE.test(before)) return true;
    }
    return false;
}

/**
 * Verifies that an extracted numeric amount is actually parseable from the
 * entry's verbatim quote. Returns { ok:true } when verified or not applicable;
 * otherwise { ok:false, code, detail } with a structured diagnostic.
 * Never throws.
 */
function checkAmountAgainstQuote(entry) {
    try {
        if (!entry || typeof entry !== 'object') return { ok: true, skipped: 'no-entry' };
        const amount = Number(entry.amount ?? entry.value);
        if (!Number.isFinite(amount)) return { ok: true, skipped: 'no-amount' };
        const quote = typeof entry.quote === 'string' ? entry.quote : '';
        if (!quote.trim()) return { ok: true, skipped: 'no-quote' };
        const numbers = extractNumbersFromText(quote);
        // OIB/register-number-as-amount is checked FIRST: an 11-digit amount
        // that literally appears in the quote is still an identifier confusion,
        // not a currency figure.
        if (isOibOrRegisterNumberAsAmount(amount, quote, numbers)) {
            return { ok: false, code: 'oib-or-register-number-as-amount', detail: `amount ${amount} is an OIB/MBS-style register number found in quote, not a currency amount` };
        }
        if (amountMatchesNumbers(amount, numbers)) {
            // dual-currency quotes: when amountHrk/amountEur are also extracted,
            // each must appear in the quote (or be the converted counterpart).
            const rawHrk = entry.amountHrk ?? entry.valueHrk;
            const hrk = rawHrk != null && rawHrk !== '' ? Number(rawHrk) : NaN;
            const rawEur = entry.amountEur ?? entry.valueEur;
            const eur = rawEur != null && rawEur !== '' ? Number(rawEur) : NaN;
            if (Number.isFinite(hrk) && !amountMatchesNumbers(hrk, numbers)
                && !(Number.isFinite(eur) && Math.abs(hrk - eur * 7.53450) / hrk < 0.001)) {
                return { ok: false, code: 'amount-hrk-not-in-quote', detail: `amountHrk ${hrk} not parseable from quote` };
            }
            if (Number.isFinite(eur) && !amountMatchesNumbers(eur, numbers)
                && !(Number.isFinite(hrk) && Math.abs(eur - hrk / 7.53450) / eur < 0.001)) {
                return { ok: false, code: 'amount-eur-not-in-quote', detail: `amountEur ${eur} not parseable from quote` };
            }
            return { ok: true };
        }
        if (numbers.some((entry) => isDecimalShiftOf(amount, entry.value))) {
            return { ok: false, code: 'decimal-shift-suspect', detail: `amount ${amount} is a decimal shift (e.g. 100x) of a quote number` };
        }
        return { ok: false, code: 'amount-not-in-quote', detail: `amount ${amount} not parseable from quote (${numbers.length} numbers found)` };
    } catch {
        return { ok: true, skipped: 'check-error' };
    }
}

/**
 * Deterministic containment check: does `quote` appear in `sourceText`?
 * Exact normalized containment first; failing that, a token-overlap
 * fallback (≥80% of the quote's ≥3-char tokens present in the source, quotes
 * with ≥4 such tokens only) tolerates one paraphrased or OCR-mangled word
 * without letting invented quotes through.
 * @param {string} quote - verbatim supporting quote from the model.
 * @param {string} sourceText - raw document text.
 * @returns {boolean} true when grounded, false otherwise (incl. missing quote).
 */
function isQuoteGrounded(quote, sourceText) {
    if (typeof quote !== 'string' || !quote.trim()) return false;
    if (typeof sourceText !== 'string' || !sourceText.trim()) return false;
    const normalizedQuote = normalizeForGrounding(quote);
    if (!normalizedQuote) return false;
    // Very short quotes (<4 chars normalized) are too generic to verify.
    if (normalizedQuote.length < 4) return false;
    const normalizedSource = normalizedSourceFor(sourceText);
    if (!normalizedSource) return false;
    if (normalizedSource.includes(normalizedQuote)) return true;
    const quoteTokens = groundingTokens(quote);
    if (quoteTokens.length < GROUNDING_FUZZY_MIN_TOKENS) return false;
    const sourceTokenSet = new Set(normalizedSource.split(/[^a-z0-9]+/));
    const hits = quoteTokens.filter((token) => sourceTokenSet.has(token)).length;
    return hits / quoteTokens.length >= GROUNDING_TOKEN_OVERLAP_THRESHOLD;
}

// Party identifiers are identity evidence, not approximate prose. Only spaces,
// tabs, and hyphens between digits are formatting separators — a line break
// (\n) between an MBS/phone/postal code and an OIB must NEVER glue two separate
// numbers into one; never repair digits to manufacture an OIB match.
function isDocumentPartyGrounded(entry, sourceText) {
    if (typeof entry.oib !== 'string' || !/^[\d\s-]+$/.test(entry.oib)) return false;
    const oib = entry.oib.replace(/[\s-]/g, '');
    if (!/^\d{11}$/.test(oib)) return false;
    if (typeof entry.quote !== 'string' || typeof sourceText !== 'string') return false;
    // Join digit groups across spaces/tabs/hyphens BEFORE any whitespace
    // collapsing (which would turn \n into a space), so "OIB: 66124057408 |
    // 10.000,00" never merges the OIB with the next figure, while line breaks
    // between an MBS/phone/postal code and an OIB are deliberately NOT joined
    // (Wave 2).
    const normalizeEvidence = (text) => collapseWhitespace(
        normalizeForGroundingRaw(String(text || '').replace(/(\d)[ \t-]+(?=\d)/g, '$1'))
            .replace(/\|/g, ' '),
    );
    const quote = normalizeEvidence(entry.quote);
    // memoized per source document (party checks re-run per party in a doc)
    let source = evidenceSourceCache.get(sourceText);
    if (source === undefined) {
        source = normalizeEvidence(sourceText);
        evidenceSourceCache.set(sourceText, source);
        while (evidenceSourceCache.size > NORMALIZED_SOURCE_CACHE_MAX) {
            evidenceSourceCache.delete(evidenceSourceCache.keys().next().value);
        }
    }
    const identifier = new RegExp(`(^|[^a-z0-9])${oib}(?![a-z0-9])`);
    if (!identifier.test(quote)) return false;

    // Ellipsis-aware segment matching: a quote trimmed with "..." / "…" (or
    // split across table cells) verifies when its fragments appear IN ORDER
    // in the source; each fragment's tokens are joined flexibly so minor
    // wording drift between fragments still matches strictly.
    const fragments = quote.split(/\.{3,}|…/).map((fragment) => fragment.trim()).filter(Boolean);
    if (fragments.length > 1) {
        let cursor = 0;
        for (const fragment of fragments) {
            const tokens = fragment.split(/[^a-z0-9]+/).filter(Boolean);
            if (tokens.length === 0) continue;
            const pattern = tokens.map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\S]{0,40}?');
            const match = new RegExp(pattern).exec(source.slice(cursor));
            if (!match) return false;
            cursor += match.index + match[0].length;
        }
    } else {
        const escapedQuote = quote.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const startBoundary = /^[a-z0-9]/.test(quote) ? '(?<![a-z0-9])' : '';
        const endBoundary = /[a-z0-9]$/.test(quote) ? '(?![a-z0-9])' : '';
        if (!new RegExp(`${startBoundary}${escapedQuote}${endBoundary}`).test(source)) return false;
    }

    // OIB + party-name proximity: when the entry carries a name, its tokens
    // must co-occur with an exact 11-digit OIB occurrence in a local window —
    // never fabricate an OIB match to satisfy this.
    const name = String(entry.name || '').trim();
    if (name) {
        const nameTokens = normalizeForGrounding(name).split(/[^a-z0-9]+/).filter((token) => token.length >= 3);
        if (nameTokens.length > 0) {
            const oibRe = new RegExp(`(^|[^a-z0-9])${oib}(?![a-z0-9])`, 'g');
            let proximityOk = false;
            let match;
            while ((match = oibRe.exec(source)) !== null) {
                const window = source.slice(Math.max(0, match.index - 160), match.index + oib.length + 160);
                const hits = nameTokens.filter((token) => window.includes(token)).length;
                if (hits / nameTokens.length >= 0.5) { proximityOk = true; break; }
            }
            if (!proximityOk) return false;
        }
    }
    return true;
}

/**
 * Marks every entry in amounts[] + propertyFlow[] + proceduralEvents[] with
 * grounded:true/false.
 * Mutates copies, never throws; missing arrays degrade to [].
 * @param {object} aiResult - per-document analysis result.
 * @param {string} sourceText - raw document text.
 * @returns {object} the same aiResult object (for chaining).
 */
function applyGroundingToAnalysis(aiResult, sourceText) {
    if (!aiResult || typeof aiResult !== 'object') return aiResult;
    for (const key of ['documentParties', 'amounts', 'propertyFlow', 'proceduralEvents']) {
        const entries = aiResult[key];
        if (!Array.isArray(entries)) continue;
        for (const entry of entries) {
            if (!entry || typeof entry !== 'object') continue;
            try {
                entry.grounded = key === 'documentParties'
                    ? isDocumentPartyGrounded(entry, sourceText)
                    : isQuoteGrounded(entry.quote, sourceText);
            } catch {
                entry.grounded = false;
            }
            // Wave 2: numeric amounts must additionally match a number that is
            // actually parseable from their own verbatim quote (100x shifts and
            // OIB-as-amount confusion are marked grounded:false with a code).
            if (key === 'amounts' && entry.grounded === true) {
                const amountCheck = checkAmountAgainstQuote(entry);
                if (!amountCheck.ok) {
                    entry.grounded = false;
                    entry.groundingCode = amountCheck.code;
                    entry.groundingDetail = amountCheck.detail;
                }
            }
        }
    }
    return aiResult;
}

/**
 * Counts grounded/total claims across amounts + propertyFlow, and separately
 * counts procedural events so existing claim ratios keep their meaning.
 */
function countGroundedClaims(analyses) {
    let groundedClaims = 0;
    let totalClaims = 0;
    let groundedProceduralEvents = 0;
    let totalProceduralEvents = 0;
    for (const analysis of Array.isArray(analyses) ? analyses : []) {
        for (const key of ['amounts', 'propertyFlow']) {
            const entries = analysis?.[key];
            if (!Array.isArray(entries)) continue;
            for (const entry of entries) {
                totalClaims += 1;
                if (entry?.grounded === true) groundedClaims += 1;
            }
        }
        for (const event of Array.isArray(analysis?.proceduralEvents) ? analysis.proceduralEvents : []) {
            totalProceduralEvents += 1;
            if (event?.grounded === true) groundedProceduralEvents += 1;
        }
    }
    const counts = { groundedClaims, totalClaims };
    if (totalProceduralEvents > 0) {
        counts.groundedProceduralEvents = groundedProceduralEvents;
        counts.totalProceduralEvents = totalProceduralEvents;
    }
    return counts;
}

module.exports = {
    isQuoteGrounded,
    isDocumentPartyGrounded,
    applyGroundingToAnalysis,
    countGroundedClaims,
    normalizeForGrounding,
    checkAmountAgainstQuote,
    extractNumbersFromText,
    parseNumericToken,
};
