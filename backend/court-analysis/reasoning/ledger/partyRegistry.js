'use strict';

const { validateOib } = require('../../utils/oibValidator');
const { classifyLedgerAccount, isQuarantinedDomain } = require('./chartOfAccounts');

const CORPORATE_SUFFIX_RE = /\b(?:d\.?\s*o\.?\s*o\.?|j\.?\s*d\.?\s*o\.?\s*o\.?|d\.?\s*d\.?|k\.?\s*d\.?|j\.?\s*t\.?\s*d\.?|u\s+(?:ste[cč]aj[ua]?|sta[cč]aju|strefaju|stecaj|likvidacij[ai]))\b/gi;
const CORPORATE_SPELLED_RE = /\b(?:jednostavno\s+drustvo\s+s\s+ogranicenom\s+odgovornoscu|drustvo\s+s\s+ogranicenom\s+odgovornoscu|dionicko\s+drustvo|komanditno\s+drustvo|javno\s+trgovacko\s+drustvo)\b.*$/i;
const PARENTHETICAL_ROLE_RE = /\(\s*(?:(?:prethodni|bivsi|raniji|novi|razlucni|stecajni)\s+)?(?:ovrhovoditelj|ovrsenik|vjerovnik|duznik|upravitelj|tuzitelj|tuzenik|predlagatelj|protustranka|cesionar|cedent|kupac|pravni\s+sljednik)(?:[^)]*)\)|\s*\(\s*u\s+(?:stecaju|likvidaciji)\s*\)/gi;
const TRAILING_DATE_SUFFIX_RE = /(?:[\/\-–]\s*)?\b\d{1,2}\.\d{1,2}\.\d{2,4}\.?\s*$/;
const PARENTHETICAL_DATE_RE = /\(\s*\d{1,2}\.\d{1,2}\.\d{2,4}\.?\s*\)/g;
const PARENTHETICAL_PROTIV_RE = /\(\s*protiv\s+[^)]*\)/gi;
const LAWSUIT_TAIL_RE = /\s+(?:protiv|vs\.?)\s+.*$/i;
const LEADING_ROLE_WRAPPER_RE = /^(?:(?:prethodni|biv[sš]i|raniji|novi|razlu[cč]ni|ste[cč]ajni)\s+)?(?:tu[zž]itelj|tu[zž]enik|vjerovnik|du[zž]nik|upravitelj|punomo[cć]nik|ovrhovoditelj|ovr[sš]enik|predlagatelj|protustranka|cesionar|ustupitelj|cedent|kupac|prodavatelj|vlasnik|zakupodavac|zakupnik|osporavatelj)\s*(?:\(([^)]+)\)|[:\-–]\s*(.+))$/i;
const LEADING_ROLE_PREFIX_RE = /^(?:(?:prethodni|biv[sš]i|raniji|novi|razlu[cč]ni|ste[cč]ajni)\s+)?(?:tu[zž]itelj|tu[zž]enik|vjerovnik|du[zž]nik|ste[cč]ajni\s+upravitelj|punomo[cć]nik|ovrhovoditelj|ovr[sš]enik|predlagatelj|protustranka|prodavatelj|vlasnik|zakupodavac|zakupnik|osporavatelj)\s+(?!\()/i;
const TRAILING_I_DR_RE = /\s+i\s+dr\.?\s*$/i;
const INLINE_OIB_RE = /\bOIB\s*:?\s*\d{11}\b/gi;
const INLINE_OIB_TEST_RE = /\bOIB\s*:?\s*\d{11}\b/i;
const MULTI_CORP_JOIN_RE = /\b(?:d\.?\s*o\.?\s*o\.?|d\.?\s*d\.?|j\.?\s*d\.?\s*o\.?\s*o\.?)\b.*\bi\b.*\b(?:d\.?\s*o\.?\s*o\.?|d\.?\s*d\.?|j\.?\s*d\.?\s*o\.?\s*o\.?)\b/i;
const OCR_STECAJ_RE = /\bu\s+(?:sta[cč]aju|strefaju|stecaj\b)/i;
const PARENTHETICAL_NOTE_RE = /\([^)]+\)/;
const LEADING_ALLCAPS_WORD_RE = /^[A-ZČĆĐŠŽ]{4,}\b/;
const TRAILING_CITY_COMMA_RE = /,\s*(?:Split|Zagreb|Rijeka|Osijek|Zadar|Šibenik|Sibenik|Dubrovnik|Pula|Varaždin|Varazdin|Karlovac)\s*$/i;
const LEADING_NUMBERING_RE = /^\d+\.?\s+/;

