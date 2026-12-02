'use strict';

const CORPORATE_SUFFIX_RE = /\b(d\.?\s*o\.?\s*o\.?|j\.?\s*d\.?\s*o\.?\s*o\.?|d\.?\s*d\.?|k\.?\s*d\.?|j\.?\s*t\.?\s*d\.?|u\s+ste[cč]aju|u\s+likvidaciji)\b/gi;

function cleanString(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed || null;
}

function extractValidOib(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    const match = String(value).match(/\b(\d{11})\b/);
    return match ? match[1] : null;
}

function normalizePartyName(name) {
    if (typeof name !== 'string') return '';
    return name
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/gi, 'd')
        .toLowerCase()
        .replace(CORPORATE_SUFFIX_RE, ' ')
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function tokenSortSimilarity(left, right) {
    const a = left.split(/\s+/).filter(Boolean).sort().join(' ');
    const b = right.split(/\s+/).filter(Boolean).sort().join(' ');
    if (!a || !b) return 0;
    const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
    for (let i = 1; i <= a.length; i++) {
        let diagonal = previous[0];
        previous[0] = i;
        for (let j = 1; j <= b.length; j++) {
            const above = previous[j];
            previous[j] = Math.min(previous[j] + 1, previous[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
            diagonal = above;
        }
    }
    return 1 - previous[b.length] / Math.max(a.length, b.length);
}

function trigramSimilarity(left, right) {
    const grams = (value) => {
        const padded = `  ${value}  `;
        return new Set(Array.from({ length: Math.max(0, padded.length - 2) }, (_, index) => padded.slice(index, index + 3)));
    };
    const a = grams(left);
    const b = grams(right);
    if (!a.size || !b.size) return 0;
    let shared = 0;
    for (const gram of a) if (b.has(gram)) shared++;
    return (2 * shared) / (a.size + b.size);
}

function fuzzyNameMatch(left, right) {
    const leftTokens = new Set(left.split(/\s+/).filter(Boolean));
    const rightTokens = new Set(right.split(/\s+/).filter(Boolean));
    let shared = 0;
    for (const token of leftTokens) if (rightTokens.has(token)) shared++;
    const shortAliasExpansion = Math.min(leftTokens.size, rightTokens.size) === 1 && shared === 1;
    return tokenSortSimilarity(left, right) >= 0.72
        || trigramSimilarity(left, right) >= 0.68
        || shortAliasExpansion;
}

function buildCanonicalParties(analyses = [], entries = []) {
    const byId = new Map();
    const oibCandidatesByName = new Map();

    const recordOibName = (normName, oib) => {
        if (!normName || !oib) return;
        if (!oibCandidatesByName.has(normName)) oibCandidatesByName.set(normName, new Set());
        oibCandidatesByName.get(normName).add(oib);
    };

    const resolveNameOib = (normName) => {
        const exact = oibCandidatesByName.get(normName);
        if (exact?.size === 1) return exact.values().next().value;
        if (exact?.size > 1) return null;
        const matchedOibs = new Set();
        for (const [candidateName, candidates] of oibCandidatesByName) {
            if (candidates.size !== 1 || !fuzzyNameMatch(normName, candidateName)) continue;
            matchedOibs.add(candidates.values().next().value);
            if (matchedOibs.size > 1) return null;
        }
        return matchedOibs.values().next().value || null;
    };

    const recordSighting = ({ name, oib, role, docId = null }) => {
        const cleanName = cleanString(name);
        const validOib = extractValidOib(oib);
        const normName = normalizePartyName(cleanName || '');
        if (!validOib && !normName) return null;

        if (validOib && normName) recordOibName(normName, validOib);
        const resolvedOib = validOib || (normName ? resolveNameOib(normName) : null);
        const canonicalPartyId = resolvedOib ? `oib:${resolvedOib}` : `name:${normName}`;

        if (!byId.has(canonicalPartyId)) {
            byId.set(canonicalPartyId, {
                canonicalPartyId,
                name: cleanName || resolvedOib,
                oib: resolvedOib,
                normalizedName: normName || null,
                roles: new Set(),
                aliases: new Set(),
                docIds: new Set(),
            });
        }
        const entry = byId.get(canonicalPartyId);
        if (cleanName) {
            entry.aliases.add(cleanName);
            if (!entry.name || (cleanName.length > entry.name.length && entry.name.length < 8)) {
                entry.name = cleanName;
            }
        }
        if (resolvedOib && !entry.oib) entry.oib = resolvedOib;
        if (normName && !entry.normalizedName) entry.normalizedName = normName;
        const cleanRole = cleanString(role);
        if (cleanRole) entry.roles.add(cleanRole.toLowerCase());
        if (docId) entry.docIds.add(docId);
        return canonicalPartyId;
    };

    // Pass 1: seed OIB->name mappings from entries and analyses so name-only sightings can link to OIBs.
    for (const entry of Array.isArray(entries) ? entries : []) {
        const participants = entry?.caseInfo?.participants || entry?.participants || [];
        for (const p of Array.isArray(participants) ? participants : []) {
            if (!p || typeof p !== 'object') continue;
            const validOib = extractValidOib(p.oib);
            const normName = normalizePartyName(p.name || '');
            recordOibName(normName, validOib);
        }
    }
    for (const analysis of Array.isArray(analyses) ? analyses : []) {
        const candidates = [
            ...(Array.isArray(analysis?.parties) ? analysis.parties : []),
            ...(Array.isArray(analysis?.documentParties) ? analysis.documentParties : []),
        ];
        for (const p of candidates) {
            if (!p || typeof p !== 'object') continue;
            const validOib = extractValidOib(p.oib);
            const normName = normalizePartyName(p.name || '');
            recordOibName(normName, validOib);
        }
        for (const amt of Array.isArray(analysis?.amounts) ? analysis.amounts : []) {
            if (!amt || typeof amt !== 'object') continue;
            const pOib = extractValidOib(amt.payerOib);
            const pNorm = normalizePartyName(amt.payerName || '');
            if (pOib && pNorm) recordOibName(pNorm, pOib);
            const rOib = extractValidOib(amt.recipientOib);
            const rNorm = normalizePartyName(amt.recipientName || '');
            if (rOib && rNorm) recordOibName(rNorm, rOib);
        }
        for (const prop of Array.isArray(analysis?.propertyFlow) ? analysis.propertyFlow : []) {
            if (!prop || typeof prop !== 'object') continue;
            const trOib = extractValidOib(prop.transferorOib);
            const trNorm = normalizePartyName(prop.transferor || '');
            if (trOib && trNorm) recordOibName(trNorm, trOib);
            const teOib = extractValidOib(prop.transfereeOib);
            const teNorm = normalizePartyName(prop.transferee || '');
            if (teOib && teNorm) recordOibName(teNorm, teOib);
        }
    }

    // Pass 2: record all canonical party sightings.
    for (const entry of Array.isArray(entries) ? entries : []) {
        const participants = entry?.caseInfo?.participants || entry?.participants || [];
        for (const p of Array.isArray(participants) ? participants : []) {
            if (p && typeof p === 'object') {
                recordSighting({ name: p.name, oib: p.oib, role: p.role });
            }
        }
    }
    for (const analysis of Array.isArray(analyses) ? analyses : []) {
        const docId = analysis?.docId || analysis?.id || null;
        for (const p of Array.isArray(analysis?.parties) ? analysis.parties : []) {
            if (p && typeof p === 'object') {
                recordSighting({ name: p.name, oib: p.oib, role: p.role, docId });
            }
        }
        for (const p of Array.isArray(analysis?.documentParties) ? analysis.documentParties : []) {
            if (p && typeof p === 'object') {
                recordSighting({ name: p.name, oib: p.oib, role: p.role, docId });
            }
        }
        for (const amt of Array.isArray(analysis?.amounts) ? analysis.amounts : []) {
            if (!amt || typeof amt !== 'object') continue;
            recordSighting({ name: amt.payerName, oib: amt.payerOib, role: 'platitelj', docId });
            recordSighting({ name: amt.recipientName, oib: amt.recipientOib, role: 'primatelj', docId });
        }
        for (const prop of Array.isArray(analysis?.propertyFlow) ? analysis.propertyFlow : []) {
            if (!prop || typeof prop !== 'object') continue;
            recordSighting({ name: prop.transferor, oib: prop.transferorOib, role: 'prenositelj', docId });
            recordSighting({ name: prop.transferee, oib: prop.transfereeOib, role: 'stjecatelj', docId });
        }
    }

    const resolve = (name, oib = null) => {
        const validOib = extractValidOib(oib);
        if (validOib) return `oib:${validOib}`;
        const normName = normalizePartyName(name || '');
        if (!normName) return null;
        const mappedOib = resolveNameOib(normName);
        return mappedOib ? `oib:${mappedOib}` : `name:${normName}`;
    };

    const parties = Array.from(byId.values())
        .map((item) => ({
            canonicalPartyId: item.canonicalPartyId,
            name: item.name,
            oib: item.oib,
            normalizedName: item.normalizedName,
            roles: Array.from(item.roles).sort(),
            aliases: Array.from(item.aliases).sort(),
            documentCount: item.docIds.size,
        }))
        .sort((a, b) => b.documentCount - a.documentCount || String(a.name).localeCompare(String(b.name), 'hr'));

    return { parties, resolve };
}

module.exports = {
    extractValidOib,
    normalizePartyName,
    buildCanonicalParties,
};
