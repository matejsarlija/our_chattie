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

function findPageOverlap(hash, candidates = [], threshold = PAGE_SIMILARITY_THRESHOLD) {
    let best = null;
    for (const candidate of candidates) {
        const similarity = simHashSimilarity(hash, candidate.hash);
        if (similarity > threshold && (!best || similarity > best.similarity)) {
            best = { docId: candidate.docId, pageNumber: candidate.pageNumber, similarity };
        }
    }
    return best;
}

module.exports = {
    SIMHASH_BITS,
    PAGE_SIMILARITY_THRESHOLD,
    computePageSimHash,
    hammingDistance,
    simHashSimilarity,
    findPageOverlap,
};
