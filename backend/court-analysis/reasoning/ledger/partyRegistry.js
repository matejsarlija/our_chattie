'use strict';

const { validateOib } = require('../../utils/oibValidator');

const CORPORATE_SUFFIX_RE = /\b(d\.?\s*o\.?\s*o\.?|j\.?\s*d\.?\s*o\.?\s*o\.?|d\.?\s*d\.?|k\.?\s*d\.?|j\.?\s*t\.?\s*d\.?|u\s+ste[cč]aju|u\s+likvidaciji)\b/gi;
const CORPORATE_SPELLED_RE = /\b(?:jednostavno\s+drustvo\s+s\s+ogranicenom\s+odgovornoscu|drustvo\s+s\s+ogranicenom\s+odgovornoscu|dionicko\s+drustvo|komanditno\s+drustvo|javno\s+trgovacko\s+drustvo|zadruga|ustanova)\b.*$/i;
const PARENTHETICAL_ROLE_RE = /\(\s*(?:(?:prethodni|bivsi|raniji|novi|razlucni|stecajni)\s+)?(?:ovrhovoditelj|ovrsenik|vjerovnik|duznik|upravitelj|tuzitelj|tuzenik|predlagatelj|protustranka|cesionar|cedent|kupac|pravni\s+sljednik)(?:[^)]*)\)|\s*\(\s*u\s+(?:stecaju|likvidaciji)\s*\)/gi;
const TRAILING_DATE_SUFFIX_RE = /(?:[\/\-–]\s*)?\b\d{1,2}\.\d{1,2}\.\d{2,4}\.?\s*$/;

const ACCOUNTING_TOTAL_LABEL_RE = /(?:^|\b)(?:ukupno|sveukupno|rekapitulacija|grupa\s+\d+|prihodi\s+od|rashodi|gubici|odgo[dđ]eni\s+prihodi|dug\.?\s*obv\.?|dev\.?\s*dug\.?\s*kr\.?|kratkoro[cčć]n\w*\s+(?:obveze|rezerv(?:ranj|acij)\w*)|dugoro[cčć]n\w*\s+(?:obveze|rezerv(?:ranj|acij)\w*))\b|^(?:svega|zbroj|sintetika\b|analitika\b|tabela\s+[ivxlcdm\d]+|tablica\s+[ivxlcdm\d]+|ukupn[aoe]\s+(?:aktiva|pasiva|imovina|obveze|prihodi|rashodi|vrijednost|tra[zž]bina)|preneseni\s+gubitak|gubitak\s+teku[cć]e\s+godine|dobit\s+teku[cć]e\s+godine|klasa\s+\d+|kapital\s+i\s+rezerve|izvanbilan[cč]ni\s+zapisi|aktiva|pasiva)\b/iu;
const NON_PARTY_ACCOUNT_LABEL_RE = /^(?:potra[zž]ivanj[ae]\s+(?:od|za|prema)\b|obveze\s+(?:prema|za|po)\b|dani\s+zajmovi\b|primljeni\s+zajmovi\b|dug\.?\s*kredit|kratk\.?\s*kredit|dug\.?\s*obv\.?|dev\.?\s*dug\.?\s*kr\.?|dugoro[cčć]n|kratkoro[cčć]n|grad\.?\s*obj|gra[dđ]\.?\s*obj|poslovn[ia]\s+(?:prostor|zgrada)\b|zemlji[sš]t[ea]\s+u\b|zalihe\b|blagajna\b|konto\s*\d+|tro[sš]kovi\s+(?:postupka|ukupno)\b|nerealno\s+procijenjena|rezerv(?:ranj|acij)|grupa\s+\d+|prihodi\s+od\b|rashodi\b|gubici\b|odgo[dđ]eni\s+prihodi\b)|^(?:kupac|cesionar(?:\s*\([^)]*\))?|cesionari\b.*|vjerovnik|du[zž]nik|ste[cč]ajni\s+(?:du[zž]nik|upravitelj|vjerovnik)(?:\s*\([^)]*\))?|razlu[cč]ni\s+vjerovnik|ovrhovoditelj|ovr[sš]enik|predlagatelj|protustranka|tu[zž]itelj|tu[zž]enik|sud)\s*$/iu;

