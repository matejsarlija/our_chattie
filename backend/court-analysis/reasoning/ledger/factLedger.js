// court-analysis/reasoning/factLedger.js
//
// Evidence/fact ledger (spec §4.3 / §4.6): normalized row-level facts across
// 4 canonical kinds ('amount' | 'property' | 'party' | 'procedural_outcome')
// with deterministic content-hashed row IDs, full source provenance, and
// canonical party resolution.

const crypto = require('crypto');
const { normalizeText } = require('../retrieval/indexer');
const { parseAmount, normalizeCurrency, normalizeDirection } = require('./flow');
const { convertToEur } = require('./currencyConversion');
const { buildCanonicalParties, ACCOUNTING_TOTAL_LABEL_RE, extractValidOib } = require('./partyRegistry');
const { normalizePaymentRank } = require('./paymentRank');
const { checkAmountAgainstQuote } = require('./grounding');
const { classifyLedgerAccount } = require('./chartOfAccounts');

const EXPLICIT_EUR_MARKER_RE = /(?:\beur(?:a|o|i|ima)?\b|€)/iu;
const VALUTNA_KLAUZULA_RE = /\bvalutn\w*\s+klauzul\w*/iu;
const EXPLICIT_HRK_MARKER_RE = /\b(?:kn|kuna|kune|hrk)\b/iu;
const NON_RANK_ADDRESS_OR_ENTITY_RE = /(?:\b(?:zagreb|split|rijeka|osijek|zadar|pula|vara[zž]din|karlovac|slavonski\s+brod|velika\s+gorica|sisak|[sš]ibenik|dubrovnik|bjelovar|koprivnica|vukovar|ulica|ul\.|trg|cesta|put|aleja|avenija|prilaz|obala|poljana|bb)\b|d\.?\s*o\.?\s*o\.?|d\.?\s*d\.?|j\.?\s*d\.?\s*o\.?\s*o\.?|\d+\s*,)/iu;
const NON_RANK_LABEL_RE = /^(?:(?:zatezne\s+)?kamat[ae]|glavnica|tro[sš]kovi|ostalo|nepoznato|n\/a|-)$/iu;

function toIsoDate(value) {
    const cleaned = cleanString(value);
    if (!cleaned) return null;
    const iso = cleaned.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
    const hr = cleaned.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})\.?$/);
    if (hr) return `${hr[3]}-${hr[2].padStart(2, '0')}-${hr[1].padStart(2, '0')}`;
    return null;
}

function sanitizeIsplatniRed(value) {
    const cleaned = cleanString(value);
    if (!cleaned) return null;
    if (NON_RANK_LABEL_RE.test(cleaned)) return null;
    const rankInfo = normalizePaymentRank(cleaned);
    if (rankInfo.rank || rankInfo.collective) return cleaned;
    if (cleaned.length > 35 || NON_RANK_ADDRESS_OR_ENTITY_RE.test(cleaned)) {
        return null;
    }
    return cleaned;
}