const ACCOUNTING_TOTAL_LABEL_RE = /(?:^|\b)(?:ukupno|sveukupno|rekapitulacija|grupa\s+\d+|prihodi\s+od|rashodi|gubici|odgo[dđ]eni\s+prihodi|dug\.?\s*obv\.?|dev\.?\s*dug\.?\s*kr\.?|dugor\.?\s*kr\.?|kratkoro[cčć]n\w*\s+(?:obvez[ae]|rezerv(?:iranj|ranj|acij)\w*)|dugoro[cčć]n\w*\s+(?:obvez[ae]|rezerv(?:iranj|ranj|acij)\w*)|(?:amum|akum)\.?\s*amort\w*|materijaln\w*\s+tro[sš]kov\w*)\b|^(?:svega|zbroj|sintetika\b|analitika\b|bruto\s+bilanca\b|neto\s+bilanca\b|glavna\s+knjiga\b|tabela\s+[ivxlcdm\d]+|tablica\s+[ivxlcdm\d]+|ukupn[aoe]\s+(?:aktiva|pasiva|imovina|obveze|prihodi|rashodi|vrijednost|tra[zž]bina)|preneseni\s+gubitak|gubitak\s+teku[cć]e\s+godine|dobit\s+teku[cć]e\s+godine|klasa\s+\d+|kapital\s+i\s+rezerve|izvanbilan[cč]ni\s+zapisi|aktiva|pasiva|(?:zatezne\s+)?kamat[ae]|glavnica|tro[sš]kovi\s+ste[cč]ajnog\s+postupka|(?:prvi|drugi|tre[cć]i|iv|v|i{1,3})\.?\s+vi[sš]\w*\s+isplatn\w*\s+red\w*|ste[cč]ajni\s+vjerovnici\b|svi\s+(?:ostali\s+)?vjerovnici\b|vjerovnici\s+(?:i+\.?|ii+\.?|iii+\.?|prvog|drugog|vi[sš]eg|ni[zž]eg)\s*|ostali\s+vjerovnici|radnici|dobavlja[cč]i|ste[cč]ajna\s+masa(?:\s+u\s+ste[cč]aju)?|zavr[sš]n[ae]\s+diob[ae]|unov[cč]enj[ae]\s+imovin[ae])\s*$/iu;
const NON_PARTY_ACCOUNT_LABEL_RE = /^(?:potra[zž]ivanj[ae]\s+(?:od|za|prema|po|du[zž]nika)\b|potra[zž]ivan\w*\s+(?:od|prema)\b|obvez[ae]\s+(?:prema|za|po)\b|dani\s+zajmovi\b|primljeni\s+zajmovi\b|dug\.?\s*kredit|kratk\.?\s*kredit|dug\.?\s*obv\.?|dev\.?\s*dug\.?\s*kr\.?|dugor\.?\s*kr\.?|dugoro[cčć]n|kratkoro[cčć]n|grad\.?\s*obj|gra[dđ]\.?\s*obj|(?:amum|akum)\.?\s*amort\w*|poslovn[ia]\s+(?:prostor|zgrada)\b|zemlji[sš]t[ea]\b|nekretnin\w*\b|katastarsk\w*\s+[cč]estica\b|zk\.?\s*ul\.?\s*br\.?\b|zalihe\b|blagajna\b|konto\s*\d+|analiti[cč]ki\s+(?:konto|ra[cč]un)\b|sinteti[cč]ki\s+(?:konto|ra[cč]un)\b|sintetika\b|analitika\b|bruto\s+bilanca\b|neto\s+bilanca\b|glavna\s+knjiga\b|tro[sš]kovi\s+(?:postupka|ukupno|ste[cč]ajnog\s+postupka)\b|materijaln\w*\s+tro[sš]kov\w*|nerealno\s+procijenjena|rezerv(?:iranj|ranj|acij)|grupa\s+\d+|prihodi\s+od\b|rashodi\b|gubici\b|odgo[dđ]eni\s+prihodi\b)|^(?:kupac|cesionar(?:\s*\([^)]*\))?|cedent(?:\s*\([^)]*\))?|cesionari\b.*|vjerovnik|du[zž]nik|ste[cč]ajni\s+(?:du[zž]nik|upravitelj|vjerovnik)(?:\s*\([^)]*\))?|razlu[cč]ni\s+vjerovnik|ovrhovoditelj|ovr[sš]enik|predlagatelj|protustranka|tu[zž]itelj|tu[zž]enik|sud|ste[cč]ajna\s+masa(?:\s+u\s+ste[cč]aju)?|(?:zatezne\s+)?kamat[ae]|glavnica|ostali\s+vjerovnici|radnici|dobavlja[cč]i|(?:primatelj|ustupitelj|prenositelj|stjecatelj)(?:\s+tra[zž]bin[ae])?|novi\s+vjerovnik|raniji\s+vjerovnik|zavr[sš]n[ae]\s+diob[ae]|unov[cč]enj[ae]\s+imovin[ae])\s*$/iu;
const SLASH_DATE_TAG_RE = /^[^/]{1,30}\s*\/\s*\d{1,2}\.\d{1,2}\.\d{2,4}\.?\s*$/;
const DISPLAY_CAPTION_TAIL_RE = /\s+(?:protiv\s+.*|vs\.?\s+.*|kao\s+\w+\s+za\s+.*)$/i;