const ACRONYM_EXPANSIONS = {
    zaba: 'zagrebacka banka',
    pbz: 'privredna banka zagreb',
    hpb: 'hrvatska postanska banka',
    esb: 'erste steiermarkische bank',
    erste: 'erste steiermarkische bank',
    rba: 'raiffeisenbank austria',
    otp: 'otp banka',
    hbor: 'hrvatska banka za obnovu i razvitak',
    hzzo: 'hrvatski zavod za zdravstveno osiguranje',
    hzmo: 'hrvatski zavod za mirovinsko osiguranje',
    fina: 'financijska agencija',
};

function cleanString(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed || null;
}

function isAccountingTotalLabel(value) {
    const cleaned = cleanString(value);
    return Boolean(cleaned && ACCOUNTING_TOTAL_LABEL_RE.test(cleaned));
}

function extractValidOib(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    const match = String(value).match(/\b(\d{11})\b/);
    if (!match) return null;
    const { oib } = validateOib(match[1]);
    return oib;
}

function normalizePartyName(name) {
    if (typeof name !== 'string') return '';
    return name
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/gi, 'd')
        .toLowerCase()
        .replace(PARENTHETICAL_ROLE_RE, ' ')
        .replace(TRAILING_DATE_SUFFIX_RE, ' ')
        .replace(CORPORATE_SUFFIX_RE, ' ')
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function extractCorporateStem(normName) {
    if (!normName) return '';
    const stripped = normName.replace(CORPORATE_SPELLED_RE, '').replace(/\s+/g, ' ').trim();
    return stripped && stripped !== normName ? stripped : '';
}

function buildTrigramSet(value) {
    const padded = `  ${value}  `;
    const grams = new Set();
    for (let index = 0; index <= padded.length - 3; index += 1) {
        grams.add(padded.slice(index, index + 3));
    }
    return grams;
}

function makeNameEntry(normName) {
    const tokenArray = normName ? normName.split(/\s+/).filter(Boolean) : [];
    const sortedJoined = tokenArray.length > 0 ? [...tokenArray].sort().join(' ') : '';
    return {
        normName,
        stem: extractCorporateStem(normName),
        tokens: new Set(tokenArray),
        tokenArray,
        prefix3: normName.slice(0, 3),
        trigrams: buildTrigramSet(normName),
        sortedJoined,
    };
}