function applyPre2023HrkSanitizer({
    rawValue,
    currency,
    explicitEur,
    parsedAmountHrk,
    quote,
    description,
    effectiveDate,
    docDate = null,
    docMajorityEur = false,
}) {
    const upperCurrency = currency ? currency.toUpperCase() : null;
    let nextCurrency = currency;
    let valueEur = explicitEur !== null ? explicitEur : convertToEur(rawValue, upperCurrency);
    let amountHrk = parsedAmountHrk;
    let sourceCurrency = upperCurrency || null;
    let sourceAmount = rawValue;

    const hasExplicitHrk = Boolean(quote && EXPLICIT_HRK_MARKER_RE.test(quote));
    const effectivePost2023 = Boolean((docDate && docDate >= '2023-01-01') || (!docDate && effectiveDate && effectiveDate >= '2023-01-01'));
    if (
        effectivePost2023
        && docMajorityEur
        && upperCurrency === 'HRK'
        && rawValue !== null
        && rawValue > 0
        && Boolean(quote)
        && !hasExplicitHrk
    ) {
        nextCurrency = 'EUR';
        valueEur = rawValue;
        sourceAmount = rawValue;
    } else if (
        effectiveDate
        && effectiveDate < '2023-01-01'
        && rawValue !== null
        && rawValue > 0
        && (upperCurrency === 'EUR' || upperCurrency === null)
    ) {
        const hasExplicitEur = Boolean(
            (quote && EXPLICIT_EUR_MARKER_RE.test(quote))
            || (!hasExplicitHrk && description && EXPLICIT_EUR_MARKER_RE.test(description))
            || (description && VALUTNA_KLAUZULA_RE.test(description))
            || (quote && VALUTNA_KLAUZULA_RE.test(quote)),
        );
        const isPost2023EurFiling = upperCurrency === 'EUR' && Boolean(docDate && docDate >= '2023-01-01') && !hasExplicitHrk;
        const hasDualEurColumn = explicitEur !== null && (parsedAmountHrk !== null || explicitEur !== rawValue);
        if (!hasExplicitEur && !isPost2023EurFiling && !hasDualEurColumn && (hasExplicitHrk || parsedAmountHrk === null)) {
            nextCurrency = 'HRK';
            valueEur = convertToEur(rawValue, 'HRK');
            sourceCurrency = 'HRK';
            sourceAmount = rawValue;
            if (amountHrk === null) amountHrk = rawValue;
        }
    }
    return { currency: nextCurrency, valueEur, amountHrk, sourceCurrency, sourceAmount };
}

function cleanString(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
}

function cleanInt(value) {
    return Number.isInteger(value) ? value : null;
}

function docIdentity(analysis) {
    const analysisId = analysis?.id || null;
    const docId = analysis?.docId || analysisId || null;
    return {
        analysisId,
        docId,
        fileName: analysis?.fileName || null,
        caseNumber: analysis?.caseNumber || null,
        entryDate: analysis?.entryDate || null,
        docLane: analysis?.docLane || analysis?.extraction?.docLane || analysis?.aiResult?.docLane || null,
        sourceEntryIndex: Number.isInteger(analysis?.sourceEntryIndex) ? analysis.sourceEntryIndex : null,
        sourceDocumentLinkId: analysis?.sourceDocumentLinkId || null,
        contentHash: typeof analysis?.contentHash === 'string' && analysis.contentHash ? analysis.contentHash : null
    };
}

function filingRef(doc) {
    return {
        sourceId: doc.analysisId || doc.docId || null,
        analysisId: doc.analysisId,
        docId: doc.docId || null,
        fileName: doc.fileName,
        sourceEntryIndex: doc.sourceEntryIndex,
        sourceDocumentLinkId: doc.sourceDocumentLinkId
    };
}

function computeRowId(row, ordinal = 0) {
    const docSource = row?.doc?.contentHash
        || row?.doc?.docId
        || row?.doc?.sourceDocumentLinkId
        || row?.doc?.analysisId
        || row?.doc?.fileName
        || 'unknown-doc';
    const digest = crypto
        .createHash('sha256')
        .update([docSource, ledgerRowKey(row), String(ordinal)].join('\0'))
        .digest('hex')
        .slice(0, 20);
    return `fact-${digest}`;
}

/**
 * Builds normalized ledger rows from attached analyses across all 4 kinds:
 * 'amount' | 'property' | 'party' | 'procedural_outcome'.
 */
const AGGREGATE_SUMMARY_DESCRIPTION_RE = /(?:ukupn[iaoe]\s+(?:prihod|rashod|dobit|gubitak|obvez|imovin|tra[zž]bin)|utvr[dđ]en[aeo]\s+(?:su\s+)?tra[zž]bin[ae]\s+(?:ste[cč]ajnih\s+)?vjerovnika|tra[zž]bin[ae]\s+ste[cč]ajnih\s+vjerovnika\s+(?:I+\.?|II+\.?|prvog|drugog)\s+vi[sš]eg|vjerovnici\s+(?:I+\.?|II+\.?|prvog|drugog)\s+vi[sš]eg\s+isplatnog\s+reda\s*[–-]\s*priznat)/iu;