const GENERIC_SINGLE_TOKEN_STOPWORDS = new Set([
    'banka', 'hrvatska', 'split', 'zagreb', 'rijeka', 'osijek', 'zadar', 'grad',
    'opcina', 'zupanija', 'republika', 'drustvo', 'trgovina', 'promet', 'usluge',
    'ivan', 'marko', 'josip', 'ante', 'luka', 'petar', 'stjepan', 'kerum',
    'agencija', 'zavod', 'fond', 'uprava', 'ministarstvo', 'sud', 'javna',
    'ustanova', 'zadruga', 'centar', 'institut', 'holding', 'grupa', 'export',
    'import', 'komerc', 'commerce', 'projekt', 'invest', 'nekretnine', 'turizam',
    'hotel', 'hoteli', 'poduzece', 'tvornica', 'stecajna', 'masa', 'novi', 'stari',
]);

const CANONICAL_ROLE_RULES = [
    ['razlucni_vjerovnik', /\b(?:razlucn\w*|zalozn\w*|hipotekarn\w*)\b/],
    ['stecajni_upravitelj', /\b(?:stecajn\w*\s+upravitelj\w*|privremen\w*\s+upravitelj\w*|upravitelj\w*)\b/],
    ['cesionar', /\b(?:cesionar\w*|stjecatelj\w*|novi\s+vjerovnik|primatelj\s+ustupa|otkupitelj\w*)\b/],
    ['ustupitelj', /\b(?:ustupitelj\w*|cedent\w*|prenositelj\w*|prijenosnik\w*|prethodni\s+vjerovnik)\b/],
    ['duznik', /\b(?:duznik\w*|stecajn\w*\s+duznik\w*|ovrsenik\w*|protustranka|protivnik\s+osiguranja)\b/],
    ['vjerovnik', /\b(?:vjerovnik\w*|ispitan\w*\s+trazbin\w*|osporen\w*\s+trazbin\w*|utvrdjen\w*\s+trazbin\w*|viseg\s+isplatnog\s+reda|nizeg\s+isplatnog\s+reda)\b/],
    ['platitelj', /\b(?:platitelj\w*|uplatitelj\w*|isplatitelj\w*)\b/],
    ['primatelj', /\b(?:primatelj\w*|korisnik\s+isplate)\b/],
    ['kupac', /\b(?:kupac|kupci|ponuditelj\w*|najpovoljniji\s+ponuditelj)\b/],
    ['tuzenik', /\b(?:tuzenik\w*|tuzena|tuzeni)\b/],
    ['tuzitelj', /\b(?:tuzitelj\w*|predlagatelj\w*|ovrhovoditelj\w*|podnositelj\w*|zalitelj\w*)\b/],
    ['sud', /\b(?:sud|trgovacki\s+sud|opcinski\s+sud|visoki\s+trgovacki\s+sud|javni\s+biljeznik|fina|financijska\s+agencija|sudac)\b/],
];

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

function stripLeadingNumbering(value) {
    return typeof value === 'string' ? value.replace(LEADING_NUMBERING_RE, '').trim() : '';
}

function isAccountingTotalLabel(value) {
    const cleaned = cleanString(value);
    if (!cleaned) return false;
    const withoutNum = stripLeadingNumbering(cleaned);
    return ACCOUNTING_TOTAL_LABEL_RE.test(cleaned) || ACCOUNTING_TOTAL_LABEL_RE.test(withoutNum);
}

function isRoleOnlyLabel(value) {
    const cleaned = cleanString(value);
    if (!cleaned) return false;
    const segments = cleaned.split('/').map((s) => stripLeadingNumbering(s.trim())).filter(Boolean);
    if (segments.length === 0) return false;
    return segments.every((seg) => NON_PARTY_ACCOUNT_LABEL_RE.test(seg));
}

function isNonPartyAccountLabel(value) {
    const cleaned = cleanString(value);
    if (!cleaned) return false;
    const withoutNum = stripLeadingNumbering(cleaned);
    return NON_PARTY_ACCOUNT_LABEL_RE.test(cleaned)
        || NON_PARTY_ACCOUNT_LABEL_RE.test(withoutNum)
        || isRoleOnlyLabel(cleaned);
}

// Wave 3 (Item 20) — domain gating: GL accounts (Historical:GL), real-estate
// descriptions (Estate:Assets) and debtor receivables (Estate:Receivables)
// must never create bankruptcy creditor rows in canonical_parties.
const NON_CREDITOR_PARTY_DOMAINS = new Set(['historical_gl', 'estate_assets', 'estate_receivables']);

