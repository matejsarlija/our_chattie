'use strict';

const FACT_FIELDS = ['documentParties', 'amounts', 'propertyFlow', 'proceduralEvents'];

function normalizeWhitespace(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
}

function findQuoteSpan(text, quote, segment) {
    if (!quote) return null;
    const lower = Math.max(0, Number.isFinite(segment?.startIndex) ? segment.startIndex : 0);
    const upper = Math.min(text.length, Number.isFinite(segment?.endIndex) ? segment.endIndex : text.length);
    const match = text.indexOf(quote, lower);
    if (match >= 0 && match < upper) return { start: match, end: Math.min(text.length, match + quote.length) };
    const normalizedText = normalizeWhitespace(text.slice(lower, upper));
    const normalizedQuote = normalizeWhitespace(quote);
    if (normalizedQuote && normalizedText.includes(normalizedQuote)) return { start: lower, end: Math.min(upper, lower + quote.length) };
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
            const span = findQuoteSpan(text, fact.quote, segmentFor(fact));
            const candidates = retrievalChunks.map((chunk) => {
                const start = Number(chunk.metadata?.startIndex) || 0;
                const end = Number(chunk.metadata?.endIndex) || start + chunk.text.length;
                const overlap = span ? Math.max(0, Math.min(end, span.end) - Math.max(start, span.start)) : 0;
                return { chunk, start, end, overlap };
            });
            const selected = candidates.sort((a, b) => b.overlap - a.overlap)[0];
            if (!selected) return fact;
            let startIndex = span && selected.overlap > 0 ? Math.max(0, span.start - selected.start) : 0;
            let endIndex = span && selected.overlap > 0 ? Math.min(selected.chunk.text.length, span.end - selected.start) : selected.chunk.text.length;
            if (endIndex <= startIndex) { startIndex = 0; endIndex = Math.min(1, selected.chunk.text.length); }
            return { ...fact, sourceChunkId: selected.chunk.id, sourceStartIndex: startIndex, sourceEndIndex: endIndex };
        });
    }
    return aiResult;
}

module.exports = { resolveFactRetrievalChunkIds };