function buildFactLedger(analyses, { partyRegistry = null } = {}) {
    const list = Array.isArray(analyses) ? analyses : [];
    const registry = partyRegistry || buildCanonicalParties(list);
    const rows = [];

    for (const analysis of list) {
        const doc = docIdentity(analysis);
        const docSeenCounts = new Map();
        const pushRow = (row) => {
            const baseKey = ledgerRowKey(row);
            const ordinal = docSeenCounts.get(baseKey) || 0;
            docSeenCounts.set(baseKey, ordinal + 1);
            row.id = computeRowId(row, ordinal);
            row.docLane = row.docLane ?? doc.docLane;
            // Wave 3 (Item 16) — Beancount-inspired chart-of-accounts annotation.
            // Pure derivation from existing row fields: raw native-currency
            // postings are never mutated, and no schema bump is needed (the
            // fields persist naturally inside raw_json when serialized).
            const accountInfo = classifyLedgerAccount(row, { docLane: row.docLane || doc.docLane });
            row.accountPath = accountInfo.accountPath;
            row.ledgerDomain = accountInfo.ledgerDomain;
            row.isCreditorDomain = accountInfo.isCreditorDomain;
            row.isQuarantined = accountInfo.isQuarantined;
            // #13 — overlay provenance: rows produced by an `amends` patch keep the
            // patch document as their sourceDocId/patchedFromDocId instead of
            // silently mixing base docId with patch sourceChunkIds.
            row.sourceDocId = cleanString(row.sourceDocId) || cleanString(row.patchedFromDocId) || null;
            row.patchedFromDocId = cleanString(row.patchedFromDocId);
            rows.push(row);
        };

        const rawAmountsForMajority = Array.isArray(analysis?.amounts) ? analysis.amounts : [];
        const currencyTaggedRows = rawAmountsForMajority.filter((r) => r && typeof r === 'object' && cleanString(r.currency));
        const eurTaggedCount = currencyTaggedRows.filter((r) => normalizeCurrency(cleanString(r.currency)) === 'EUR').length;
        const docMajorityEur = currencyTaggedRows.length >= 5 && (eurTaggedCount / currencyTaggedRows.length) >= 0.6;

        for (const raw of rawAmountsForMajority) {
            if (!raw || typeof raw !== 'object') continue;
            const description = cleanString(raw.description);
            const payerName = cleanString(raw.payerName);
            const payerOib = cleanString(raw.payerOib);
            const recipientName = cleanString(raw.recipientName);
            const recipientOib = cleanString(raw.recipientOib);
            const payerIsAccounting = Boolean(payerName && ACCOUNTING_TOTAL_LABEL_RE.test(payerName));
            const recipientIsAccounting = Boolean(recipientName && ACCOUNTING_TOTAL_LABEL_RE.test(recipientName));
            const descIsAccounting = Boolean(description && ACCOUNTING_TOTAL_LABEL_RE.test(description));
            const isAggregateSummary = Boolean(!recipientOib && description && AGGREGATE_SUMMARY_DESCRIPTION_RE.test(description));

            let amountRole = cleanString(raw.amountRole);
            if ((recipientIsAccounting || descIsAccounting || isAggregateSummary) && (!amountRole || amountRole === 'line_item' || amountRole === 'principal')) {
                amountRole = 'total';
            }

            const payerCanonicalPartyId = payerIsAccounting ? null : registry.resolve(payerName, payerOib);
            const recipientCanonicalPartyId = recipientIsAccounting ? null : registry.resolve(recipientName, recipientOib);
            const effectivePayerOib = payerCanonicalPartyId?.startsWith('oib:')
                ? payerCanonicalPartyId.slice(4)
                : (payerOib && !extractValidOib(payerOib) ? payerOib : null);
            const effectiveRecipientOib = recipientCanonicalPartyId?.startsWith('oib:')
                ? recipientCanonicalPartyId.slice(4)
                : (recipientOib && !extractValidOib(recipientOib) ? recipientOib : null);
            const canonicalPartyId = recipientCanonicalPartyId || payerCanonicalPartyId || null;

            const rawValue = parseAmount(raw.amount ?? raw.value);
            const rawCurrency = cleanString(raw.currency);
            const normCurrency = normalizeCurrency(rawCurrency);
            const explicitEur = parseAmount(raw.amountEur ?? raw.valueEur);
            const parsedAmountHrk = parseAmount(raw.amountHrk ?? raw.valueHrk);
            const quote = cleanString(raw.quote);
            const effectiveDate = toIsoDate(cleanString(raw.date) || cleanString(analysis?.decisionDate) || cleanString(analysis?.entryDate));
            const docDate = toIsoDate(cleanString(analysis?.entryDate) || cleanString(analysis?.decisionDate));

            const sanitized = applyPre2023HrkSanitizer({
                rawValue,
                currency: normCurrency || rawCurrency,
                explicitEur,
                parsedAmountHrk,
                quote,
                description,
                effectiveDate,
                docDate,
                docMajorityEur,
            });
            const value = rawValue;
            const currency = sanitized.currency;
            const valueEur = sanitized.valueEur;
            const amountHrk = sanitized.amountHrk;
            const sourceCurrency = cleanString(raw.sourceCurrency) || sanitized.sourceCurrency;
            const sourceAmount = parseAmount(raw.sourceAmount) ?? sanitized.sourceAmount;
            const direction = normalizeDirection(raw.direction) || cleanString(raw.direction);

            // Wave 2 — quote-to-number reinforcement at ledger level: an amount row
            // marked grounded must still have its numeric value parseable from
            // its own verbatim quote (100x shifts / OIB-as-amount → false).
            let grounded = raw.grounded === true;
            let groundingCode = cleanString(raw.groundingCode);
            if (grounded && quote) {
                const amountCheck = checkAmountAgainstQuote(raw);
                if (!amountCheck.ok) {
                    grounded = false;
                    groundingCode = amountCheck.code;
                }
            }

            pushRow({
                kind: 'amount',
                docId: doc.docId,
                doc,
                description,
                value,
                currency,
                valueEur,
                sourceCurrency,
                sourceAmount,
                amountHrk,
                date: cleanString(raw.date),
                direction,
                amountRole,
                eventType: cleanString(raw.eventType),
                valueRole: cleanString(raw.valueRole),
                quote,
                crossCategoryFactId: null,
                legalEffect: cleanString(raw.legalEffect),
                references: Array.isArray(raw.references) ? raw.references.filter((r) => typeof r === 'string' && r.trim()) : [],
                relationshipBasis: cleanString(raw.relationshipBasis),
                canonicalPartyId,
                parties: {
                    payerName,
                    payerOib: effectivePayerOib,
                    payerCanonicalPartyId,
                    recipientName,
                    recipientOib: effectiveRecipientOib,
                    recipientCanonicalPartyId,
                    transferor: cleanString(raw.transferor),
                    transferorOib: cleanString(raw.transferorOib),
                    transferee: cleanString(raw.transferee),
                    transfereeOib: cleanString(raw.transfereeOib),
                },
                isplatniRed: sanitizeIsplatniRed(raw.isplatniRed),
                claimRegistryNumber: cleanString(raw.claimRegistryNumber),
                filingReference: cleanString(raw.filingReference),
                authorityLevel: cleanString(raw.authorityLevel),
                tableKind: cleanString(raw.tableKind),
                grounded,
                groundingCode,
                sourcePages: Array.isArray(raw.sourcePages) ? [...raw.sourcePages] : [],
                sourceChunkId: raw.sourceChunkId ?? null,
                sourceStartIndex: cleanInt(raw.sourceStartIndex),
                sourceEndIndex: cleanInt(raw.sourceEndIndex),
                sourceDocId: cleanString(raw.sourceDocId),
                patchedFromDocId: cleanString(raw.patchedFromDocId),
                page: null,
                filings: [filingRef(doc)]
            });
        }

        for (const raw of Array.isArray(analysis?.propertyFlow) ? analysis.propertyFlow : []) {
            if (!raw || typeof raw !== 'object') continue;
            const transferor = cleanString(raw.transferor);
            const transferorOib = cleanString(raw.transferorOib);
            const transferee = cleanString(raw.transferee);
            const transfereeOib = cleanString(raw.transfereeOib);
            const transferorCanonicalPartyId = (transferor && ACCOUNTING_TOTAL_LABEL_RE.test(transferor))
                ? null
                : registry.resolve(transferor, transferorOib);
            const transfereeCanonicalPartyId = (transferee && ACCOUNTING_TOTAL_LABEL_RE.test(transferee))
                ? null
                : registry.resolve(transferee, transfereeOib);
            const effectiveTransferorOib = transferorCanonicalPartyId?.startsWith('oib:')
                ? transferorCanonicalPartyId.slice(4)
                : (transferorOib && !extractValidOib(transferorOib) ? transferorOib : null);
            const effectiveTransfereeOib = transfereeCanonicalPartyId?.startsWith('oib:')
                ? transfereeCanonicalPartyId.slice(4)
                : (transfereeOib && !extractValidOib(transfereeOib) ? transfereeOib : null);
            const canonicalPartyId = transfereeCanonicalPartyId || transferorCanonicalPartyId || null;

            const value = parseAmount(raw.value ?? raw.amount);
            const rawCurrency = cleanString(raw.currency);
            const normCurrency = normalizeCurrency(rawCurrency);
            const explicitEur = parseAmount(raw.valueEur ?? raw.amountEur);
            const parsedValueHrk = parseAmount(raw.valueHrk ?? raw.amountHrk);
            const propQuote = cleanString(raw.quote);
            const propDesc = cleanString(raw.description);
            const propDate = toIsoDate(cleanString(raw.date) || cleanString(analysis?.decisionDate) || cleanString(analysis?.entryDate));
            const propDocDate = toIsoDate(cleanString(analysis?.entryDate) || cleanString(analysis?.decisionDate));
            const sanitizedProp = applyPre2023HrkSanitizer({
                rawValue: value,
                currency: normCurrency || rawCurrency,
                explicitEur,
                parsedAmountHrk: parsedValueHrk,
                quote: propQuote,
                description: propDesc,
                effectiveDate: propDate,
                docDate: propDocDate,
                docMajorityEur,
            });
            const currency = sanitizedProp.currency;
            const valueEur = sanitizedProp.valueEur;
            const direction = normalizeDirection(raw.direction) || cleanString(raw.direction);

            pushRow({
                kind: 'property',
                docId: doc.docId,
                doc,
                description: propDesc,
                value,
                currency,
                valueEur,
                valueHrk: sanitizedProp.amountHrk,
                date: cleanString(raw.date),
                direction,
                amountRole: null,
                eventType: cleanString(raw.eventType),
                valueRole: cleanString(raw.valueRole),
                quote: cleanString(raw.quote),
                crossCategoryFactId: null,
                legalEffect: cleanString(raw.legalEffect),
                references: Array.isArray(raw.references) ? raw.references.filter((r) => typeof r === 'string' && r.trim()) : [],
                relationshipBasis: cleanString(raw.relationshipBasis),
                canonicalPartyId,
                transferorOib: effectiveTransferorOib,
                transfereeOib: effectiveTransfereeOib,
                parties: {
                    payerName: cleanString(raw.payerName),
                    payerOib: cleanString(raw.payerOib),
                    recipientName: cleanString(raw.recipientName),
                    recipientOib: cleanString(raw.recipientOib),
                    transferor,
                    transferorOib: effectiveTransferorOib,
                    transferorCanonicalPartyId,
                    transferee,
                    transfereeOib: effectiveTransfereeOib,
                    transfereeCanonicalPartyId,
                },
                identifier: cleanString(raw.identifier),
                assetType: cleanString(raw.assetType),
                isplatniRed: sanitizeIsplatniRed(raw.isplatniRed),
                claimRegistryNumber: cleanString(raw.claimRegistryNumber),
                filingReference: cleanString(raw.filingReference),
                supersedes: cleanString(raw.supersedes),
                grounded: raw.grounded === true,
                authorityLevel: cleanString(raw.authorityLevel),
                tableKind: cleanString(raw.tableKind),
                sourcePages: Array.isArray(raw.sourcePages) ? [...raw.sourcePages] : [],
                sourceChunkId: raw.sourceChunkId ?? null,
                sourceStartIndex: cleanInt(raw.sourceStartIndex),
                sourceEndIndex: cleanInt(raw.sourceEndIndex),
                sourceDocId: cleanString(raw.sourceDocId),
                patchedFromDocId: cleanString(raw.patchedFromDocId),
                page: null,
                filings: [filingRef(doc)]
            });
        }

        const docParties = Array.isArray(analysis?.documentParties) ? analysis.documentParties : [];
        for (const raw of docParties) {
            if (!raw || typeof raw !== 'object') continue;
            const name = cleanString(raw.name);
            const oib = cleanString(raw.oib);
            const role = cleanString(raw.role);
            if (!name && !oib) continue;
            const canonicalPartyId = registry.resolve(name, oib);
            pushRow({
                kind: 'party',
                docId: doc.docId,
                doc,
                description: [name, role ? `(${role})` : null].filter(Boolean).join(' ') || oib,
                value: null,
                currency: null,
                valueEur: null,
                date: cleanString(raw.date) || doc.entryDate || null,
                direction: null,
                amountRole: null,
                eventType: 'party_sighting',
                quote: cleanString(raw.quote),
                crossCategoryFactId: null,
                legalEffect: null,
                references: [],
                relationshipBasis: null,
                canonicalPartyId,
                parties: {
                    name,
                    oib,
                    role,
                    canonicalPartyId,
                },
                filingReference: cleanString(raw.filingReference) || doc.caseNumber || null,
                grounded: raw.grounded === true,
                authorityLevel: cleanString(raw.authorityLevel),
                tableKind: cleanString(raw.tableKind),
                sourcePages: Array.isArray(raw.sourcePages) ? [...raw.sourcePages] : [],
                sourceChunkId: raw.sourceChunkId ?? null,
                sourceStartIndex: cleanInt(raw.sourceStartIndex),
                sourceEndIndex: cleanInt(raw.sourceEndIndex),
                page: null,
                filings: [filingRef(doc)]
            });
        }

        for (const raw of Array.isArray(analysis?.proceduralEvents) ? analysis.proceduralEvents : []) {
            if (!raw || typeof raw !== 'object') continue;
            // #16 — link affected/cited parties so procedural_outcome facts surface
            // in run_fact_parties, query_creditor, and party-filtered /facts. Explicit
            // event-level affectedParties win; otherwise the document's own parties
            // (OIB-anchored documentParties) are the affected parties of the ruling.
            const rawAffected = Array.isArray(raw.affectedParties) ? raw.affectedParties : [];
            const affectedParties = (rawAffected.length > 0
                ? rawAffected.map((p) => ({ ...p, role: cleanString(p?.role) || 'affected_party' }))
                : docParties.map((p) => ({ ...p, role: 'affected_party' }))
            )
                .map((p) => ({
                    name: cleanString(p?.name),
                    oib: cleanString(p?.oib),
                    role: cleanString(p?.role) || 'affected_party',
                    canonicalPartyId: registry.resolve(cleanString(p?.name), cleanString(p?.oib)),
                }))
                .filter((p) => p.name || p.oib || p.canonicalPartyId);
            const canonicalPartyId = affectedParties.find((p) => p.canonicalPartyId)?.canonicalPartyId || null;
            pushRow({
                kind: 'procedural_outcome',
                docId: doc.docId,
                doc,
                description: cleanString(raw.description),
                value: null,
                currency: null,
                valueEur: null,
                date: cleanString(raw.date) || doc.entryDate || null,
                direction: null,
                amountRole: null,
                eventType: cleanString(raw.eventType) || 'decision',
                outcome: cleanString(raw.outcome),
                instance: cleanString(raw.instance),
                finalityStated: cleanString(raw.finalityStated),
                targetFilingReference: cleanString(raw.targetFilingReference),
                quote: cleanString(raw.quote),
                crossCategoryFactId: null,
                legalEffect: cleanString(raw.legalEffect),
                references: Array.isArray(raw.references) ? raw.references.filter((r) => typeof r === 'string' && r.trim()) : [],
                relationshipBasis: null,
                canonicalPartyId,
                parties: { affectedParties },
                filingReference: cleanString(raw.filingReference) || doc.caseNumber || null,
                grounded: raw.grounded === true,
                authorityLevel: cleanString(raw.authorityLevel),
                tableKind: cleanString(raw.tableKind),
                sourcePages: Array.isArray(raw.sourcePages) ? [...raw.sourcePages] : [],
                sourceChunkId: raw.sourceChunkId ?? null,
                sourceStartIndex: cleanInt(raw.sourceStartIndex),
                sourceEndIndex: cleanInt(raw.sourceEndIndex),
                page: null,
                filings: [filingRef(doc)]
            });
        }
    }

    return annotateCrossCategoryEchoes(rows);
}

