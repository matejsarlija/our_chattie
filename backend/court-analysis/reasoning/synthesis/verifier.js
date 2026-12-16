require("dotenv").config();
const crypto = require("node:crypto");
const { withGeminiRetry, withGeminiTimeout } = require("../../../llm/retry");
const { trackUsageInvoke } = require("../../../llm/usage");
const { createOpenRouterRoleClient, outputCapWarning } = require("../../../llm/openrouterConfig");
const { createTaskRouter } = require("../../../llm/taskRouter");
const { createCreditExhaustedLatch } = require("../../../llm/creditLatch");
const { extractJsonBlock, extractJsonArray, modelContentToText } = require("../../../llm/jsonExtract");
const logger = require("../../../services/logger");
const { isPoorDocumentCoverage, hasPartialDocumentCoverage, coverageOpenQuestion, applyCoverageConfidenceGuard } = require('../ledger/coverageGuard');

const gemini = createOpenRouterRoleClient("verify");

function normalizeFindingsForVerification(report) {
    if (Array.isArray(report?.findings) && report.findings.length > 0) {
        return report.findings;
    }

    if (!Array.isArray(report?.claims)) {
        return [];
    }

    return report.claims.map((claim, index) => ({
        id: claim.id || `finding-${index + 1}`,
        text: claim.text,
        confidence: claim.confidence || 'medium',
        citations: claim.evidence || []
    }));
}

const NON_VERIFIABLE_SOURCE_TYPES = new Set(['document-link']);

function isVerifiableFinding(finding) {
    if (String(finding?.id || '').startsWith('document-')) return false;
    const sources = [...(finding.evidence || []), ...(finding.citations || [])];
    const sourceTypes = sources
        .map((source) => source?.metadata?.sourceType || source?.sourceType)
        .filter(Boolean);
    if (sourceTypes.length === 0) return true;
    return !sourceTypes.every((type) => NON_VERIFIABLE_SOURCE_TYPES.has(type));
}

const VERIFIER_FINDINGS_PER_CALL = 8;
const VERIFIER_REASON_MAX_CHARS = 160;
const VERIFIER_EVIDENCE_CHAR_BUDGET = 24000;
const VERIFIER_TOKEN_MIN_LENGTH = 3;
const VERIFIER_CHUNK_EXCERPT_CHARS = 4000;
const VERIFIER_SELECT_CHUNK_CAP = 3600;
const IDENTIFIER_REF_RE = /\b[A-ZČĆŽŠĐ]{1,5}\s*-\s*\d+\/\d{2,4}(?:-\d+)?\b/gu;

function extractIdentifierRefs(text) {
    return [...new Set(String(text || '').match(IDENTIFIER_REF_RE) || [])]
        .map((ref) => ref.replace(/\s+/g, ''));
}

function buildWindowedExcerpt(fullText, findingTerms = [], maxChars = VERIFIER_SELECT_CHUNK_CAP) {
    const text = String(fullText || '').trim();
    if (text.length <= maxChars) return text;
    const lower = text.toLowerCase();
    let bestIdx = -1;
    for (const term of findingTerms) {
        const needle = String(term || '').trim().toLowerCase();
        if (needle.length < 3) continue;
        const idx = lower.indexOf(needle);
        if (idx !== -1) {
            bestIdx = idx;
            break;
        }
    }
    if (bestIdx === -1) return text.slice(0, maxChars);
    const start = Math.max(0, bestIdx - Math.floor(maxChars / 2));
    const end = Math.min(text.length, start + maxChars);
    const adjustedStart = Math.max(0, end - maxChars);
    return text.slice(adjustedStart, end);
}
const HRK_TO_EUR_RATE = 7.53450;
const NARRATIVE_OUTLIER_RATIO = 2.5;
const NARRATIVE_AMOUNT_RE = /(\d[\d.\s\u00A0]*(?:,\d+)?)\s*(milijard[aeiou]?|mlrd\.?|milijun[aeiou]?|mil\.?|tisu[cć][aeiou]?|tis\.?)?\s*(EUR\b|eura?\b|HRK\b|kun[ae]?\b|kn\b|€)/giu;