function isNonCreditorPartyLabel(name, context = {}) {
    if (!name || typeof name !== 'string') return false;
    const { ledgerDomain } = classifyLedgerAccount({
        kind: 'party',
        description: name,
        tableKind: context.tableKind || null,
        docLane: context.docLane || null,
    });
    return isQuarantinedDomain(ledgerDomain) || NON_CREDITOR_PARTY_DOMAINS.has(ledgerDomain);
}

function isMultiPartyCaption(rawName) {
    if (typeof rawName !== 'string') return false;
    const trimmed = rawName.trim();
    if (!trimmed) return false;
    return LAWSUIT_TAIL_RE.test(trimmed) || MULTI_CORP_JOIN_RE.test(trimmed);
}

function canonicalizePartyRole(rawRole) {
    if (typeof rawRole !== 'string') return null;
    const trimmed = rawRole.trim();
    if (!trimmed) return null;
    const norm = trimmed
        .replace(/đ/gi, 'dj')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
    if (!norm) return null;
    if (/\b\d{11}\b/.test(norm)) return null;
    if (/\b(?:d\.?\s*o\.?\s*o\.?|j\.?\s*d\.?\s*o\.?\s*o\.?|d\.?\s*d\.?|stecajna\s+masa\s+iza)\b/i.test(norm)) return null;

    for (const [canonicalKey, pattern] of CANONICAL_ROLE_RULES) {
        if (pattern.test(norm)) return canonicalKey;
    }

    if (norm.length > 45 || norm.split(/\s+/).length > 5) return null;
    return 'ostalo';
}

function extractValidOib(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    const match = String(value).match(/\b(\d{11})\b/);
    if (!match) return null;
    const { oib } = validateOib(match[1]);
    return oib;
}

function preprocessPartyName(name) {
    if (typeof name !== 'string') return '';
    let value = name.trim();
    const wrapperMatch = value.match(LEADING_ROLE_WRAPPER_RE);
    if (wrapperMatch) {
        value = (wrapperMatch[1] || wrapperMatch[2] || '').trim();
    } else {
        value = value.replace(LEADING_ROLE_PREFIX_RE, '').trim();
    }
    value = value
        .replace(LAWSUIT_TAIL_RE, ' ')
        .replace(PARENTHETICAL_PROTIV_RE, ' ')
        .replace(INLINE_OIB_RE, ' ')
        .replace(TRAILING_CITY_COMMA_RE, ' ')
        .replace(TRAILING_I_DR_RE, ' ');
    return value;
}

function normalizePartyName(name) {
    if (typeof name !== 'string') return '';
    return preprocessPartyName(name)
        .replace(/đ/gi, 'dj')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(PARENTHETICAL_ROLE_RE, ' ')
        .replace(PARENTHETICAL_PROTIV_RE, ' ')
        .replace(PARENTHETICAL_DATE_RE, ' ')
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

function lcsLength(a, b) {
    if (!a || !b) return 0;
    const m = a.length;
    const n = b.length;
    let prev = new Array(n + 1).fill(0);
    for (let i = 1; i <= m; i += 1) {
        const curr = new Array(n + 1).fill(0);
        for (let j = 1; j <= n; j += 1) {
            curr[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], curr[j - 1]);
        }
        prev = curr;
    }
    return prev[n];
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

    if (Math.min(leftEntry.tokens.size, rightEntry.tokens.size) === 1 && shared === 1) {
        const singleTok = leftEntry.tokens.size === 1 ? leftEntry.tokenArray[0] : rightEntry.tokenArray[0];
        const multiTokens = leftEntry.tokens.size === 1 ? rightEntry.tokenArray : leftEntry.tokenArray;
        if (
            singleTok
            && singleTok.length >= 3
            && !GENERIC_SINGLE_TOKEN_STOPWORDS.has(singleTok)
            && multiTokens[0] === singleTok
        ) {
            return true;
        }
    }

    if (
        (leftEntry.stem && leftEntry.stem === rightEntry.normName)
        || (rightEntry.stem && rightEntry.stem === leftEntry.normName)
        || (leftEntry.stem && rightEntry.stem && leftEntry.stem === rightEntry.stem)
    ) {
        return true;
    }

    // O(1) gate before expensive Levenshtein / trigram similarity:
    // skip pairs with length ratio < 0.45 or (for short strings) neither shared token nor matching prefix3.
    const maxLen = Math.max(leftEntry.normName.length, rightEntry.normName.length);
    const minLen = Math.min(leftEntry.normName.length, rightEntry.normName.length);
    if (maxLen === 0 || (minLen / maxLen) < 0.45) return false;
    if (shared === 0 && leftEntry.prefix3 !== rightEntry.prefix3 && minLen < 5) return false;

    if (tokenSortSimilarity(leftEntry, rightEntry) >= 0.72 || trigramSimilarity(leftEntry, rightEntry) >= 0.68) {
        return true;
    }

    // OCR first-token corruption with shared anchor token (e.g. "denomi novi" vs "diokom novi").
    if (shared >= 1 && leftEntry.tokens.size === 2 && rightEntry.tokens.size === 2) {
        const leftDiff = leftEntry.tokenArray.find((t) => !rightEntry.tokens.has(t));
        const rightDiff = rightEntry.tokenArray.find((t) => !leftEntry.tokens.has(t));
        if (
            leftDiff
            && rightDiff
            && leftDiff[0] === rightDiff[0]
            && Math.min(leftDiff.length, rightDiff.length) >= 5
            && Math.abs(leftDiff.length - rightDiff.length) <= 1
        ) {
            const ratio = lcsLength(leftDiff, rightDiff) / Math.max(leftDiff.length, rightDiff.length);
            if (ratio >= 0.5) return true;
        }
    }

    return false;
}