function annotateCrossCategoryEchoes(rows) {
    const groups = new Map();
    for (const row of rows) {
        if (!['amount', 'property'].includes(row?.kind)
            || !Number.isFinite(row.value)
            || !row.currency
            || typeof row.quote !== 'string'
            || !row.quote.trim()) continue;
        const source = row.doc?.contentHash || row.doc?.sourceDocumentLinkId || row.doc?.analysisId;
        if (!source) continue;
        const key = [
            source,
            normalizeText(row.quote),
            row.value,
            row.currency,
        ].join('::');
        if (!groups.has(key)) groups.set(key, { amount: [], property: [] });
        groups.get(key)[row.kind].push(row);
    }

    const compatible = (left, right) => {
        const bothMatch = (a, b) => !a || !b || normalizeText(a) === normalizeText(b);
        return bothMatch(left.date, right.date)
            && bothMatch(left.eventType, right.eventType)
            && bothMatch(left.claimRegistryNumber, right.claimRegistryNumber)
            && bothMatch(left.filingReference, right.filingReference);
    };
    for (const [key, group] of groups) {
        if (group.amount.length !== 1 || group.property.length !== 1) continue;
        const [amount] = group.amount;
        const [property] = group.property;
        if (!compatible(amount, property)) continue;
        const id = `cross-${crypto.createHash('sha256').update(key).digest('hex').slice(0, 24)}`;
        amount.crossCategoryFactId = id;
        property.crossCategoryFactId = id;
    }
    return rows;
}

