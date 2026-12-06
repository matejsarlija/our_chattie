'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSqliteStore } = require('../services/sqliteStore');
const { analyzeClusterDocuments } = require('../court-analysis/extraction/documentAnalyzer');
const { inspectPdfBuffer } = require('../court-analysis/extraction/pdfText');
const { parsePdfTableBlocks } = require('../court-analysis/extraction/pdfTableParser');
const { validateExtraction, asFiniteNumberOrNull } = require('../court-analysis/reasoning/schema/extractionSchema');
const { isValidOib } = require('../court-analysis/utils/oibValidator');
const { collectFlows } = require('../court-analysis/reasoning/ledger/flow');
const { reconcileFlows } = require('../court-analysis/reasoning/ledger/reconciliation');

const GOLD = JSON.parse(fs.readFileSync(path.join(__dirname, '../bench/kerum-wave1-gold.json'), 'utf8'));
const FIXTURE_ROOT = path.join(__dirname, 'fixtures', 'real-documents', '66124057408', 'entries', '19-ST-22013');
const hasFixtures = Object.values(GOLD.fixtures).every((fixture) => fs.existsSync(path.join(__dirname, '..', fixture.path)));

async function parseFixture(documentKey) {
    const fixture = GOLD.fixtures[documentKey];
    const filePath = path.join(__dirname, '..', fixture.path);
    const inspected = await inspectPdfBuffer(fs.readFileSync(filePath), { fileName: path.basename(filePath) });
    return parsePdfTableBlocks(inspected);
}

function fieldValue(parsed, row, field) {
    const tableRow = parsed.tableRows.find((candidate) => candidate.tableNumber === row.tableNumber
        && candidate.rbr === row.rowNumber);
    if (!tableRow) return null;
    if (field === 'creditor' || field === 'oib' || field === 'oibInvalid'
        || field === 'amountHrk' || field === 'amountEur') return tableRow[field] ?? null;
    if (field === 'propertyValueEur') {
        return parsed.propertyFlow.find((candidate) => candidate.description === tableRow.description)?.value ?? null;
    }
    if (field === 'outcome') {
        const event = parsed.proceduralEvents.find((candidate) => candidate.description.startsWith(`TABELA ${row.tableNumber}:`)
            && candidate.quote.startsWith(`R.br.: ${row.rowNumber} |`));
        return event?.outcome ?? null;
    }
    return null;
}

