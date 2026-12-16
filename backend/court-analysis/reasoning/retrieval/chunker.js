// backend/court-analysis/reasoning/chunker.js

const crypto = require('crypto');

const DEFAULT_CHUNK_SIZE = 1000;
const DEFAULT_CHUNK_OVERLAP = 200;

// Retrieval chunks are indexed in full. Callers may request a smaller sample
// explicitly, but normal indexing has no persistence cap.
const RETRIEVAL_MIN_CHUNK_CHARS = 120;

/**
 * Computes a deterministic ID for a chunk based on docId and index.
 * @param {string} docId - The document ID.
 * @param {number} chunkIndex - The index of the chunk in the document.
 * @returns {string} - Deterministic ID string.
 */
function computeChunkId(docId, chunkIndex) {
    if (!docId) throw new Error('docId is required for computeChunkId');
    return crypto.createHash('sha256').update(`${docId}:${chunkIndex}`).digest('hex');
}

/**
 * Splits text into chunks using a cursor-based sliding window.
 *
 * Strategy:
 * - Walk the text with a cursor. Each chunk ends at a preferred break point
 *   (paragraph, newline, then space) that is at most `chunkSize` chars away.
 * - Overlap is implemented by starting the next chunk `chunkOverlap` chars
 *   before the current chunk's end (stride = chunkSize - chunkOverlap), while
 *   guaranteeing forward progress and that the whole text is covered exactly once.
 * - `startIndex`/`endIndex` always refer to positions in the ORIGINAL text, so
 *   citations can highlight the exact source span.
 *
 * @param {string} text - The text to split.
 * @param {object} options - { chunkSize, chunkOverlap, docId }
 * @returns {Array<{id: string, text: string, metadata: { startIndex: number, endIndex: number, docId: string } }>}
 */
function splitTextIntoChunks(text, options = {}) {
    if (!text || text.length === 0) return [];

    const chunkSize = Math.max(1, Number.isFinite(options.chunkSize) ? options.chunkSize : DEFAULT_CHUNK_SIZE);
    const chunkOverlap = Math.max(0, Number.isFinite(options.chunkOverlap) ? options.chunkOverlap : DEFAULT_CHUNK_OVERLAP);
    const docId = options.docId || 'unknown-doc';

    if (text.length <= chunkSize) {
        return [{
            id: computeChunkId(docId, 0),
            text: text,
            metadata: {
                docId: docId,
                startIndex: 0,
                endIndex: text.length
            }
        }];
    }

    const chunks = [];
    let start = 0;
    let chunkIndex = 0;

    while (start < text.length) {
        const remaining = text.length - start;
        let end = start + Math.min(chunkSize, remaining);

        if (end < text.length) {
            // Accept a break point only if it still guarantees forward progress
            // (the next chunk start is `end - overlap`, so require end > start + overlap).
            // This prevents re-finding a stale separator far behind the cursor
            // when the text has long runs without break points.
            const searchFloor = start + chunkOverlap;
            const newlineIndex = text.lastIndexOf('\n', end);
            if (newlineIndex >= searchFloor) {
                end = newlineIndex + 1;
            } else {
                // Prefer a sentence/semicolon boundary over splitting mid-date
                // ("od 24. | listopada") or mid-clause in long court rulings.
                const windowSlice = text.slice(searchFloor, end);
                let sentenceBreak = -1;
                for (const m of windowSlice.matchAll(/(?:[;!?]|(?<![0-9])(?<!\b(?:br|st|čl|cl|od|dr|mr|sv|ul|k\.o|d\.o\.o|d\.d))\.)\s+/gi)) {
                    sentenceBreak = searchFloor + m.index + m[0].length;
                }
                if (sentenceBreak > searchFloor) {
                    end = sentenceBreak;
                } else {
                    const spaceIndex = text.lastIndexOf(' ', end);
                    if (spaceIndex >= searchFloor) {
                        end = spaceIndex + 1;
                    }
                }
            }
        }

        const rawChunkText = text.slice(start, end);
        const trimmedStartOffset = rawChunkText.length - rawChunkText.trimStart().length;
        const trimmedText = rawChunkText.trim();
        const trimmedTextStart = start + trimmedStartOffset;
        const trimmedTextEnd = trimmedTextStart + trimmedText.length;

        if (trimmedText.length > 0) {
            chunks.push({
                id: computeChunkId(docId, chunkIndex),
                text: trimmedText,
                metadata: {
                    docId: docId,
                    startIndex: trimmedTextStart,
                    endIndex: trimmedTextEnd
                }
            });
            chunkIndex += 1;
        }

        if (end >= text.length) break;

        // Next chunk starts `chunkOverlap` chars before this chunk's end,
        // snapped forward to a line/word boundary inside the overlap window so
        // chunks never start mid-word or mid-table-row, while always advancing.
        let nextStart = Math.max(start + 1, end - chunkOverlap);
        if (nextStart > start + 1 && nextStart < end && !/\s/.test(text[nextStart - 1])) {
            const nl = text.indexOf('\n', nextStart);
            if (nl >= nextStart && nl + 1 < end && (end - (nl + 1)) >= Math.min(40, Math.floor(chunkOverlap / 2))) {
                nextStart = nl + 1;
            } else {
                const ws = text.slice(nextStart, end).search(/\s/);
                if (ws >= 0 && nextStart + ws + 1 < end) {
                    nextStart = nextStart + ws + 1;
                }
            }
        }
        start = nextStart;
    }

    return chunks;
}