function ledgerRowKey(row) {
    const p = row?.parties || {};
    const parts = [
        row.kind || '',
        normalizeText(row.description || ''),
        String(row.value ?? ''),
        row.currency || '',
        normalizeText(row.date || ''),
        normalizeText(row.direction || ''),
        normalizeText(row.amountRole || ''),
        normalizeText(row.valueRole || ''),
        normalizeText(row.eventType || ''),
        normalizeText(row.legalEffect || ''),
        normalizeText(row.quote || ''),
        normalizeText(row.claimRegistryNumber || ''),
        normalizeText(row.filingReference || ''),
        normalizeText(row.assetType || ''),
        normalizeText(row.identifier || ''),
        normalizeText(row.isplatniRed || ''),
        normalizeText(row.supersedes || ''),
        normalizeText(row.outcome || ''),
        normalizeText(row.instance || ''),
        normalizeText(row.targetFilingReference || ''),
        normalizeText(row.canonicalPartyId || ''),
        normalizeText(p.payerName || ''),
        normalizeText(p.payerOib || ''),
        normalizeText(p.recipientName || ''),
        normalizeText(p.recipientOib || ''),
        normalizeText(p.transferor || ''),
        normalizeText(p.transferorOib || ''),
        normalizeText(p.transferee || ''),
        normalizeText(p.transfereeOib || ''),
        normalizeText(p.name || ''),
        normalizeText(p.oib || ''),
        normalizeText(p.role || ''),
    ];
    return parts.join('::');
}