function isBareOib(value) {
    return typeof value === 'string' && /^\d{11}$/.test(value.trim());
}

function scoreDisplayName(alias) {
    if (!alias || isBareOib(alias)) return -1000;
    let score = 100;
    if (isRoleOnlyLabel(alias)) score -= 80;
    if (LAWSUIT_TAIL_RE.test(alias)) score -= 40;
    if (LEADING_ROLE_WRAPPER_RE.test(alias) || LEADING_ROLE_PREFIX_RE.test(alias)) score -= 35;
    if (OCR_STECAJ_RE.test(alias)) score -= 30;
    if (TRAILING_DATE_SUFFIX_RE.test(alias)) score -= 25;
    if (/^kredit\s+/i.test(alias)) score -= 25;
    if (/\bkao\s+\w+\s+za\b/i.test(alias)) score -= 35;
    if (PARENTHETICAL_NOTE_RE.test(alias)) score -= 20;
    if (INLINE_OIB_TEST_RE.test(alias)) score -= 15;
    if (LEADING_ALLCAPS_WORD_RE.test(alias)) score -= 6;
    if (alias === alias.toUpperCase() && alias.length > 6) score -= 5;
    score += Math.min(alias.length, 40) * 0.1;
    return score;
}

function sanitizeDisplayName(value) {
    if (typeof value !== 'string') return value;
    const stripped = value.replace(DISPLAY_CAPTION_TAIL_RE, '').trim();
    return stripped.length >= 3 ? stripped : value;
}