/**
 * Builds the full deterministic chunk set a document contributes to the
 * reasoning index.
 *
 * Strategy:
 * - Reuses splitTextIntoChunks so offsets stay citation-grade.
 * - Drops fragments below RETRIEVAL_MIN_CHUNK_CHARS: tiny boundary slivers
 *   add index noise, not signal.
 * - Supports an optional explicit limit with even sampling; there is no
 *   default cap, so every eligible chunk is indexed.
 *
 * @param {string} text - Full document text (direct-read or OCR pages joined).
 * @param {object} [options] - { docId, chunkSize, chunkOverlap, limit }
 * @returns {Array<{id: string, text: string, metadata: object}>}
 */
function buildRetrievalChunks(text, options = {}) {
    if (!text || typeof text !== 'string' || text.trim().length === 0) return [];

    const docId = options.docId || 'unknown-doc';
    const limit = Number.isFinite(options.limit) ? Math.max(1, Math.floor(options.limit)) : Infinity;
    const tableSections = Array.isArray(options.tableSections)
        ? options.tableSections.filter((section) => Number.isFinite(section?.startIndex)
            && Number.isFinite(section?.endIndex) && section.startIndex < section.endIndex)
            .slice().sort((a, b) => a.startIndex - b.startIndex)
        : [];
    const chunks = [];
    const appendNarrative = (startIndex, endIndex) => {
        if (startIndex >= endIndex) return;
        const sectionText = text.slice(startIndex, endIndex);
        const markers = [...sectionText.matchAll(/\[(IZREKA|OBRAZLOŽENJE|ZAGLAVLJE)\]/gu)];
        const spans = [];
        if (markers.length === 0) spans.push({ start: 0, end: sectionText.length, kind: null });
        else {
            if (markers[0].index > 0) spans.push({ start: 0, end: markers[0].index, kind: null });
            markers.forEach((marker, index) => spans.push({
                start: marker.index,
                end: markers[index + 1]?.index ?? sectionText.length,
                kind: marker[1] === 'IZREKA' ? 'izreka' : marker[1] === 'OBRAZLOŽENJE' ? 'obrazlozenje' : 'header',
            }));
        }
        for (const span of spans) {
            const part = sectionText.slice(span.start, span.end);
            // Wave 2: section authority — IZREKA chunks are 'operative', OBRAZLOŽENJE
            // 'recital', ZAGLAVLJE 'header' (null when untagged).
            const authorityLevel = span.kind === 'izreka' ? 'operative' : span.kind === 'obrazlozenje' ? 'recital' : span.kind === 'header' ? 'header' : null;
            for (const chunk of splitTextIntoChunks(part, {
                chunkSize: options.chunkSize,
                chunkOverlap: options.chunkOverlap,
                docId,
            })) {
                chunks.push({
                    ...chunk,
                    id: computeChunkId(docId, chunks.length),
                    metadata: {
                        ...chunk.metadata,
                        startIndex: chunk.metadata.startIndex + startIndex + span.start,
                        endIndex: chunk.metadata.endIndex + startIndex + span.start,
                        ...(span.kind ? { sectionKind: span.kind } : {}),
                        ...(authorityLevel ? { authorityLevel } : {}),
                    },
                });
            }
        }
    };
    let cursor = 0;
    for (const section of tableSections) {
        const startIndex = Math.max(cursor, section.startIndex);
        const endIndex = Math.min(text.length, section.endIndex);
        appendNarrative(cursor, startIndex);
        if (startIndex < endIndex) {
            chunks.push({
                id: computeChunkId(docId, chunks.length),
                text: text.slice(startIndex, endIndex),
                metadata: {
                    docId,
                    startIndex,
                    endIndex,
                    tableNumber: section.tableNumber,
                    rowCount: section.rowCount,
                    // Wave 2: authoritative schedule/distribution table rows are
                    // 'operative'; table kind rides along for routing.
                    tableKind: section.tableKind || 'unknown',
                    authorityLevel: 'operative',
                },
            });
            cursor = endIndex;
        }
    }
    appendNarrative(cursor, text.length);
    const eligible = chunks.filter((chunk) => chunk.text.length >= (chunk.metadata.sectionKind === 'izreka' ? 40 : RETRIEVAL_MIN_CHUNK_CHARS));
    if (eligible.length <= limit) return eligible;
    if (limit === 1) return [eligible[Math.floor((eligible.length - 1) / 2)]];
    const step = (eligible.length - 1) / (limit - 1);
    const sampled = [];
    for (let i = 0; i < limit; i++) sampled.push(eligible[Math.round(i * step)]);
    return sampled;
}

module.exports = {
    splitTextIntoChunks,
    computeChunkId,
    buildRetrievalChunks,
    RETRIEVAL_MIN_CHUNK_CHARS
};