function rowContentKey(row) {
    return row?.doc?.contentHash || null;
}

/**
 * Collapses byte-identical attachment duplicates: rows whose document bytes
 * hash equally AND whose normalized fact content matches become one row with
 * merged `filings` (every filing that attached the document is retained).
 * Rows without a content hash never merge — without bytes, identity cannot
 * be proven and merging would risk conflating distinct filings.
 */
function areDescriptionsNearDuplicate(aDesc, bDesc, aQuote, bQuote) {
    const aNorm = normalizeText(aDesc || '');
    const bNorm = normalizeText(bDesc || '');
    if (aNorm && bNorm) {
        if (aNorm === bNorm) return true;
        if (aNorm.length >= 8 && bNorm.length >= 8 && (aNorm.includes(bNorm) || bNorm.includes(aNorm))) return true;
    }
    const aQ = normalizeText(aQuote || '');
    const bQ = normalizeText(bQuote || '');
    if (aQ && bQ && (aQ === bQ || (aQ.length >= 16 && bQ.length >= 16 && (aQ.includes(bQ) || bQ.includes(aQ))))) {
        return true;
    }
    return false;
}

function dedupeLedgerRows(rows, { activeFrontierDocIds = null } = {}) {
    const list = Array.isArray(rows) ? rows : [];
    const activeFrontier = activeFrontierDocIds instanceof Set
        ? activeFrontierDocIds
        : (Array.isArray(activeFrontierDocIds) ? new Set(activeFrontierDocIds) : null);
    const byKey = new Map();
    const byWithinDocNearKey = new Map();
    const output = [];
    for (const row of list) {
        const contentKey = rowContentKey(row);
        if (!contentKey) {
            output.push({
                ...row,
                id: row.id || computeRowId(row, output.length),
                filings: Array.isArray(row.filings) ? [...row.filings] : [],
            });
            continue;
        }
        const key = `${contentKey}::${ledgerRowKey(row)}`;
        if (!byKey.has(key)) {
            // Within-doc near-duplicate check for overlapping chunks
            const docId = row.docId || row.doc?.docId || null;
            const cents = Number.isFinite(row.valueEur) ? Math.round(row.valueEur * 100) : null;
            if (docId && cents !== null && row.kind === 'amount') {
                const nearKey = [
                    docId,
                    row.kind,
                    row.canonicalPartyId || '-',
                    String(cents),
                    row.amountRole || '-',
                    row.direction || '-',
                    normalizeText(row.claimRegistryNumber || '') || '-',
                ].join('::');
                const nearCandidates = byWithinDocNearKey.get(nearKey) || [];
                const nearMatch = nearCandidates.find((cand) => areDescriptionsNearDuplicate(
                    cand.description,
                    row.description,
                    cand.quote,
                    row.quote,
                ));
                if (nearMatch) {
                    if (!nearMatch.grounded && row.grounded) {
                        nearMatch.grounded = true;
                        nearMatch.sourceChunkId = row.sourceChunkId || nearMatch.sourceChunkId;
                        nearMatch.sourceStartIndex = row.sourceStartIndex ?? nearMatch.sourceStartIndex;
                        nearMatch.sourceEndIndex = row.sourceEndIndex ?? nearMatch.sourceEndIndex;
                    }
                    continue;
                }
                const kept = {
                    ...row,
                    id: row.id || computeRowId(row, output.length),
                    filings: [],
                };
                nearCandidates.push(kept);
                byWithinDocNearKey.set(nearKey, nearCandidates);
                byKey.set(key, kept);
                output.push(kept);
            } else {
                const kept = {
                    ...row,
                    id: row.id || computeRowId(row, output.length),
                    filings: [],
                };
                byKey.set(key, kept);
                output.push(kept);
            }
        }
        const kept = byKey.get(key);
        if (activeFrontier && row.docId && activeFrontier.has(row.docId) && (!kept.docId || !activeFrontier.has(kept.docId))) {
            kept.docId = row.docId;
            kept.doc = row.doc;
            if (row.sourceChunkId) {
                kept.sourceChunkId = row.sourceChunkId;
                kept.sourceStartIndex = row.sourceStartIndex ?? kept.sourceStartIndex;
                kept.sourceEndIndex = row.sourceEndIndex ?? kept.sourceEndIndex;
            }
        }
        for (const filing of Array.isArray(row.filings) ? row.filings : [filingRef(row.doc)]) {
            if (!filing || kept.filings.some((f) =>
                f.sourceId === filing.sourceId
                && f.analysisId === filing.analysisId
                && f.sourceEntryIndex === filing.sourceEntryIndex
                && f.sourceDocumentLinkId === filing.sourceDocumentLinkId
            )) continue;
            kept.filings.push({ ...filing });
        }
    }
    return output;
}

module.exports = {
    buildFactLedger,
    dedupeLedgerRows,
    ledgerRowKey,
    docIdentity
};