function pickBestDisplayName(aliases, fallback) {
    const list = Array.from(aliases || []).filter((a) => a && !isBareOib(a));
    if (list.length === 0) return sanitizeDisplayName(fallback);
    let best = list[0];
    let bestScore = scoreDisplayName(best);
    for (let i = 1; i < list.length; i += 1) {
        const candidate = list[i];
        const candidateScore = scoreDisplayName(candidate);
        if (candidateScore > bestScore) {
            best = candidate;
            bestScore = candidateScore;
        }
    }
    return sanitizeDisplayName(best);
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
    const oibNameWeights = new Map();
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
        let byName = oibNameWeights.get(oib);
        if (!byName) {
            byName = new Map();
            oibNameWeights.set(oib, byName);
        }
        byName.set(normName, (byName.get(normName) || 0) + weight);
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

    const namesShareIdentity = (normA, normB) => {
        if (!normA || !normB) return false;
        if (normA === normB) return true;
        if (normA.length >= 3 && normB.length >= 3 && (normA.includes(normB) || normB.includes(normA))) return true;
        const entryA = makeNameEntry(normA);
        const entryB = makeNameEntry(normB);
        if (fuzzyNameMatch(entryA, entryB)) return true;
        const expA = expandAcronymEntry(normA);
        const expB = expandAcronymEntry(normB);
        if (expA && (expA.normName === normB || fuzzyNameMatch(expA, entryB))) return true;
        if (expB && (expB.normName === normA || fuzzyNameMatch(entryA, expB))) return true;
        for (const tok of entryA.tokens) {
            if (tok.length >= 3 && !GENERIC_SINGLE_TOKEN_STOPWORDS.has(tok) && entryB.tokens.has(tok)) {
                return true;
            }
        }
        return false;
    };

    const isConflictingOibName = (normName, targetOib) => {
        if (!normName || !targetOib) return false;
        const mappedOib = resolveNameOib(normName);
        if (mappedOib && mappedOib !== targetOib) return true;
        const weights = oibNameWeights.get(targetOib);
        if (!weights || weights.size === 0) return false;
        let topName = null;
        let topWeight = 0;
        for (const [candidateName, weight] of weights) {
            if (weight > topWeight) {
                topWeight = weight;
                topName = candidateName;
            }
        }
        if (!topName || topWeight < 2) return false;
        const selfWeight = weights.get(normName) || 0;
        if (selfWeight >= topWeight) return false;
        return !namesShareIdentity(normName, topName);
    };

    const recordSighting = ({ name, oib, role, docId = null, grounded, context = {} }) => {
        const cleanName = cleanString(name);
        if (cleanName && (isAccountingTotalLabel(cleanName) || isNonCreditorPartyLabel(cleanName, context))) return null;
        const validOib = extractValidOib(oib);
        const isRoleOnly = Boolean(cleanName && isRoleOnlyLabel(cleanName));
        if (!validOib && cleanName && (isNonPartyAccountLabel(cleanName) || isNonCreditorPartyLabel(cleanName, context) || (SLASH_DATE_TAG_RE.test(cleanName) && !resolveNameOib(normalizePartyName(cleanName))))) return null;
        const normName = isRoleOnly ? '' : normalizePartyName(cleanName || '');
        if (!validOib && !normName) return null;

        let resolvedOib = validOib || (normName ? resolveNameOib(normName) : null);
        if (validOib && normName && (grounded === false || isConflictingOibName(normName, validOib))) {
            const nameBoundOib = resolveNameOib(normName);
            resolvedOib = (nameBoundOib && nameBoundOib !== validOib) ? nameBoundOib : null;
        }
        if (!resolvedOib && !normName) return null;
        const canonicalPartyId = resolvedOib ? `oib:${resolvedOib}` : `name:${normName}`;

        if (!byId.has(canonicalPartyId)) {
            byId.set(canonicalPartyId, {
                canonicalPartyId,
                name: (isRoleOnly ? null : cleanName) || resolvedOib,
                oib: resolvedOib,
                normalizedName: normName || null,
                roles: new Set(),
                aliases: new Set(),
                docIds: new Set(),
            });
        }
        const entry = byId.get(canonicalPartyId);
        if (cleanName && !isRoleOnly && !(resolvedOib && grounded === false && isConflictingOibName(normName, resolvedOib))) {
            entry.aliases.add(cleanName);
            if (!entry.name || isBareOib(entry.name)) {
                entry.name = cleanName;
            }
        }
        if (resolvedOib && !entry.oib) entry.oib = resolvedOib;
        if (normName && !entry.normalizedName) entry.normalizedName = normName;
        const canonicalRole = canonicalizePartyRole(role);
        if (canonicalRole) entry.roles.add(canonicalRole);
        if (docId) entry.docIds.add(docId);
        return canonicalPartyId;
    };

    // Pass 1: seed OIB->name mappings from entries (weight 5) and analyses (weight 1)
    // so name-only sightings can link to OIBs even across noisy extractions.
    for (const entry of Array.isArray(entries) ? entries : []) {
        const participants = entry?.caseInfo?.participants || entry?.participants || [];
        for (const p of Array.isArray(participants) ? participants : []) {
            if (!p || typeof p !== 'object') continue;
            if (isAccountingTotalLabel(p.name) || isMultiPartyCaption(p.name)) continue;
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
            if (!p || typeof p !== 'object' || p.grounded === false) continue;
            if (isAccountingTotalLabel(p.name) || isRoleOnlyLabel(p.name) || isNonPartyAccountLabel(p.name) || isMultiPartyCaption(p.name)) continue;
            const validOib = extractValidOib(p.oib);
            const normName = normalizePartyName(p.name || '');
            recordOibName(normName, validOib, 1);
        }
        for (const amt of Array.isArray(analysis?.amounts) ? analysis.amounts : []) {
            if (!amt || typeof amt !== 'object' || amt.grounded === false) continue;
            const pOib = extractValidOib(amt.payerOib);
            const pNorm = (isAccountingTotalLabel(amt.payerName) || isRoleOnlyLabel(amt.payerName) || isNonPartyAccountLabel(amt.payerName) || isMultiPartyCaption(amt.payerName))
                ? ''
                : normalizePartyName(amt.payerName || '');
            if (pOib && pNorm) recordOibName(pNorm, pOib, 1);
            const rOib = extractValidOib(amt.recipientOib);
            const rNorm = (isAccountingTotalLabel(amt.recipientName) || isRoleOnlyLabel(amt.recipientName) || isNonPartyAccountLabel(amt.recipientName) || isMultiPartyCaption(amt.recipientName))
                ? ''
                : normalizePartyName(amt.recipientName || '');
            if (rOib && rNorm) recordOibName(rNorm, rOib, 1);
        }
        for (const prop of Array.isArray(analysis?.propertyFlow) ? analysis.propertyFlow : []) {
            if (!prop || typeof prop !== 'object' || prop.grounded === false) continue;
            const trOib = extractValidOib(prop.transferorOib);
            const trNorm = (isAccountingTotalLabel(prop.transferor) || isRoleOnlyLabel(prop.transferor) || isNonPartyAccountLabel(prop.transferor) || isMultiPartyCaption(prop.transferor))
                ? ''
                : normalizePartyName(prop.transferor || '');
            if (trOib && trNorm) recordOibName(trNorm, trOib, 1);
            const teOib = extractValidOib(prop.transfereeOib);
            const teNorm = (isAccountingTotalLabel(prop.transferee) || isRoleOnlyLabel(prop.transferee) || isNonPartyAccountLabel(prop.transferee) || isMultiPartyCaption(prop.transferee))
                ? ''
                : normalizePartyName(prop.transferee || '');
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
        const docContext = {
            docLane: analysis?.docLane || analysis?.extraction?.docLane || null,
            tableKind: analysis?.tableKind || analysis?.extraction?.tableKind || null,
        };
        for (const p of Array.isArray(analysis?.parties) ? analysis.parties : []) {
            if (p && typeof p === 'object') {
                recordSighting({ name: p.name, oib: p.oib, role: p.role, docId, grounded: p.grounded, context: { ...docContext, tableKind: p.tableKind || docContext.tableKind } });
            }
        }
        for (const p of Array.isArray(analysis?.documentParties) ? analysis.documentParties : []) {
            if (p && typeof p === 'object') {
                recordSighting({ name: p.name, oib: p.oib, role: p.role, docId, grounded: p.grounded, context: { ...docContext, tableKind: p.tableKind || docContext.tableKind } });
            }
        }
        for (const amt of Array.isArray(analysis?.amounts) ? analysis.amounts : []) {
            if (!amt || typeof amt !== 'object') continue;
            const amtContext = { ...docContext, tableKind: amt.tableKind || docContext.tableKind };
            recordSighting({ name: amt.payerName, oib: amt.payerOib, role: 'platitelj', docId, grounded: amt.grounded, context: amtContext });
            recordSighting({ name: amt.recipientName, oib: amt.recipientOib, role: 'primatelj', docId, grounded: amt.grounded, context: amtContext });
        }
        for (const prop of Array.isArray(analysis?.propertyFlow) ? analysis.propertyFlow : []) {
            if (!prop || typeof prop !== 'object') continue;
            const propContext = { ...docContext, tableKind: prop.tableKind || docContext.tableKind };
            recordSighting({ name: prop.transferor, oib: prop.transferorOib, role: 'prenositelj', docId, grounded: prop.grounded, context: propContext });
            recordSighting({ name: prop.transferee, oib: prop.transfereeOib, role: 'stjecatelj', docId, grounded: prop.grounded, context: propContext });
        }
    }

    // Pass 3: OIB-less name-to-name clustering (exact stem, acronym expansion, token-sort, conservative fuzzy)
    const mergedIdMap = new Map();
    const oiblessEntries = Array.from(byId.values())
        .filter((entry) => !entry.oib && entry.normalizedName)
        .map((entry) => ({
            entry,
            meta: makeNameEntry(entry.normalizedName),
            expanded: expandAcronymEntry(entry.normalizedName),
        }))
        .sort((a, b) => b.entry.docIds.size - a.entry.docIds.size
            || b.entry.aliases.size - a.entry.aliases.size
            || a.entry.canonicalPartyId.localeCompare(b.entry.canonicalPartyId));

    // Wave 3 (Item 20) — Pass 3 must NEVER merge across differing Roman
    // numerals ("I. višeg" vs "II. višeg"), differing Arabic digits
    // ("Grupa 1" vs "Grupa 2"), or ne- prefixes ("Nematerijalna" vs
    // "Materijalna"). Such pairs are different legal entities, not typos.
    const ROMAN_NUMERAL_TOKEN_RE = /^(?:i{1,3}|iv|v|vi{0,3}|ix|x)$/;
    const hasConflictingDistinguisher = (a, b) => {
        const romansOf = (entry) => new Set(entry.tokenArray.filter((tok) => ROMAN_NUMERAL_TOKEN_RE.test(tok)));
        const digitsOf = (entry) => new Set(entry.tokenArray.filter((tok) => /^\d+$/.test(tok)));
        const romansA = romansOf(a);
        const romansB = romansOf(b);
        if (romansA.size > 0 || romansB.size > 0) {
            if (romansA.size !== romansB.size || ![...romansA].every((tok) => romansB.has(tok))) return true;
        }
        const digitsA = digitsOf(a);
        const digitsB = digitsOf(b);
        if (digitsA.size > 0 || digitsB.size > 0) {
            if (digitsA.size !== digitsB.size || ![...digitsA].every((tok) => digitsB.has(tok))) return true;
        }
        const hasNePrefixConflict = (from, to) => from.tokenArray.some(
            (tok) => tok.length > 3 && tok.startsWith('ne') && to.tokens.has(tok.slice(2)),
        );
        if (hasNePrefixConflict(a, b) || hasNePrefixConflict(b, a)) return true;
        return false;
    };

    const canMergeOibless = (target, candidate) => {
        const t = target.meta;
        const c = candidate.meta;
        if (!t.normName || !c.normName) return false;
        if (hasConflictingDistinguisher(t, c)) return false;
        if (
            (t.stem && t.stem === c.normName)
            || (c.stem && c.stem === t.normName)
            || (t.stem && c.stem && t.stem === c.stem)
        ) {
            return true;
        }
        if (t.sortedJoined && t.sortedJoined === c.sortedJoined) return true;
        if (target.expanded && (
            target.expanded.normName === c.normName
            || target.expanded.sortedJoined === c.sortedJoined
        )) {
            return true;
        }
        if (candidate.expanded && (
            candidate.expanded.normName === t.normName
            || candidate.expanded.sortedJoined === t.sortedJoined
        )) {
            return true;
        }
        const maxLen = Math.max(t.normName.length, c.normName.length);
        const minLen = Math.min(t.normName.length, c.normName.length);
        if (maxLen === 0 || (minLen / maxLen) < 0.65) return false;
        let shared = 0;
        for (const tok of c.tokens) if (t.tokens.has(tok)) shared += 1;
        if (shared === 0 && t.prefix3 !== c.prefix3) return false;
        return tokenSortSimilarity(t, c) >= 0.85 || trigramSimilarity(t, c) >= 0.82;
    };

    const clusterHeads = [];
    for (const candidate of oiblessEntries) {
        const matchHead = clusterHeads.find((head) => canMergeOibless(head, candidate));
        if (!matchHead) {
            clusterHeads.push(candidate);
            continue;
        }
        const target = matchHead.entry;
        const src = candidate.entry;
        mergedIdMap.set(src.canonicalPartyId, target.canonicalPartyId);
        for (const r of src.roles) target.roles.add(r);
        for (const a of src.aliases) target.aliases.add(a);
        for (const d of src.docIds) target.docIds.add(d);
        byId.delete(src.canonicalPartyId);
    }

    const resolve = (name, oib = null) => {
        const cleanName = cleanString(name);
        if (cleanName && (isAccountingTotalLabel(cleanName) || isNonCreditorPartyLabel(cleanName))) return null;
        const validOib = extractValidOib(oib);
        const isRoleOnly = Boolean(cleanName && isRoleOnlyLabel(cleanName));
        if (validOib) {
            if (isRoleOnly || isNonCreditorPartyLabel(cleanName)) return null;
            const normForOib = cleanName ? normalizePartyName(cleanName) : '';
            if (normForOib && isConflictingOibName(normForOib, validOib)) {
                const nameBoundOib = resolveNameOib(normForOib);
                if (nameBoundOib && nameBoundOib !== validOib) return `oib:${nameBoundOib}`;
                const rawId = `name:${normForOib}`;
                return mergedIdMap.get(rawId) || rawId;
            }
            return `oib:${validOib}`;
        }
        if (cleanName && isNonPartyAccountLabel(cleanName)) return null;
        const normName = normalizePartyName(cleanName || '');
        if (!normName) return null;
        const mappedOib = resolveNameOib(normName);
        if (mappedOib) return `oib:${mappedOib}`;
        if (cleanName && SLASH_DATE_TAG_RE.test(cleanName)) return null;
        const rawId = `name:${normName}`;
        return mergedIdMap.get(rawId) || rawId;
    };

    const parties = Array.from(byId.values())
        .map((item) => ({
            canonicalPartyId: item.canonicalPartyId,
            name: pickBestDisplayName(item.aliases, item.name),
            oib: item.oib,
            normalizedName: item.normalizedName,
            roles: Array.from(item.roles).sort(),
            aliases: Array.from(item.aliases).sort(),
            documentCount: item.docIds.size,
        }))
        .sort((a, b) => b.documentCount - a.documentCount || String(a.name).localeCompare(String(b.name), 'hr'));

    return { parties, resolve, mergedIdMap };
}

module.exports = {
    ACCOUNTING_TOTAL_LABEL_RE,
    NON_PARTY_ACCOUNT_LABEL_RE,
    SLASH_DATE_TAG_RE,
    GENERIC_SINGLE_TOKEN_STOPWORDS,
    isAccountingTotalLabel,
    isRoleOnlyLabel,
    isNonPartyAccountLabel,
    isNonCreditorPartyLabel,
    pickBestDisplayName,
    canonicalizePartyRole,
    extractValidOib,
    normalizePartyName,
    tokenSortSimilarity,
    trigramSimilarity,
    buildCanonicalParties,
};