function tokenizeForMatch(text) {
    return String(text || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .match(/[a-z0-9]+/g) || [];
}

function matchTokens(text) {
    const tokens = new Set();
    for (const token of tokenizeForMatch(text)) {
        if (token.length >= VERIFIER_TOKEN_MIN_LENGTH) tokens.add(token);
    }
    return tokens;
}

function normalizeNumString(num) {
    if (!Number.isFinite(num)) return [];
    const fixed = num.toFixed(2);
    const intOnly = Math.round(num).toString();
    const hrFormatted = num.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const enFormatted = num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return [...new Set([fixed, intOnly, hrFormatted, enFormatted, String(num)])];
}

const CROATIAN_MONTHS = new Map([
    ['siječnja', 1], ['veljače', 2], ['ožujka', 3], ['travnja', 4],
    ['svibnja', 5], ['lipnja', 6], ['srpnja', 7], ['kolovoza', 8],
    ['rujna', 9], ['listopada', 10], ['studenoga', 11], ['prosinca', 12],
]);

function normalizeCroatianDates(value) {
    return String(value || '').replace(/\b(\d{1,2})\.\s*(siječnja|veljače|ožujka|travnja|svibnja|lipnja|srpnja|kolovoza|rujna|listopada|studenoga|prosinca)\s+(\d{4})\.?/giu, (_match, day, month, year) => {
        const monthNumber = CROATIAN_MONTHS.get(month.toLocaleLowerCase('hr'));
        return monthNumber
            ? `${year}-${String(monthNumber).padStart(2, '0')}-${String(day).padStart(2, '0')}`
            : _match;
    });
}

function parseFindingNumberToken(raw) {
    const cleaned = String(raw || '').replace(/[\s\u00A0]+/g, '').trim();
    if (!cleaned) return null;
    const lastDot = cleaned.lastIndexOf('.');
    const lastComma = cleaned.lastIndexOf(',');
    let normalized = cleaned;
    if (lastDot !== -1 && lastComma !== -1) {
        normalized = lastComma > lastDot
            ? cleaned.replace(/\./g, '').replace(',', '.')
            : cleaned.replace(/,/g, '');
    } else if (lastComma !== -1) {
        normalized = /^-?\d{1,3}(?:,\d{3}){2,}$/.test(cleaned)
            ? cleaned.replace(/,/g, '')
            : cleaned.replace(/,/g, '.');
    } else if (lastDot !== -1 && /^-?\d{1,3}(?:\.\d{3}){2,}$/.test(cleaned)) {
        normalized = cleaned.replace(/\./g, '');
    }
    const num = Number(normalized);
    return Number.isFinite(num) ? num : null;
}

function extractFindingDates(text) {
    const normalizedFindingDates = normalizeCroatianDates(text);
    const dateCandidates = [
        ...(normalizedFindingDates.match(/\b\d{4}-\d{2}-\d{2}\b/g) || []),
        ...((normalizedFindingDates.match(/\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b/g) || []).map((d) => {
            const m = d.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
            return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : d;
        })),
    ];
    return [...new Set(dateCandidates)];
}

function isDatePresentInText(text, isoDate) {
    const norm = normalizeCroatianDates(text);
    if (norm.includes(isoDate)) return true;
    const [y, m, d] = String(isoDate || '').split('-');
    if (!y || !m || !d) return false;
    const hrShort = `${Number(d)}.${Number(m)}.${y}`;
    const hrPadded = `${d}.${m}.${y}`;
    return norm.includes(hrShort) || norm.includes(hrPadded);
}

const COURT_ATTRIBUTION_RULES = [
    {
        findingRe: /\b(?:vts(?:-[a-z]+)?|visok[a-zčćžšđ]*\s+trgova[cč]k[a-zčćžšđ]*)\b/iu,
        candidateRe: /\b(?:vts|visok[a-zčćžšđ]*\s+trgova[cč]k)/iu,
    },
    {
        findingRe: /\bvrhovn[a-zčćžšđ]*\s+sud[a-zčćžšđ]*\b/iu,
        candidateRe: /\bvrhovn[a-zčćžšđ]*\s+sud/iu,
    },
    {
        findingRe: /\bustavn[a-zčćžšđ]*\s+sud[a-zčćžšđ]*\b/iu,
        candidateRe: /\bustavn[a-zčćžšđ]*\s+sud/iu,
    },
];

function hasCompatibleCourtAttribution(findingText, candidateText) {
    const finding = String(findingText || '');
    const candidate = String(candidateText || '');
    for (const rule of COURT_ATTRIBUTION_RULES) {
        if (rule.findingRe.test(finding) && !rule.candidateRe.test(candidate)) {
            return false;
        }
    }
    if (/\bpovrv\s*-\s*\d+\/\d+/iu.test(finding)
        && /\b(?:vts(?:-[a-z]+)?|visok[a-zčćžšđ]*\s+trgova[cč]k[a-zčćžšđ]*)\b/iu.test(finding)) {
        if (!/(?:vts|visok[a-zčćžšđ]*\s+trgova[cč]k)[^.\n]{0,40}povrv\s*-\s*\d+\/\d+/iu.test(candidate)) {
            return false;
        }
    }
    return true;
}

function verifyAgainstCitedChunks(finding, text, findingTokens, resolvedChunksById) {
    if (!resolvedChunksById || resolvedChunksById.size === 0) return null;
    const citations = Array.isArray(finding?.citations) ? finding.citations : [];
    const chunks = citations
        .map((c) => (typeof c?.chunkId === 'string' ? resolvedChunksById.get(c.chunkId.trim()) : null))
        .filter(Boolean);
    if (chunks.length === 0) return null;

    const findingOibs = [...new Set(text.match(/\b\d{11}\b/g) || [])];
    const findingRefs = extractIdentifierRefs(text);
    const findingNumbers = extractFindingNumbers(text);
    const findingDates = extractFindingDates(text);

    for (const chunk of chunks) {
        const excerpt = String(chunk.fullText || chunk.text || chunk.excerpt || '');
        const compactExcerpt = excerpt.replace(/\s+/g, '').toLowerCase();
        const chunkTokens = matchTokens(excerpt);
        let overlapCount = 0;
        for (const token of findingTokens) {
            if (chunkTokens.has(token)) overlapCount += 1;
        }
        if (overlapCount < 2) continue;

        if (!hasCompatibleCourtAttribution(text, excerpt)) continue;

        const allRefsMatch = findingRefs.every((ref) => compactExcerpt.includes(ref.toLowerCase()));
        if (!allRefsMatch) continue;

        const allOibsMatch = findingOibs.every((oib) => excerpt.includes(oib));
        if (!allOibsMatch) continue;

        const allDatesMatch = findingDates.every((isoDate) => isDatePresentInText(excerpt, isoDate));
        if (!allDatesMatch) continue;

        const allNumbersMatch = findingNumbers.every((num) => (
            normalizeNumString(num).some((variant) => excerpt.includes(variant))
        ));
        if (!allNumbersMatch) continue;

        const hasConcreteAnchor = findingOibs.length > 0
            || findingRefs.length > 0
            || findingDates.length > 0
            || findingNumbers.length > 0
            || overlapCount >= 4;
        if (hasConcreteAnchor) {
            return {
                verificationStatus: 'verified_deterministic',
                verificationNote: 'Potvrđeno determinističkom provjerom izravno iz citiranog izvornog odlomka.',
            };
        }
    }
    return null;
}

const DIGEST_SUPPORT_RATIO = 0.5;

function extractFindingNumbers(text) {
    const textWithoutDatesOrOibs = normalizeCroatianDates(String(text || ''))
        .replace(IDENTIFIER_REF_RE, ' ')
        .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
        .replace(/\b\d{1,2}\.\d{1,2}\.\d{4}\b/g, ' ')
        .replace(/\b\d{11}\b/g, ' ');
    const rawNumMatches = textWithoutDatesOrOibs.match(/\b\d{1,3}(?:[.\s]\d{3})+(?:,\d{1,2})?\b|\b\d+(?:,\d{1,2}|\.\d{1,2})\b|\b\d{4,}\b/g) || [];
    return [...new Set(rawNumMatches.map(parseFindingNumberToken).filter((n) => n !== null && n > 0))];
}

/**
 * #17 — deterministic pre-verify cross-check against distorted digest totals.
 * A finding that cites a TOP CREDITORS DIGEST rollup total is only trustworthy
 * when the grounded line-item facts in the fact ledger actually sum to (most of)
 * that total for the same canonical party / OIB. Digest-only sums that rest on a
 * fraction of the rollup, ungrounded rows, or mixed-OIB cession facts must NOT
 * auto-pass as verified; they are flagged here so verifyReport can downgrade them
 * to unverified / needs_review even when the LLM judge says "supported".
 */
function checkDigestClaimSupport(finding, evidencePackage) {
    const text = String(finding?.text || '');
    if (!text) return null;
    const digest = evidencePackage?.creditorDigest
        || evidencePackage?.meta?.creditorDigest
        || null;
    const topCreditors = Array.isArray(digest?.topCreditors) ? digest.topCreditors : [];
    if (topCreditors.length === 0) return null;
    const numbers = extractFindingNumbers(text);
    if (numbers.length === 0) return null;
    const normText = text.toLowerCase();
    const ledger = Array.isArray(evidencePackage?.factLedger) ? evidencePackage.factLedger : [];

    for (const creditor of topCreditors) {
        const total = Number(creditor?.totalEur);
        if (!Number.isFinite(total) || total <= 0) continue;
        const matchesTotal = numbers.some((n) => Math.abs(n - total) <= Math.max(0.01, total * 0.001));
        if (!matchesTotal) continue;
        const nameTokens = matchTokens(creditor?.creditor || '');
        let nameMatch = false;
        for (const token of nameTokens) {
            if (normText.includes(token)) { nameMatch = true; break; }
        }
        const oibMatch = creditor?.oib ? text.includes(String(creditor.oib)) : false;
        if (!nameMatch && !oibMatch) continue;

        const partyId = creditor.canonicalPartyId || null;
        const oib = creditor.oib ? String(creditor.oib) : null;
        const creditorNameTokens = matchTokens(creditor?.creditor || '');
        const oibSet = new Set();
        let supportedSum = 0;
        let supportingCount = 0;
        for (const row of ledger) {
            if (!row || row.kind !== 'amount' || row.grounded !== true) continue;
            if (row.amountRole === 'total' || row.amountRole === 'subtotal') continue;
            if (row.direction === 'rejected') continue;
            const eur = rowAmountEur(row);
            if (!Number.isFinite(eur) || eur <= 0) continue;
            const p = row.parties || {};
            let nameRowMatch = false;
            if (creditorNameTokens.size > 0 && p.recipientName) {
                for (const token of matchTokens(p.recipientName)) {
                    if (creditorNameTokens.has(token)) { nameRowMatch = true; break; }
                }
            }
            const matches = (partyId && (p.recipientCanonicalPartyId === partyId || row.canonicalPartyId === partyId))
                || (oib && (p.recipientOib === oib || p.payerOib === oib))
                || nameRowMatch;
            if (!matches) continue;
            supportedSum += eur;
            supportingCount += 1;
            if (p.recipientOib) oibSet.add(p.recipientOib);
        }
        const mixedOib = oibSet.size > 1;
        const formattedTotal = total.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        const formattedSupported = supportedSum.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        if (supportedSum + 0.01 < total * DIGEST_SUPPORT_RATIO || (mixedOib && supportedSum + 0.01 < total)) {
            return {
                supported: false,
                creditor: creditor.creditor || null,
                claimedEur: Number(total.toFixed(2)),
                supportedEur: Number(supportedSum.toFixed(2)),
                supportingCount,
                mixedOib,
                note: `Nalaz navodi digest ukupno ${formattedTotal} EUR za ${creditor.creditor || creditor.canonicalPartyId || 'vjerovnika'}, ali potvrđeni (grounded) zapisi pokrivaju samo ${formattedSupported} EUR u ${supportingCount} stavki${mixedOib ? ' uz mješovite OIB-ove cesionara' : ''}; digest bez potpunog aritmetičkog potkrjepljenja ne može se automatski potvrditi (needs_review).`,
            };
        }
    }
    return null;
}

function tryDeterministicVerify(finding, evidencePackage, resolvedChunksById = null) {
    const text = String(finding?.text || '');
    if (!text) return null;
    const normFinding = text.toLowerCase();
    const findingTokens = matchTokens(text);
    const citedDocIds = new Set(
        (Array.isArray(finding?.citations) ? finding.citations : [])
            .map((c) => c?.docId || c?.source || c?.sourceId)
            .filter(Boolean)
            .map((v) => String(v).trim().toLowerCase()),
    );
    const ledger = Array.isArray(evidencePackage?.factLedger) ? evidencePackage.factLedger : [];
    const flows = Array.isArray(evidencePackage?.flows?.entries) ? evidencePackage.flows.entries : [];
    const candidates = [...ledger, ...flows].filter((row) => row && row.grounded === true);
    const findingRefs = extractIdentifierRefs(text);
    const findingDates = extractFindingDates(text);
    const findingNums = extractFindingNumbers(text);
    const normalizedFindingDates = normalizeCroatianDates(text);

    for (const row of candidates) {
        const rowText = [row.quote, row.description].filter(Boolean).join(' ');
        const rowCompact = rowText.replace(/\s+/g, '').toLowerCase();
        const rowRefs = new Set(
            [row.filingReference, ...(Array.isArray(row.references) ? row.references : [])]
                .filter(Boolean)
                .map((r) => String(r).replace(/\s+/g, '').toLowerCase()),
        );
        const allRefsMatched = findingRefs.every((ref) => {
            const lowerRef = ref.toLowerCase();
            return rowRefs.has(lowerRef) || rowCompact.includes(lowerRef);
        });
        if (!allRefsMatched) continue;
        if (!hasCompatibleCourtAttribution(text, rowText)) continue;

        const val = Number.isFinite(row.valueEur) ? row.valueEur : row.value;
        const sourceVal = Number.isFinite(row.sourceAmount) ? row.sourceAmount : null;
        const valMatches = (Number.isFinite(val) && val > 0 && normalizeNumString(val).some((s) => text.includes(s)))
            || (Number.isFinite(sourceVal) && sourceVal > 0 && normalizeNumString(sourceVal).some((s) => text.includes(s)));
        const allNumsMatched = findingNums.length === 0 || findingNums.every((n) => (
            (Number.isFinite(val) && Math.abs(val - n) < 0.01)
            || (Number.isFinite(sourceVal) && Math.abs(sourceVal - n) < 0.01)
            || normalizeNumString(n).some((s) => rowText.includes(s))
        ));
        const allDatesMatched = findingDates.length === 0 || findingDates.every((isoDate) => (
            (typeof row.date === 'string' && normalizeCroatianDates(row.date).includes(isoDate))
            || isDatePresentInText(rowText, isoDate)
        ));

        const rowDocId = row.docId || row.doc?.docId || row.sourceId || null;
        const docCited = rowDocId && citedDocIds.has(String(rowDocId).trim().toLowerCase());
        const oib = row.parties?.recipientOib || row.parties?.payerOib || row.transfereeOib || row.transferorOib || row.parties?.oib || null;
        const party = row.parties?.recipientName || row.parties?.payerName || row.transferee || row.transferor || row.parties?.name || null;
        const oibMatches = oib ? text.includes(oib) : false;
        const partyTokens = party ? [...matchTokens(party)] : [];
        const partyMatches = partyTokens.length > 0 && partyTokens.some((t) => normFinding.includes(t));

        if (valMatches && allNumsMatched && allDatesMatched && (oibMatches || partyMatches || docCited || (!oib && !party))) {
            return {
                verificationStatus: 'verified_deterministic',
                verificationNote: 'Potvrđeno determinističkom provjerom izravno iz potvrđenog zapisa.',
            };
        }

        // Grounded date/party/procedural single-fact match (only when no unverified numeric figures are asserted)
        const dateMatches = typeof row.date === 'string'
            && row.date.length >= 8
            && normalizedFindingDates.includes(normalizeCroatianDates(row.date));
        const refMatches = typeof row.filingReference === 'string' && row.filingReference.length >= 4 && normFinding.includes(row.filingReference.toLowerCase());
        const descTokens = [...matchTokens(row.description || '')];
        const descOverlap = descTokens.filter((t) => findingTokens.has(t)).length;
        if (findingNums.length === 0 && (dateMatches || refMatches) && allDatesMatched && (partyMatches || oibMatches || docCited) && descOverlap >= 2) {
            return {
                verificationStatus: 'verified_deterministic',
                verificationNote: 'Potvrđeno determinističkom provjerom izravno iz potvrđenog zapisa.',
            };
        }
    }
    return verifyAgainstCitedChunks(finding, text, findingTokens, resolvedChunksById);
}

function buildPipeTableLines(evidencePackage) {
    const safeCell = (value) => String(value ?? '-').replace(/\|/g, '/').replace(/\s+/g, ' ').trim();
    const creditorDigest = evidencePackage?.creditorDigest || evidencePackage?.meta?.creditorDigest;
    const proceduralOutcomes = evidencePackage?.proceduralOutcomes || evidencePackage?.meta?.proceduralOutcomes;
    const conflicts = evidencePackage?.reconciliation?.conflicts || evidencePackage?.meta?.reconciliation?.conflicts || [];
    const lines = [];
    if (creditorDigest?.topCreditors?.length) {
        lines.push('TOP CREDITORS DIGEST:', '| Vjerovnik | Isplatni red | Ukupno EUR | Stavki |', '|---|---|---|---|');
        for (const creditor of creditorDigest.topCreditors.slice(0, 15)) {
            lines.push(`| ${safeCell(creditor.creditor)} | ${safeCell(creditor.isplatniRed)} | ${safeCell(creditor.totalEur)} | ${safeCell(creditor.claimCount)} |`);
        }
    }
    if (proceduralOutcomes?.milestoneEvents?.length) {
        lines.push('PROCEDURAL OUTCOMES:', '| Datum | Tip | Instanca | Ishod | Opis |', '|---|---|---|---|---|');
        for (const event of proceduralOutcomes.milestoneEvents.slice(0, 15)) {
            lines.push(`| ${safeCell(event.date)} | ${safeCell(event.eventType)} | ${safeCell(event.instance)} | ${safeCell(event.outcome)} | ${safeCell(String(event.description || '').slice(0, 120))} |`);
        }
    }
    if (Array.isArray(conflicts) && conflicts.length) {
        lines.push('RECONCILIATION CONFLICTS:', '| Vrsta | Nalaz | Razlog |', '|---|---|---|');
        for (const conflict of conflicts.slice(0, 15)) {
            lines.push(`| ${safeCell(conflict.kind || 'arithmetic')} | ${safeCell(conflict.finding)} | ${safeCell(conflict.reason)} |`);
        }
    }
    return lines;
}

function buildEvidencePool(evidencePackage) {
    const timelineLines = (evidencePackage.timeline || [])
        .map((event) => `[Date: ${event.date}] ${event.description}`);
    const verifiableClaims = (evidencePackage.claims || [])
        .filter((claim) => isVerifiableFinding({ evidence: claim.evidence }));
    const claimsByText = new Map();
    const citationLinesByText = new Map();
    for (const claim of verifiableClaims) {
        const claimText = String(claim.text || '').trim();
        if (!claimText) continue;
        if (!claimsByText.has(claimText)) {
            claimsByText.set(claimText, {
                line: `[Source Claim] ${claimText}`,
                text: claimText,
                tokens: matchTokens(claimText),
                citations: [],
            });
            citationLinesByText.set(claimText, new Set());
        }
        const pooledClaim = claimsByText.get(claimText);
        const citationLines = citationLinesByText.get(claimText);
        for (const snippet of claim.evidence || []) {
            const snippetText = String(snippet?.text || '').trim();
            if (!snippetText || snippetText === claimText) continue;
            const line = `[Citation ${snippet.sourceId || ''}] ${snippetText}`;
            if (citationLines.has(line)) continue;
            citationLines.add(line);
            pooledClaim.citations.push({ line, text: snippetText });
        }
    }
    const claims = [...claimsByText.values()];

    const documentFrequency = new Map();
    for (const claim of claims) {
        for (const token of claim.tokens) {
            documentFrequency.set(token, (documentFrequency.get(token) || 0) + 1);
        }
    }

    return { timelineLines, pipeTableLines: buildPipeTableLines(evidencePackage), claims, documentFrequency };
}

function selectEvidenceForBatch(pool, findings, budget = VERIFIER_EVIDENCE_CHAR_BUDGET, resolvedChunksById = null) {
    const lines = [];
    let truncated = false;
    let used = 0;

    const push = (line) => {
        if (used + line.length + 1 > budget) {
            truncated = true;
            return false;
        }
        lines.push(line);
        used += line.length + 1;
        return true;
    };

    // Pack cited snippets first, then timeline lines, then relevance-ranked claims.
    const seen = new Set();
    const seenCitations = new Set();
    const pushCitation = (citation) => {
        if (seenCitations.has(citation.line)) return;
        if (push(citation.line)) {
            seenCitations.add(citation.line);
            seen.add(citation.text);
        }
    };
    const batchTerms = [];
    for (const finding of findings) {
        for (const ref of extractIdentifierRefs(finding?.text)) batchTerms.push(ref);
        const nums = String(finding?.text || '').match(/\b\d{1,3}(?:[.\s]\d{3})+(?:,\d{1,2})?\b/g) || [];
        for (const n of nums) batchTerms.push(n);
        for (const token of matchTokens(finding?.text)) {
            if (token.length >= 5) batchTerms.push(token);
        }
    }
    for (const finding of findings) {
        for (const citation of finding?.citations || []) {
            if (!citation || typeof citation !== 'object') continue;
            const chunkId = typeof citation.chunkId === 'string' && citation.chunkId.trim()
                ? citation.chunkId.trim()
                : null;
            const resolvedChunk = chunkId && resolvedChunksById ? resolvedChunksById.get(chunkId) : null;
            if (resolvedChunk) {
                const fileName = resolvedChunk.fileName || citation.fileName || null;
                const label = fileName ? `${chunkId} | ${fileName}` : chunkId;
                const baseText = resolvedChunk.fullText || resolvedChunk.text || resolvedChunk.excerpt || '';
                let excerpt = buildWindowedExcerpt(baseText, batchTerms, VERIFIER_SELECT_CHUNK_CAP);
                const citationText = String(citation.text || '').trim();
                if (citationText && !excerpt.includes(citationText)) {
                    excerpt = `${excerpt}\n[Citirani isječak] ${citationText}`;
                }
                pushCitation({
                    line: `[Citation ${label}] ${excerpt}`,
                    text: excerpt,
                });
                continue;
            }
            const text = String(citation.text || '').trim();
            if (!text) continue;
            pushCitation({
                line: `[Citation ${citation.source || citation.sourceId || citation.docId || ''}] ${text}`,
                text,
            });
        }
        const findingRefs = extractIdentifierRefs(finding?.text);
        if (findingRefs.length > 0 && resolvedChunksById) {
            const docIds = new Set(
                (finding.citations || [])
                    .map((c) => (c?.chunkId && resolvedChunksById.get(c.chunkId.trim())?.docId) || c?.docId)
                    .filter(Boolean),
            );
            for (const [sibId, sibChunk] of resolvedChunksById.entries()) {
                if (!sibChunk?.docId || !docIds.has(sibChunk.docId)) continue;
                const sibText = sibChunk.fullText || sibChunk.text || sibChunk.excerpt || '';
                const sibCompact = sibText.replace(/\s+/g, '');
                if (findingRefs.some((ref) => sibCompact.includes(ref))) {
                    const label = sibChunk.fileName ? `${sibId} | ${sibChunk.fileName}` : sibId;
                    const excerpt = buildWindowedExcerpt(sibText, findingRefs, VERIFIER_SELECT_CHUNK_CAP);
                    pushCitation({
                        line: `[Citation ${label}] ${excerpt}`,
                        text: excerpt,
                    });
                }
            }
        }
    }

    for (const line of pool.pipeTableLines) {
        if (!push(line)) break;
    }
    for (const line of pool.timelineLines) {
        if (!push(line)) break;
    }

    const findingTokens = new Set();
    for (const finding of findings) {
        for (const token of matchTokens(finding?.text)) findingTokens.add(token);
    }

    const ranked = pool.claims
        .map((claim, index) => {
            let score = 0;
            for (const token of claim.tokens) {
                if (!findingTokens.has(token)) continue;
                const documentFrequency = pool.documentFrequency.get(token) || 1;
                score += 1 / Math.log(1 + documentFrequency);
            }
            return { claim, index, score };
        })
        .sort((a, b) => (b.score - a.score) || (a.index - b.index));

    for (const { claim } of ranked) {
        if (!seen.has(claim.text) && push(claim.line)) seen.add(claim.text);
        for (const citation of claim.citations) pushCitation(citation);
    }
    return { lines, truncated };
}

function responsePreview(content, maxChars = 160) {
    const text = modelContentToText(content).replace(/\s+/g, ' ').trim();
    if (!text) return '(empty)';
    if (text.length <= maxChars * 2) return text;
    return `${text.slice(0, maxChars)} … ${text.slice(-maxChars)}`;
}

function parseVerifierResponse(content) {
    const obj = extractJsonBlock(content);
    if (obj && !Array.isArray(obj) && Array.isArray(obj.verdicts)) {
        return { items: obj.verdicts, truncated: false };
    }
    return extractJsonArray(content);
}

function parseNarrativeAmountToken(raw) {
    const cleaned = String(raw || '').replace(/[\s\u00A0]+/g, '').trim();
    if (!cleaned) return null;
    const lastDot = cleaned.lastIndexOf('.');
    const lastComma = cleaned.lastIndexOf(',');
    let normalized = cleaned;
    if (lastDot !== -1 && lastComma !== -1) {
        normalized = lastComma > lastDot
            ? cleaned.replace(/\./g, '').replace(',', '.')
            : cleaned.replace(/,/g, '');
    } else if (lastComma !== -1) {
        normalized = /^-?\d{1,3}(?:,\d{3}){2,}$/.test(cleaned)
            ? cleaned.replace(/,/g, '')
            : cleaned.replace(/,/g, '.');
    } else if (lastDot !== -1 && /^-?\d{1,3}(?:\.\d{3})+$/.test(cleaned)) {
        normalized = cleaned.replace(/\./g, '');
    }
    const num = Number(normalized);
    return Number.isFinite(num) && num > 0 ? num : null;
}

function rowAmountEur(row) {
    if (!row || typeof row !== 'object') return null;
    if (Number.isFinite(row.valueEur) && row.valueEur > 0) return row.valueEur;
    if (Number.isFinite(row.value) && row.value > 0) {
        const cur = String(row.currency || '').trim().toUpperCase();
        if (cur === 'HRK' || cur === 'KN' || cur === 'KUNE' || cur === 'KUNA') {
            return row.value / HRK_TO_EUR_RATE;
        }
        return row.value;
    }
    return null;
}

function computeReferenceClaimBoundEur(report, evidencePackage) {
    const digest = evidencePackage?.creditorDigest
        || evidencePackage?.meta?.creditorDigest
        || report?.meta?.creditorDigest
        || null;

    let byRankSum = 0;
    for (const rank of Array.isArray(digest?.byIsplatniRed) ? digest.byIsplatniRed : []) {
        if (Number.isFinite(rank?.totalEur) && rank.totalEur > 0) {
            byRankSum += rank.totalEur;
        }
    }

    let topCreditorsSum = 0;
    for (const creditor of Array.isArray(digest?.topCreditors) ? digest.topCreditors : []) {
        if (Number.isFinite(creditor?.totalEur) && creditor.totalEur > 0) {
            topCreditorsSum += creditor.totalEur;
        }
    }
    const digestSum = Math.max(byRankSum, topCreditorsSum);

    let ledgerNonTotalSum = 0;
    let ledgerMaxTotal = 0;
    const factLedger = Array.isArray(evidencePackage?.factLedger) ? evidencePackage.factLedger : [];
    for (const row of factLedger) {
        if (!row || (row.kind && row.kind !== 'amount')) continue;
        const eurVal = rowAmountEur(row);
        if (!Number.isFinite(eurVal) || eurVal <= 0) continue;
        if (row.amountRole === 'total' || row.amountRole === 'subtotal') {
            ledgerMaxTotal = Math.max(ledgerMaxTotal, eurVal);
        } else {
            ledgerNonTotalSum += eurVal;
        }
    }
    const ledgerSum = Math.max(ledgerNonTotalSum, ledgerMaxTotal);

    return Math.max(digestSum, ledgerSum);
}

function checkNarrativeNumericSanity(report, evidencePackage) {
    const narrative = typeof report?.narrative === 'string' ? report.narrative : '';
    if (!narrative.trim()) {
        return { warnings: [], referenceMaxEur: null, narrativeMaxEur: null };
    }

    const referenceMaxEur = computeReferenceClaimBoundEur(report, evidencePackage);
    if (!Number.isFinite(referenceMaxEur) || referenceMaxEur <= 0) {
        return { warnings: [], referenceMaxEur: null, narrativeMaxEur: null };
    }

    const thresholdEur = referenceMaxEur * NARRATIVE_OUTLIER_RATIO;
    const warnings = [];
    const seen = new Set();
    let narrativeMaxEur = 0;

    for (const match of narrative.matchAll(NARRATIVE_AMOUNT_RE)) {
        const rawMatch = match[0].trim();
        const base = parseNarrativeAmountToken(match[1]);
        if (!base) continue;

        const scaleToken = String(match[2] || '').toLowerCase();
        let multiplier = 1;
        if (scaleToken.startsWith('milijard') || scaleToken.startsWith('mlrd')) {
            multiplier = 1_000_000_000;
        } else if (scaleToken.startsWith('milijun') || scaleToken.startsWith('mil')) {
            multiplier = 1_000_000;
        } else if (scaleToken.startsWith('tisu') || scaleToken.startsWith('tis')) {
            multiplier = 1_000;
        }

        const unitToken = String(match[3] || '').toUpperCase();
        const isHrk = unitToken === 'HRK' || unitToken === 'KN' || unitToken.startsWith('KUN');
        const amountEur = (base * multiplier) / (isHrk ? HRK_TO_EUR_RATE : 1);
        if (!Number.isFinite(amountEur) || amountEur <= 0) continue;
        if (amountEur > narrativeMaxEur) narrativeMaxEur = amountEur;

        if (amountEur > thresholdEur) {
            const key = `${rawMatch}|${Math.round(amountEur)}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const ratio = Number((amountEur / referenceMaxEur).toFixed(2));
            const formattedNarrativeEur = Math.round(amountEur).toLocaleString('de-DE');
            const formattedRefEur = Math.round(referenceMaxEur).toLocaleString('de-DE');
            warnings.push({
                kind: 'narrative_amount_outlier',
                rawMatch,
                narrativeEur: Number(amountEur.toFixed(2)),
                referenceMaxEur: Number(referenceMaxEur.toFixed(2)),
                ratio,
                message: `Upozorenje provjere iznosa: narativ navodi "${rawMatch}" (~${formattedNarrativeEur} EUR), što je ${ratio}x iznad referentnog maksimuma tražbina iz evidencije (~${formattedRefEur} EUR); potrebno je provjeriti ukupne iznose.`,
            });
        }
    }

    return {
        warnings,
        referenceMaxEur: Number(referenceMaxEur.toFixed(2)),
        narrativeMaxEur: narrativeMaxEur > 0 ? Number(narrativeMaxEur.toFixed(2)) : null,
    };
}

async function verifyReport(report, evidencePackage, options = {}) {
    const verifyStartedAt = Date.now();
    const allFindings = normalizeFindingsForVerification(report);
    const resolvedChunksById = new Map();
    if (options.sqliteStore?.getRunChunk && options.runId) {
        const seenChunkIds = new Set();
        for (const finding of allFindings) {
            for (const citation of Array.isArray(finding?.citations) ? finding.citations : []) {
                const chunkId = typeof citation?.chunkId === 'string' && citation.chunkId.trim()
                    ? citation.chunkId.trim()
                    : null;
                if (!chunkId || seenChunkIds.has(chunkId)) continue;
                seenChunkIds.add(chunkId);
                try {
                    const chunk = options.sqliteStore.getRunChunk({ runId: options.runId, chunkId });
                    if (chunk && typeof chunk.text === 'string' && chunk.text.trim()) {
                        resolvedChunksById.set(chunkId, {
                            ...chunk,
                            fullText: chunk.text.trim(),
                            excerpt: chunk.text.trim().slice(0, VERIFIER_CHUNK_EXCERPT_CHARS),
                        });
                    }
                } catch {
                    // Non-fatal chunk lookup
                }
            }
        }
    }

    // Look up sibling chunks of the same docId when a finding cites identifier refs missing from the primary chunk
    if (options.sqliteStore && options.runId) {
        const fetchedDocIds = new Set();
        for (const finding of allFindings) {
            const refs = extractIdentifierRefs(finding?.text);
            if (refs.length === 0) continue;
            for (const citation of Array.isArray(finding?.citations) ? finding.citations : []) {
                const chunkId = typeof citation?.chunkId === 'string' ? citation.chunkId.trim() : null;
                const primary = chunkId ? resolvedChunksById.get(chunkId) : null;
                const docId = primary?.docId || citation?.docId || null;
                if (!docId || fetchedDocIds.has(docId)) continue;
                const primaryCompact = String(primary?.fullText || primary?.text || '').replace(/\s+/g, '');
                if (primary && refs.every((ref) => primaryCompact.includes(ref))) continue;
                fetchedDocIds.add(docId);
                try {
                    const sibResult = typeof options.sqliteStore.getRunChunksByDoc === 'function'
                        ? { chunks: options.sqliteStore.getRunChunksByDoc({ runId: options.runId, docId }) }
                        : (typeof options.sqliteStore.searchRunChunks === 'function'
                            ? options.sqliteStore.searchRunChunks({ runId: options.runId, query: '', docId, limit: 20, includeText: true })
                            : null);
                    for (const sib of sibResult?.chunks || []) {
                        if (!sib?.chunkId || resolvedChunksById.has(sib.chunkId)) continue;
                        if (typeof sib.text !== 'string' || !sib.text.trim()) continue;
                        resolvedChunksById.set(sib.chunkId, {
                            ...sib,
                            fullText: sib.text.trim(),
                            excerpt: sib.text.trim().slice(0, VERIFIER_CHUNK_EXCERPT_CHARS),
                        });
                    }
                } catch {
                    // Non-fatal sibling chunk lookup
                }
            }
        }
    }

    const verifiableEntries = [];
    const deterministicByOriginalIndex = new Map();
    // #17 — digest-only totals flagged here can never auto-pass as verified.
    const digestFlagsByOriginalIndex = new Map();

    allFindings.forEach((finding, index) => {
        if (!isVerifiableFinding(finding)) return;
        const digestFlag = checkDigestClaimSupport(finding, evidencePackage);
        if (digestFlag) digestFlagsByOriginalIndex.set(index, digestFlag);
        const det = digestFlag ? null : tryDeterministicVerify(finding, evidencePackage, resolvedChunksById);
        if (det) {
            deterministicByOriginalIndex.set(index, {
                ...finding,
                confidence: finding.confidence || 'high',
                verificationStatus: det.verificationStatus,
                verificationNote: det.verificationNote,
            });
        } else {
            verifiableEntries.push({ finding, index });
        }
    });

    const sanity = checkNarrativeNumericSanity(report, evidencePackage);

    if (!report || (verifiableEntries.length === 0 && deterministicByOriginalIndex.size === 0)) {
        if (!report || sanity.warnings.length === 0) {
            return report;
        }
        const openQuestionsWithWarnings = [...(report.openQuestions || [])];
        for (const warning of sanity.warnings) {
            if (!openQuestionsWithWarnings.includes(warning.message)) {
                openQuestionsWithWarnings.push(warning.message);
            }
        }
        return {
            ...report,
            openQuestions: openQuestionsWithWarnings,
            meta: {
                ...(report.meta || {}),
                verification: {
                    ...(report.meta?.verification || {}),
                    status: 'complete',
                    attemptedCount: 0,
                    verifiedCount: 0,
                    deterministicVerifiedCount: 0,
                    failedCount: 0,
                    narrativeWarnings: sanity.warnings,
                    durationMs: Date.now() - verifyStartedAt,
                },
            },
        };
    }

    const openQuestions = [...(report.openQuestions || [])];
    const conflicts = [...(report.conflicts || [])];
    const evidencePool = buildEvidencePool(evidencePackage);
    const verificationByPosition = new Map();
    const failedPositions = new Set();

    const systemPrompt = [
        'You are a strict legal verification engine.',
        'Verify each finding against the supplied evidence. For each, return exactly one result.',
        'Use status "supported", "contradicted", or "unsupported".',
        `Give a concise Croatian reason of at most ${VERIFIER_REASON_MAX_CHARS} characters.`,
        'Do not add legal conclusions beyond what the evidence states.',
        'Return strictly a JSON object: {"verdicts": [{"index": 1, "status": "supported|contradicted|unsupported", "reason": "short explanation", "confidence": "high|medium|low"}]}',
    ].join('\n');

    const promptHash = crypto.createHash('sha256').update(`verify_v1:${systemPrompt}`).digest('hex').slice(0, 16);
    if (options.sqliteStore?.upsertPromptRegistry && verifiableEntries.length > 0) {
        try {
            options.sqliteStore.upsertPromptRegistry({
                promptHash,
                promptName: 'verify_v1',
                schemaVersion: 1,
                systemPrompt,
            });
        } catch {
            // Non-fatal telemetry
        }
    }

    for (let start = 0; start < verifiableEntries.length; start += VERIFIER_FINDINGS_PER_CALL) {
        if (options.creditLatch?.isTripped?.()) {
            for (let k = start; k < verifiableEntries.length; k += 1) failedPositions.add(k);
            break;
        }
        const batch = verifiableEntries.slice(start, start + VERIFIER_FINDINGS_PER_CALL);
        const batchNumber = Math.floor(start / VERIFIER_FINDINGS_PER_CALL) + 1;
        const claimsList = batch.map(({ finding }, index) => `${index + 1}. ${finding.text}`).join('\n');
        const { lines: evidenceLineList, truncated } = selectEvidenceForBatch(
            evidencePool,
            batch.map(({ finding }) => finding),
            VERIFIER_EVIDENCE_CHAR_BUDGET,
            resolvedChunksById,
        );
        if (truncated) {
            evidenceLineList.push('[Dokazni materijal je skraćen zbog ograničenja veličine — provjeri samo protiv navedenih dokaza.]');
        }
        const evidenceText = evidenceLineList.join('\n');
        const userContent = `EVIDENCE:\n${evidenceText}\n\nFINDINGS TO VERIFY:\n${claimsList}`;
        const prompt = `${systemPrompt}\n\n${userContent}`;

        try {
            let response;
            const useLegacyClient = gemini?.invoke?._isMockFunction
                || options.taskRouter === null
                || !process.env.OPENROUTER_API_KEY;
            if (!useLegacyClient && (options.taskRouter || options.sqliteStore || options.creditLatch)) {
                const router = options.taskRouter || createTaskRouter({
                    creditLatch: options.creditLatch || createCreditExhaustedLatch({
                        runId: options.runId || null,
                        sqliteStore: options.sqliteStore || null,
                    }),
                    sqliteStore: options.sqliteStore || null,
                    runId: options.runId || null,
                });
                response = await router.invokeTask('VerifyReport', [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: userContent },
                ], {
                    promptHash,
                    responseFormat: { type: 'json_object' },
                    tracker: options.tracker,
                    onUsage: options.onUsage,
                    signal: options.signal,
                });
            } else {
                response = await withGeminiRetry(() => withGeminiTimeout(
                    (reqSignal) => trackUsageInvoke(gemini, prompt, {
                        signal: options.signal || reqSignal,
                        tracker: options.tracker,
                        onUsage: options.onUsage,
                    })
                ), { signal: options.signal });
            }
            const parsed = parseVerifierResponse(response.content);
            if (parsed?.truncated) {
                logger.agent.warn(`Verification batch ${batchNumber} returned a truncated JSON array; using its ${parsed.items.length}/${batch.length} complete results.`);
            }
            if (!parsed || parsed.items.length === 0) {
                logger.agent.warn(outputCapWarning('verify'));
                logger.agent.warn(`Verification batch ${batchNumber} response preview: ${responsePreview(response.content)}`);
                throw new Error('Verifier returned invalid JSON.');
            }
            for (let index = 0; index < batch.length; index += 1) {
                const result = parsed.items.find((item) => item?.index === index + 1);
                if (!result || !['supported', 'contradicted', 'unsupported'].includes(result.status)) {
                    failedPositions.add(start + index);
                    continue;
                }
                verificationByPosition.set(start + index, {
                    ...result,
                    reason: String(result.reason || '').slice(0, VERIFIER_REASON_MAX_CHARS),
                });
            }
        } catch (error) {
            logger.agent.error(`Verification batch ${batchNumber} failed: ${error.message}`);
            for (let index = 0; index < batch.length; index += 1) failedPositions.add(start + index);
        }
    }

    const verifiedByPosition = new Map();
    const contradictedWarnings = [];
    verifiableEntries.forEach(({ finding }, index) => {
        if (failedPositions.has(index)) {
            verifiedByPosition.set(index, {
                ...finding,
                verificationStatus: 'unverified',
                verificationNote: 'Provjera nije dovršena zbog pogreške ili ograničenja modela.',
            });
            return;
        }
        const result = verificationByPosition.get(index);
        if (!result) {
            failedPositions.add(index);
            verifiedByPosition.set(index, {
                ...finding,
                verificationStatus: 'unverified',
                verificationNote: 'Provjera nije vratila rezultat.',
            });
            return;
        }
        if (result.status === 'supported') {
            const originalIndex = verifiableEntries[index]?.index;
            const digestFlag = originalIndex !== undefined ? digestFlagsByOriginalIndex.get(originalIndex) : null;
            if (digestFlag) {
                // #17 — LLM "supported" on a distorted digest total is downgraded:
                // the rollup lacks full arithmetic support in grounded run_facts.
                verifiedByPosition.set(index, {
                    ...finding,
                    confidence: 'low',
                    verificationStatus: 'unverified',
                    verificationNote: digestFlag.note,
                });
                return;
            }
            verifiedByPosition.set(index, {
                ...finding,
                confidence: result.confidence || 'high',
                verificationStatus: 'verified_llm',
                verificationNote: result.reason || 'Potvrđeno u dokaznom materijalu.',
            });
        } else if (result.status === 'contradicted') {
            conflicts.push({
                finding: finding.text,
                reason: result.reason,
                source: 'verification',
                kind: 'verification',
            });
            contradictedWarnings.push({
                type: 'contradicted_finding',
                severity: 'high',
                message: `Proturječnost u nalazu: ${String(finding.text || '').slice(0, 140)}${result.reason ? ` (${result.reason})` : ''}`,
            });
            verifiedByPosition.set(index, {
                ...finding,
                confidence: 'low',
                verificationStatus: 'unverified',
                verificationNote: result.reason ? `Proturječi dokazima: ${result.reason}` : 'Nalaz proturječi dostupnim dokazima.',
            });
        } else {
            openQuestions.push(`Nepotvrđen nalaz: ${finding.text}`);
            verifiedByPosition.set(index, {
                ...finding,
                confidence: 'low',
                verificationStatus: 'unverified',
                verificationNote: result.reason || 'Nalaz nije potvrđen u dostupnim dokazima.',
            });
        }
    });

    const stitchedFindings = [];
    const positionOfOriginal = new Map(verifiableEntries.map((entry, position) => [entry.index, position]));
    allFindings.forEach((finding, originalIndex) => {
        if (deterministicByOriginalIndex.has(originalIndex)) {
            stitchedFindings.push(deterministicByOriginalIndex.get(originalIndex));
            return;
        }
        const position = positionOfOriginal.get(originalIndex);
        if (position !== undefined) {
            if (verifiedByPosition.has(position)) stitchedFindings.push(verifiedByPosition.get(position));
        } else {
            stitchedFindings.push({
                ...finding,
                verificationStatus: 'not_checked',
                verificationNote: 'Strukturni podatak — nije predmet provjere.',
            });
        }
    });

    const guardedFindings = applyCoverageConfidenceGuard(stitchedFindings, evidencePackage);
    const coverage = evidencePackage?.meta?.coverage;
    if (isPoorDocumentCoverage(coverage) || hasPartialDocumentCoverage(coverage)) {
        const question = coverageOpenQuestion(coverage);
        if (!openQuestions.includes(question)) openQuestions.push(question);
    }
    const failedCount = failedPositions.size;
    if (failedCount > 0) {
        openQuestions.push('Dio nalaza nije mogao biti provjeren; rezultat provjere nije dostupan.');
    }

    const totalAttempted = verifiableEntries.length + deterministicByOriginalIndex.size;
    const narrativeWarnings = [...sanity.warnings, ...contradictedWarnings];
    for (const warning of narrativeWarnings) {
        if (!openQuestions.includes(warning.message)) {
            openQuestions.push(warning.message);
        }
    }
    return {
        ...report,
        findings: guardedFindings,
        verifiedFindings: guardedFindings,
        openQuestions,
        conflicts,
        meta: {
            ...(report.meta || {}),
            verification: {
                status: failedCount > 0 ? 'partial' : 'complete',
                attemptedCount: totalAttempted,
                verifiedCount: totalAttempted - failedCount,
                deterministicVerifiedCount: deterministicByOriginalIndex.size,
                failedCount,
                narrativeWarnings,
                durationMs: Date.now() - verifyStartedAt,
            },
        },
    };
}

module.exports = {
    verifyReport,
    isVerifiableFinding,
    tryDeterministicVerify,
    checkDigestClaimSupport,
    buildEvidencePool,
    selectEvidenceForBatch,
    checkNarrativeNumericSanity,
};
