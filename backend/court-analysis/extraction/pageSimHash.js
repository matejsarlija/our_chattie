'use strict';

const crypto = require('crypto');
const SIMHASH_BITS = 64;
const PAGE_SIMILARITY_THRESHOLD = 0.95;
const MASK_64 = (1n << 64n) - 1n;

function normalizedTokens(text) {
    return String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
}

function computePageSimHash(text) {
    const tokens = normalizedTokens(text);
    if (tokens.length === 0) return null;
    const weights = new Array(SIMHASH_BITS).fill(0);
    for (const token of tokens) {
        const digest = crypto.createHash('sha256').update(token).digest();
        const value = digest.readBigUInt64BE(0);
        for (let bit = 0; bit < SIMHASH_BITS; bit++) weights[bit] += ((value >> BigInt(bit)) & 1n) ? 1 : -1;
    }
    let hash = 0n;
    for (let bit = 0; bit < SIMHASH_BITS; bit++) if (weights[bit] >= 0) hash |= 1n << BigInt(bit);
    return (hash & MASK_64).toString(16).padStart(16, '0');
}

function hammingDistance(left, right) {
    if (!left || !right) return SIMHASH_BITS;
    let xor = (BigInt(`0x${left}`) ^ BigInt(`0x${right}`)) & MASK_64;
    let count = 0;
    while (xor) { xor &= xor - 1n; count++; }
    return count;
}

function simHashSimilarity(left, right) {
    return 1 - hammingDistance(left, right) / SIMHASH_BITS;
}

function compareSimHashOrder(a = {}, b = {}) {
    const dateA = a?.entryDate || '9999-99-99';
    const dateB = b?.entryDate || '9999-99-99';
    if (dateA !== dateB) return dateA.localeCompare(dateB);

    const idxA = Number.isFinite(a?.sourceEntryIndex) ? a.sourceEntryIndex : Number.MAX_SAFE_INTEGER;
    const idxB = Number.isFinite(b?.sourceEntryIndex) ? b.sourceEntryIndex : Number.MAX_SAFE_INTEGER;
    if (idxA !== idxB) return idxA - idxB;

    const docCmp = String(a?.docId || '').localeCompare(String(b?.docId || ''));
    if (docCmp !== 0) return docCmp;

    return (a?.pageNumber || 0) - (b?.pageNumber || 0);
}

function findPageOverlap(hash, candidates = [], threshold = PAGE_SIMILARITY_THRESHOLD, options = {}) {
    const current = options?.current || null;
    let best = null;
    for (const candidate of candidates) {
        if (current) {
            if (current.docId && candidate.docId === current.docId) continue;
            if (compareSimHashOrder(candidate, current) >= 0) continue;
        }
        const similarity = simHashSimilarity(hash, candidate.hash);
        if (similarity <= threshold) continue;
        const isBetter = !best
            || similarity > best.similarity
            || (similarity === best.similarity && compareSimHashOrder(candidate, best) < 0);
        if (isBetter) {
            best = {
                docId: candidate.docId,
                pageNumber: candidate.pageNumber,
                similarity,
                ...(candidate.docLane ? { docLane: candidate.docLane } : {}),
                ...(candidate.entryDate ? { entryDate: candidate.entryDate } : {}),
                ...(Number.isFinite(candidate.sourceEntryIndex) ? { sourceEntryIndex: candidate.sourceEntryIndex } : {}),
            };
        }
    }
    if (!best) return null;
    return {
        docId: best.docId,
        pageNumber: best.pageNumber,
        similarity: best.similarity,
        ...(best.docLane ? { docLane: best.docLane } : {}),
    };
}

module.exports = {
    SIMHASH_BITS,
    PAGE_SIMILARITY_THRESHOLD,
    computePageSimHash,
    hammingDistance,
    simHashSimilarity,
    compareSimHashOrder,
    findPageOverlap,
};