function levenshteinSimilarity(a, b) {
    if (!a || !b) return 0;
    const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
    for (let i = 1; i <= a.length; i += 1) {
        let diagonal = previous[0];
        previous[0] = i;
        for (let j = 1; j <= b.length; j += 1) {
            const above = previous[j];
            previous[j] = Math.min(previous[j] + 1, previous[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
            diagonal = above;
        }
    }
    return 1 - previous[b.length] / Math.max(a.length, b.length);
}

function tokenSortSimilarity(left, right) {
    const a = typeof left === 'string'
        ? left.split(/\s+/).filter(Boolean).sort().join(' ')
        : (left?.sortedJoined || '');
    const b = typeof right === 'string'
        ? right.split(/\s+/).filter(Boolean).sort().join(' ')
        : (right?.sortedJoined || '');
    return levenshteinSimilarity(a, b);
}

function trigramSimilarity(left, right) {
    const a = typeof left === 'string' ? buildTrigramSet(left) : (left?.trigrams || new Set());
    const b = typeof right === 'string' ? buildTrigramSet(right) : (right?.trigrams || new Set());
    if (!a.size || !b.size) return 0;
    let shared = 0;
    for (const gram of a) if (b.has(gram)) shared += 1;
    return (2 * shared) / (a.size + b.size);
}

function fuzzyNameMatch(left, right) {
    const leftEntry = typeof left === 'string' ? makeNameEntry(left) : left;
    const rightEntry = typeof right === 'string' ? makeNameEntry(right) : right;
    if (!leftEntry?.normName || !rightEntry?.normName) return false;

    let shared = 0;
    const [smaller, larger] = leftEntry.tokens.size <= rightEntry.tokens.size
        ? [leftEntry.tokens, rightEntry.tokens]
        : [rightEntry.tokens, leftEntry.tokens];
    for (const token of smaller) {
        if (larger.has(token)) shared += 1;
    }

    const shortAliasExpansion = Math.min(leftEntry.tokens.size, rightEntry.tokens.size) === 1 && shared === 1;
    if (shortAliasExpansion) return true;

    if (
        (leftEntry.stem && leftEntry.stem === rightEntry.normName)
        || (rightEntry.stem && rightEntry.stem === leftEntry.normName)
        || (leftEntry.stem && rightEntry.stem && leftEntry.stem === rightEntry.stem)
    ) {
        return true;
    }

    // O(1) gate before expensive Levenshtein / trigram similarity:
    // skip pairs with length ratio < 0.45 or neither shared token nor matching prefix3.
    const maxLen = Math.max(leftEntry.normName.length, rightEntry.normName.length);
    const minLen = Math.min(leftEntry.normName.length, rightEntry.normName.length);
    if (maxLen === 0 || (minLen / maxLen) < 0.45) return false;
    if (shared === 0 && leftEntry.prefix3 !== rightEntry.prefix3) return false;

    return tokenSortSimilarity(leftEntry, rightEntry) >= 0.72
        || trigramSimilarity(leftEntry, rightEntry) >= 0.68;
}

function dominantOibFromCounts(counts) {
    if (!counts || counts.size === 0) return null;
    if (counts.size === 1) return counts.keys().next().value;
    let topOib = null;
    let topWeight = 0;
    let secondWeight = 0;
    let totalWeight = 0;
    for (const [oib, weight] of counts) {
        totalWeight += weight;
        if (weight > topWeight) {
            secondWeight = topWeight;
            topWeight = weight;
            topOib = oib;
        } else if (weight > secondWeight) {
            secondWeight = weight;
        }
    }
    if (topOib && topWeight >= 2 && totalWeight > 0 && (topWeight / totalWeight) >= 0.70 && topWeight > secondWeight) {
        return topOib;
    }
    return null;
}

function buildCanonicalParties(analyses = [], entries = []) {
    const byId = new Map();
    const oibCandidatesByName = new Map();
    const resolvedOibCache = new Map();
    let cachedCandidates = null;
    let candidatesDirty = true;

    const getCandidateEntries = () => {
        if (!candidatesDirty && cachedCandidates) return cachedCandidates;
        cachedCandidates = [];
        for (const [normName, counts] of oibCandidatesByName) {
            const dominantOib = dominantOibFromCounts(counts);
            if (!dominantOib) continue;
            cachedCandidates.push({
                ...makeNameEntry(normName),
                dominantOib,
            });
        }
        candidatesDirty = false;
        return cachedCandidates;
    };

    const recordOibName = (normName, oib, weight = 1) => {
        if (!normName || !oib) return;
        let counts = oibCandidatesByName.get(normName);
        if (!counts) {
            counts = new Map();
            oibCandidatesByName.set(normName, counts);
        }
        counts.set(oib, (counts.get(oib) || 0) + weight);
        resolvedOibCache.clear();
        candidatesDirty = true;
    };

    const expandAcronymEntry = (normName) => {
        if (!normName) return null;
        if (ACRONYM_EXPANSIONS[normName]) return makeNameEntry(ACRONYM_EXPANSIONS[normName]);
        const tokens = normName.split(/\s+/).filter(Boolean);
        if (tokens.length > 1 && ACRONYM_EXPANSIONS[tokens[0]]) {
            return makeNameEntry([ACRONYM_EXPANSIONS[tokens[0]], ...tokens.slice(1)].join(' '));
        }
        return null;
    };

    const resolveNameOib = (normName) => {
        if (!normName) return null;
        if (resolvedOibCache.has(normName)) return resolvedOibCache.get(normName);

        const exact = oibCandidatesByName.get(normName);
        if (exact) {
            const exactOib = dominantOibFromCounts(exact);
            if (exactOib || exact.size > 1) {
                resolvedOibCache.set(normName, exactOib);
                return exactOib;
            }
        }

        const queryEntry = makeNameEntry(normName);
        const candidates = getCandidateEntries();
        const matchedOibs = new Set();
        for (const candidate of candidates) {
            if (!fuzzyNameMatch(queryEntry, candidate)) continue;
            matchedOibs.add(candidate.dominantOib);
            if (matchedOibs.size > 1) {
                resolvedOibCache.set(normName, null);
                return null;
            }
        }
        if (matchedOibs.size === 0) {
            const expandedQuery = expandAcronymEntry(normName);
            for (const candidate of candidates) {
                const candidateExpanded = expandAcronymEntry(candidate.normName);
                const aliasMatches = (expandedQuery && (
                    expandedQuery.normName === candidate.normName
                    || fuzzyNameMatch(expandedQuery, candidate)
                )) || (candidateExpanded && (
                    candidateExpanded.normName === queryEntry.normName
                    || fuzzyNameMatch(queryEntry, candidateExpanded)
                ));
                if (!aliasMatches) continue;
                matchedOibs.add(candidate.dominantOib);
                if (matchedOibs.size > 1) {
                    resolvedOibCache.set(normName, null);
                    return null;
                }
            }
        }
        const resolved = matchedOibs.values().next().value || null;
        resolvedOibCache.set(normName, resolved);
        return resolved;
    };

    const recordSighting = ({ name, oib, role, docId = null }) => {
        const cleanName = cleanString(name);
        if (cleanName && ACCOUNTING_TOTAL_LABEL_RE.test(cleanName)) return null;
        const validOib = extractValidOib(oib);
        if (!validOib && cleanName && NON_PARTY_ACCOUNT_LABEL_RE.test(cleanName)) return null;
        const normName = normalizePartyName(cleanName || '');
        if (!validOib && !normName) return null;

        if (validOib && normName) recordOibName(normName, validOib, 1);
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

    // Pass 1: seed OIB->name mappings from entries (weight 5) and analyses (weight 1)
    // so name-only sightings can link to OIBs even across noisy extractions.
    for (const entry of Array.isArray(entries) ? entries : []) {
        const participants = entry?.caseInfo?.participants || entry?.participants || [];
        for (const p of Array.isArray(participants) ? participants : []) {
            if (!p || typeof p !== 'object') continue;
            if (isAccountingTotalLabel(p.name)) continue;
            const validOib = extractValidOib(p.oib);
            const normName = normalizePartyName(p.name || '');
            recordOibName(normName, validOib, 5);
        }
    }
    for (const analysis of Array.isArray(analyses) ? analyses : []) {
        const candidates = [
            ...(Array.isArray(analysis?.parties) ? analysis.parties : []),
            ...(Array.isArray(analysis?.documentParties) ? analysis.documentParties : []),
        ];
        for (const p of candidates) {
            if (!p || typeof p !== 'object') continue;
            if (isAccountingTotalLabel(p.name)) continue;
            const validOib = extractValidOib(p.oib);
            const normName = normalizePartyName(p.name || '');
            recordOibName(normName, validOib, 1);
        }
        for (const amt of Array.isArray(analysis?.amounts) ? analysis.amounts : []) {
            if (!amt || typeof amt !== 'object') continue;
            const pOib = extractValidOib(amt.payerOib);
            const pNorm = isAccountingTotalLabel(amt.payerName) ? '' : normalizePartyName(amt.payerName || '');
            if (pOib && pNorm) recordOibName(pNorm, pOib, 1);
            const rOib = extractValidOib(amt.recipientOib);
            const rNorm = isAccountingTotalLabel(amt.recipientName) ? '' : normalizePartyName(amt.recipientName || '');
            if (rOib && rNorm) recordOibName(rNorm, rOib, 1);
        }
        for (const prop of Array.isArray(analysis?.propertyFlow) ? analysis.propertyFlow : []) {
            if (!prop || typeof prop !== 'object') continue;
            const trOib = extractValidOib(prop.transferorOib);
            const trNorm = isAccountingTotalLabel(prop.transferor) ? '' : normalizePartyName(prop.transferor || '');
            if (trOib && trNorm) recordOibName(trNorm, trOib, 1);
            const teOib = extractValidOib(prop.transfereeOib);
            const teNorm = isAccountingTotalLabel(prop.transferee) ? '' : normalizePartyName(prop.transferee || '');
            if (teOib && teNorm) recordOibName(teNorm, teOib, 1);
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
        const cleanName = cleanString(name);
        if (cleanName && ACCOUNTING_TOTAL_LABEL_RE.test(cleanName)) return null;
        const validOib = extractValidOib(oib);
        if (validOib) return `oib:${validOib}`;
        if (cleanName && NON_PARTY_ACCOUNT_LABEL_RE.test(cleanName)) return null;
        const normName = normalizePartyName(cleanName || '');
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
    ACCOUNTING_TOTAL_LABEL_RE,
    NON_PARTY_ACCOUNT_LABEL_RE,
    isAccountingTotalLabel,
    extractValidOib,
    normalizePartyName,
    buildCanonicalParties,
};