function sameFieldValue(actual, expected) {
    if (typeof expected === 'number') return Number.isFinite(actual) && Math.abs(actual - expected) < 0.01;
    if (typeof expected !== 'string') return actual === expected;
    return typeof actual === 'string'
        && actual.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toLowerCase()
            === expected.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function scoreFrozenFields(parsedByDocument) {
    let truePositive = 0;
    let falsePositive = 0;
    let falseNegative = 0;
    for (const row of GOLD.scoredRows) {
        const parsed = parsedByDocument[row.document];
        for (const field of Object.keys(row.fields)) {
            const expected = row.fields[field] ?? null;
            const actual = fieldValue(parsed, row, field);
            if (actual !== null && actual !== undefined) {
                if (expected !== null && sameFieldValue(actual, expected)) truePositive += 1;
                else falsePositive += 1;
            }
            if (expected !== null && !sameFieldValue(actual, expected)) falseNegative += 1;
        }
    }
    const f1 = (2 * truePositive) / Math.max(1, (2 * truePositive) + falsePositive + falseNegative);
    return { truePositive, falsePositive, falseNegative, f1 };
}

function flatTextBaselineAmounts(rows) {
    const amounts = [];
    for (const row of rows) {
        if (row.rowKind !== 'line_item') continue;
        for (const cell of row.cells || []) {
            const amount = asFiniteNumberOrNull(cell.value);
            if (amount === null) continue;
            amounts.push({
                description: row.creditor || row.description || 'TABELA I',
                amount,
                currency: GOLD.flatTextBaseline.currencyAssumption,
                amountRole: 'line_item',
                recipientName: row.creditor || null,
                recipientOib: row.oib || null,
                claimRegistryNumber: row.rbr || null,
                quote: row.quote || null,
            });
        }
    }
    return amounts;
}

(hasFixtures ? test : test.skip)('Wave 1 Kerum table/ruling gate stays fully offline and meets frozen thresholds', async () => {
    const parsedByDocument = {
        diobeni: await parseFixture('diobeni'),
        finalAccount: await parseFixture('finalAccount'),
    };
    const fieldScore = scoreFrozenFields(parsedByDocument);
    expect(fieldScore.f1).toBeGreaterThanOrEqual(0.95);

    const allTableRows = Object.values(parsedByDocument).flatMap((parsed) => parsed.tableRows);
    const predictedOibs = allTableRows.filter((row) => row.oib);
    const invalidOibRows = GOLD.invalidOibRows.map((goldRow) => {
        const row = parsedByDocument[goldRow.document].tableRows.find((candidate) => candidate.tableNumber === goldRow.tableNumber
            && candidate.rbr === goldRow.rowNumber);
        expect(row).toMatchObject({ oib: null, oibInvalid: goldRow.rawDigits });
        expect(row.creditor).toBeTruthy();
        expect(Number.isFinite(row.amountHrk) || Number.isFinite(row.amountEur)).toBe(true);
        return row;
    });
    const validOibCount = predictedOibs.filter((row) => isValidOib(row.oib)).length;
    const invalidAcceptedCount = predictedOibs.length - validOibCount;
    const oibPrecision = validOibCount / Math.max(1, predictedOibs.length);
    expect(invalidAcceptedCount).toBe(0);
    expect(invalidOibRows).toHaveLength(GOLD.invalidOibRows.length);
    expect(oibPrecision).toBeGreaterThanOrEqual(0.99);

    const diobeni = parsedByDocument.diobeni;
    const diobeniItems = diobeni.tableRows.filter((row) => row.tableNumber === 'I' && row.rowKind === 'line_item');
    const diobeniTotal = diobeni.tableRows.find((row) => row.tableNumber === 'I' && row.rowKind === 'total');
    expect(diobeniItems).toHaveLength(201);
    expect(diobeniTotal).toBeDefined();
    for (const field of ['amountHrk', 'amountEur', 'paidEur']) {
        const sum = diobeniItems.reduce((total, row) => total + (row[field] || 0), 0);
        expect(Math.abs(sum - diobeniTotal[field])).toBeLessThan(0.05);
    }
    const validated = validateExtraction({ tableRows: diobeni.tableRows }).value;
    const deterministicFlows = collectFlows([{
        id: 'kerum-diobeni',
        docId: 'kerum-diobeni',
        fileName: 'Diobeni popis.pdf',
        amounts: validated.amounts,
        propertyFlow: validated.propertyFlow,
    }]);
    const deterministicConflicts = reconcileFlows(deterministicFlows).conflicts
        .filter((conflict) => conflict.kind === 'arithmetic').length;
    const baselineFlows = collectFlows([{
        id: 'kerum-diobeni-flat-text',
        docId: 'kerum-diobeni-flat-text',
        fileName: 'Diobeni popis.pdf',
        amounts: flatTextBaselineAmounts(diobeni.tableRows),
    }]);
    const baselineConflicts = reconcileFlows(baselineFlows).conflicts
        .filter((conflict) => conflict.kind === 'arithmetic').length;
    const conflictDrop = baselineConflicts > 0 ? 1 - (deterministicConflicts / baselineConflicts) : 0;
    expect(baselineConflicts).toBeGreaterThan(0);
    expect(conflictDrop).toBeGreaterThanOrEqual(0.8);

    const diobeniLineItems = diobeni.tableRows.filter((row) => row.tableNumber === 'I' && row.rowKind === 'line_item').length;
    const diobeniTotals = diobeni.tableRows.filter((row) => row.tableNumber === 'I' && row.rowKind !== 'line_item').length;
    expect(diobeniLineItems).toBe(GOLD.fixtures.diobeni.lineItemCount);
    expect(diobeniTotals).toBe(GOLD.fixtures.diobeni.totalRowCount);
    const finalBlocks = Object.fromEntries(parsedByDocument.finalAccount.tableBlocks.map((block) => [block.tableNumber, block]));
    for (const [tableNumber, count] of Object.entries(GOLD.fixtures.finalAccount.parsedRowCounts)) {
        expect(finalBlocks[tableNumber]?.rowCount).toBe(count);
        expect(finalBlocks[tableNumber]?.candidateRows).toBe(GOLD.fixtures.finalAccount.candidateRowCounts[tableNumber]);
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-wave1-'));
    const sqliteStore = createSqliteStore({ dataDir: path.join(tmpDir, 'db') });
    const promptTexts = [];
    const invokeTask = jest.fn(async (_taskType, messages) => {
        promptTexts.push(String(messages));
        return {
            content: JSON.stringify({ summary: 'Sažetak preostalog proznog dijela.' }),
            usage_metadata: { input_tokens: 80, output_tokens: 20, total_tokens: 100 },
            response_metadata: { finish_reason: 'stop', usageDetails: { cost_usd: 0.001 } },
        };
    });
    try {
        const filePath = path.join(FIXTURE_ROOT, 'Diobeni popis.pdf');
        const analyzed = await analyzeClusterDocuments({
            files: [{ filePath, text: 'Diobeni popis.pdf', entryTitle: 'Diobeni popis', sourceEntryIndex: 0 }],
            caseInfo: { participants: [] },
            sqliteStore,
            taskRouter: { invokeTask },
        });
        expect(promptTexts.length).toBeGreaterThan(0);
        const tableSignals = ['Vodovod doo', 'Tenant doo', 'Distentus doo', '89406825003', '8697489827', '5094285397'];
        const tablePrompts = promptTexts.filter((prompt) => tableSignals.some((signal) => prompt.includes(signal)));
        const tableLlmSpendUsd = tablePrompts.length * 0.001;
        expect(tablePrompts).toHaveLength(0);
        expect(tableLlmSpendUsd).toBe(0);

        console.info('[R382-010] Wave 1 gate', JSON.stringify({
            fieldF1: fieldScore.f1,
            fieldCounts: { tp: fieldScore.truePositive, fp: fieldScore.falsePositive, fn: fieldScore.falseNegative },
            oibPrecision,
            oibCounts: { predicted: predictedOibs.length, invalidAccepted: invalidAcceptedCount, invalidPreserved: invalidOibRows.length },
            tableConflictCounts: { flatTextBaseline: baselineConflicts, deterministic: deterministicConflicts, drop: conflictDrop },
            rowCounts: {
                diobeni: { lineItems: diobeniLineItems, totals: diobeniTotals },
                finalAccount: Object.fromEntries(Object.entries(finalBlocks).map(([key, block]) => [key, { candidates: block.candidateRows, parsedRows: block.rowCount }])),
            },
            tableLlmSpendUsd,
        }));
    } finally {
        sqliteStore.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}, 30000);
