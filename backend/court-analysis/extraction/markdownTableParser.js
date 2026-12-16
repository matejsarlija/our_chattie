'use strict';

// Deterministic Markdown pipe-table parser for OCR'd PDFs ($0).
//
// mistral-ocr / Stage T raster output renders scanned tables as Markdown pipe
// tables ("| col1 | col2 |"). This parser mirrors the output contract of
// pdfTableParser.parsePdfTableBlocks so downstream consumers (documentAnalyzer,
// chunker, factLedger) treat digital (x,y) tables and OCR pipe tables
// identically: structured table blocks, header-prefixed 15-20-row aligned
// chunks, prose with parsed ranges stripped for the LLM, and a <70%
// row-alignment fallback that defers the block to the LLM with injected header
// context.

const { validateOib } = require('../utils/oibValidator');
const { classifyTableKind } = require('./tableKind');
const {
    normalizeText,
    numberValue,
    mergeRanges,
    buildLlmText,
    buildRowAlignedText,
    isplatniRedFromContext,
    formatTableRow,
    TOTAL_WORDS,
} = require('./pdfTableParser');

const PIPE_LINE_RE = /^\s*\|/;
const SEPARATOR_CELL_RE = /^:?-{2,}:?$/;
const ORDINAL_RE = /^\d{1,3}[.)]?$/;
const ROMAN_TABLE_RE = /\btabel[ae]\s+(IV|III|II|I)\b/i;
const MIN_PIPE_LINES = 4; // header + separator + >=2 body rows to count as a table
const CONTEXT_LINES = 8;
const CONTEXT_CHARS = 1500;
const ALIGNMENT_FALLBACK_THRESHOLD = 0.7;

function splitPipeCells(line) {
    let value = String(line || '').trim();
    if (value.startsWith('|')) value = value.slice(1);
    if (value.endsWith('|')) value = value.slice(0, -1);
    return value
        .split(/(?<!\\)\|/)
        .map((cell) => cell.replace(/\\\|/g, '|').trim());
}

function isSeparatorLine(line) {
    const cells = splitPipeCells(line);
    return cells.length > 0 && cells.every((cell) => SEPARATOR_CELL_RE.test(cell));
}

function isBlankOrImageLine(line) {
    const trimmed = String(line || '').trim();
    return trimmed === '' || /^!\[[^\]]*\]\([^)]*\)\s*$/.test(trimmed);
}

function lineOffsets(text) {
    const lines = [];
    let offset = 0;
    for (const raw of String(text || '').split('\n')) {
        lines.push({ text: raw, startIndex: offset, endIndex: offset + raw.length });
        offset += raw.length + 1;
    }
    return lines;
}

function pageNumberForOffset(pageRanges, index) {
    for (const range of pageRanges || []) {
        if (index >= range.startIndex && index < range.endIndex) return range.pageNumber;
    }
    const last = (pageRanges || []).at(-1);
    return last ? last.pageNumber : 1;
}

function headerColumnFor(labels, expression) {
    return labels.findIndex((label) => expression.test(normalizeText(label)));
}

// mistral-ocr emits multi-row headers (main label row + sub-label row like
// "Iznos plade | Iznos otpremnine"). Merge them per column: first non-empty
// cell wins, scanning header rows top-down.
function mergeHeaderLines(headerLines) {
    const parsed = headerLines.map((line) => splitPipeCells(line.text));
    const columnCount = Math.max(0, ...parsed.map((cells) => cells.length));
    const labels = new Array(columnCount).fill('');
    for (const cells of parsed) {
        for (let index = 0; index < columnCount; index += 1) {
            const cell = (cells[index] || '').trim();
            if (cell && !labels[index]) labels[index] = cell;
        }
    }
    return labels;
}

const AMOUNT_LABEL_RE = /iznos|utvrdj|namiren|osporen|prijav|priznat|placa|plade|otpremn|saldo|sklo|ukupno|duguje|dupuje|duque|dupcije|druque|potrazuje|potrasje|promet|stanje|vrijednost|cijena|glavnica|kamata|\beur\b|\bhrk\b|\bkn\b/i;
const NON_AMOUNT_LABEL_RE = /radni\s+broj|r\.?\s*br\.?|redni\s+broj|\boib\b|adresa|sjediste|pravna\s+osnova|razlog|oznaka|konto/i;
const HRK_CELL_RE = /\b(?:kn|kuna|kune|hrk)\b/i;
const EUR_CELL_RE = /\b(?:eur|euro)\b|€/i;
const FORMATTED_CURRENCY_RE = /^\s*-?\d{1,3}(?:\.\d{3})*,\d{2}(?:\s*(?:kn|hrk|eur|€|[dp]))?\s*$/i;
const DATE_CELL_RE = /^\s*\d{1,2}\.\d{1,2}\.\d{2,4}\.?\s*$/;

function looksLikeDataRow(cells) {
    if (!Array.isArray(cells) || cells.length === 0) return false;
    const first = String(cells[0] || '').trim();
    const hasOrdinal = ORDINAL_RE.test(first);
    const hasFormattedCurrency = cells.some((cell) => FORMATTED_CURRENCY_RE.test(String(cell || '')));
    return (hasOrdinal && hasFormattedCurrency)
        || cells.filter((cell) => FORMATTED_CURRENCY_RE.test(String(cell || ''))).length >= 2;
}

function isPageNoiseLine(line) {
    const trimmed = String(line || '').trim();
    return isBlankOrImageLine(trimmed) || /^\d{1,5}$/.test(trimmed);
}

function mergeSubHeaderCells(labels, cells) {
    const columnCount = Math.max(labels.length, cells.length);
    const merged = new Array(columnCount).fill('');
    for (let i = 0; i < columnCount; i += 1) {
        const top = String(labels[i] || '').trim();
        const sub = String(cells[i] || '').trim();
        merged[i] = top && sub ? `${top} ${sub}` : (top || sub);
    }
    return merged;
}

function isEmbeddedHeaderRow(cells) {
    const nonEmpty = cells.map((c) => normalizeText(c)).filter(Boolean);
    if (nonEmpty.length < 2) return false;
    if (cells.some((c) => /\d/.test(String(c || '')))) return false;
    return nonEmpty.some((c) => /\b(?:eur|hrk|kn|valuta|iznos|opis|naziv|vjerovnik|saldo|sklo|duguje|dupuje|duque|potrazuje|konto)\b/.test(c));
}

function isSpannedSubHeaderRow(topLabels, cells) {
    const nonEmpty = cells.map((c) => String(c || '').trim()).filter(Boolean);
    if (nonEmpty.length < 2) return false;
    // Allow "m2" / "m²" unit tokens, but reject real data numbers/amounts/dates
    if (cells.some((c) => /\d[.,]\d|\b\d{3,}\b/.test(String(c || '')))) return false;
    const fillsEmptyTopCell = cells.some((c, i) => String(c || '').trim() !== '' && !String(topLabels[i] || '').trim());
    return fillsEmptyTopCell && !ORDINAL_RE.test(String(cells[0] || '').trim());
}

// Parses both Croatian ("1.234.567,89") and US ("1,234,567.89") numerics:
// when both separators are present the LAST one is the decimal separator; a
// lone comma/dot followed by exactly 3 digits is a thousands separator
// ("10.000" → 10000), otherwise it is decimal ("63,38" → 63.38).
function parseNumericCell(value) {
    const raw = String(value || '').replace(/[^\d.,-]/g, '');
    if (!raw || !/\d/.test(raw)) return null;
    const hasDot = raw.includes('.');
    const hasComma = raw.includes(',');
    let normalized;
    if (hasDot && hasComma) {
        if (raw.lastIndexOf(',') > raw.lastIndexOf('.')) {
            normalized = raw.replace(/\./g, '').replace(',', '.');
        } else {
            normalized = raw.replace(/,/g, '');
        }
    } else if (hasComma) {
        const commas = (raw.match(/,/g) || []).length;
        if (commas > 1) {
            // OCR-garbled thousands commas like "355,134,652,89" -> last comma is decimal if followed by 1-2 digits
            normalized = /,\d{1,2}$/.test(raw)
                ? raw.replace(/,(?=[^,]*,)/g, '').replace(',', '.')
                : raw.replace(/,/g, '');
        } else {
            normalized = /,\d{3}(?:[^\d]|$)/.test(raw) && !/,\d{1,2}(?:[^\d]|$)/.test(raw)
                ? raw.replace(/,/g, '')
                : raw.replace(/\./g, '').replace(',', '.');
        }
    } else if (hasDot) {
        const dots = (raw.match(/\./g) || []).length;
        normalized = dots > 1 || /\.\d{3}(?:[^\d]|$)/.test(raw) ? raw.replace(/\./g, '') : raw;
    } else {
        normalized = raw;
    }
    const parsed = Number(normalized);
    return Number.isFinite(parsed) ? parsed : null;
}

// Amount columns are found by label; the currency is read from the CELL text
// ("47.024,69 kn") or column label ("EUR", "HRK"). For GL/balance-sheet tables,
// prefer Saldo / Ukupno over opening 0,00 balances. When no column header
// matches AMOUNT_LABEL_RE (e.g. untitled 2-column summary or continuation page),
// fall back to formatted currency cells ("957.770,06").
function extractAmounts(cells, labels, { tableKind = 'unknown', headerContext = '' } = {}) {
    const out = {
        amountHrk: null, amountEur: null, paidEur: null, contestedEur: null,
        establishedHrk: null, establishedEur: null,
    };
    const isBalanceOrBank = tableKind === 'balance_sheet_gl' || tableKind === 'bank_statement';
    const ctxText = String(headerContext || '');
    const defaultEurFromContext = (EUR_CELL_RE.test(ctxText) && !HRK_CELL_RE.test(ctxText))
        || (/\b202[3-9]\b|\b203\d\b/.test(ctxText) && !HRK_CELL_RE.test(ctxText));
    let matchedAmountLabel = false;
    const candidates = [];

    let placaHrk = null;
    let otpremninaHrk = null;
    let placaEur = null;
    let otpremninaEur = null;

    for (let index = 0; index < labels.length && index < cells.length; index += 1) {
        const label = normalizeText(labels[index]);
        if (!AMOUNT_LABEL_RE.test(label) || NON_AMOUNT_LABEL_RE.test(label)) continue;
        matchedAmountLabel = true;
        const cell = cells[index] || '';
        const value = parseNumericCell(cell);
        if (value === null) continue;
        if (/namiren/.test(label)) { if (out.paidEur === null) out.paidEur = value; continue; }
        if (/osporen/.test(label)) { if (out.contestedEur === null) out.contestedEur = value; continue; }
        const isEur = EUR_CELL_RE.test(cell) || /\beur\b/.test(label) || (defaultEurFromContext && !HRK_CELL_RE.test(cell) && !/\bkn\b|hrk|kuna/.test(label));
        const isHrk = HRK_CELL_RE.test(cell) || /\bkn\b|hrk|kuna/.test(label);
        if (/placa|plade/.test(label)) {
            if (isEur) placaEur = value; else placaHrk = value;
        } else if (/otpremn/.test(label)) {
            if (isEur) otpremninaEur = value; else otpremninaHrk = value;
        }
        const target = /priznat|utvrdj/.test(label) ? 'established' : 'amount';
        const priority = isBalanceOrBank
            ? (/saldo|sklo/.test(label) ? 3 : (/ukupno/.test(label) ? 2 : (/promet|duguje|dupuje|duque|potrazuje|potrasje/.test(label) ? 1 : 0)))
            : 1;
        candidates.push({ value, isEur, isHrk, target, priority, index });
    }

    if (isBalanceOrBank) {
        candidates.sort((a, b) => (b.priority - a.priority) || ((b.value !== 0 ? 1 : 0) - (a.value !== 0 ? 1 : 0)) || (b.index - a.index));
    }

    for (const c of candidates) {
        const eurKey = `${c.target}Eur`;
        const hrkKey = `${c.target}Hrk`;
        if (c.isEur) {
            if (out[eurKey] === null || (isBalanceOrBank && out[eurKey] === 0 && c.value !== 0)) out[eurKey] = c.value;
        } else if (c.isHrk) {
            if (out[hrkKey] === null || (isBalanceOrBank && out[hrkKey] === 0 && c.value !== 0)) out[hrkKey] = c.value;
        } else if (out[hrkKey] === null && out[eurKey] === null) {
            out[hrkKey] = c.value;
        } else if (isBalanceOrBank && out[hrkKey] === 0 && c.value !== 0) {
            out[hrkKey] = c.value;
        }
    }

    // Obrazac 19 split wage + severance sub-columns ("Iznos plaće" + "Iznos
    // otpremnine") under "Iznos prijavljene tražbine": sum both components so
    // amountHrk/amountEur reflects the full submitted claim, not just plaća.
    if (placaHrk !== null && otpremninaHrk !== null) {
        out.amountHrk = Number((placaHrk + otpremninaHrk).toFixed(2));
    }
    if (placaEur !== null && otpremninaEur !== null) {
        out.amountEur = Number((placaEur + otpremninaEur).toFixed(2));
    }

    // Untitled numeric-column fallback when no header matched AMOUNT_LABEL_RE
    if (!matchedAmountLabel && out.amountHrk === null && out.amountEur === null) {
        const ctxEur = EUR_CELL_RE.test(headerContext) && !HRK_CELL_RE.test(headerContext);
        for (let index = 0; index < cells.length; index += 1) {
            const cell = String(cells[index] || '').trim();
            if (!cell || DATE_CELL_RE.test(cell) || /^\d{9,11}$/.test(cell)) continue;
            if (!FORMATTED_CURRENCY_RE.test(cell) && !EUR_CELL_RE.test(cell) && !HRK_CELL_RE.test(cell)) continue;
            const value = parseNumericCell(cell);
            if (value === null) continue;
            if (EUR_CELL_RE.test(cell) || (ctxEur && !HRK_CELL_RE.test(cell))) {
                if (out.amountEur === null) out.amountEur = value;
            } else if (out.amountHrk === null) {
                out.amountHrk = value;
            }
        }
    }
    return out;
}

function nameFromCells(cells, labels, rbrRaw) {
    const index = headerColumnFor(labels, /ime\s+i\s+prezime|naziv|vjerov|dugotraj|imovin|opis|predmet|tuzitelj|duznik/);
    const fromLabel = index >= 0 && index < cells.length ? cells[index] : '';
    return fromLabel
        || (cells.find((cell) => /[A-Za-zÀ-ž]{3,}/.test(cell) && !/^\d[\d.,\s-]*$/.test(cell) && cell !== rbrRaw) || '');
}

// Builds one structured row in the pdfTableParser row shape from pipe cells.
function rowFromCells({ cells, labels, headerContext, tableNumber, tableKind, line, pageNumber, rowKind = 'line_item' }) {
    const columnCount = labels.length;
    const get = (expression) => {
        const index = headerColumnFor(labels, expression);
        return index >= 0 && index < cells.length ? cells[index] : '';
    };
    const rbrRaw = get(/r\.?\s*br|redni\s+broj|radni\s+broj/) || (ORDINAL_RE.test(cells[0] || '') ? cells[0] : '');
    const rbr = rbrRaw ? rbrRaw.replace(/[.)]$/, '') : null;
    const name = nameFromCells(cells, labels, rbrRaw);
    const oibText = get(/\boib\b/) || (cells.find((cell) => /^\d{9,11}$/.test(cell)) || '');
    const oibResult = validateOib(oibText);
    const address = get(/adresa|sjedište|sjediste/) || null;
    const amounts = extractAmounts(cells, labels, { tableKind, headerContext });
    const { amountHrk, amountEur, paidEur, contestedEur } = amounts;
    const establishedHrk = amounts.establishedHrk ?? amountHrk;
    const establishedEur = amounts.establishedEur ?? amountEur;
    const isplatniCell = get(/isplatn\w*\s*red|red\w*\s*isplatn/);
    let isplatniRed = null;
    if (isplatniCell && /(?:\d|[ivx]{1,4}\.?$|prvi|drugi|treci|cetvrti|peti)/i.test(isplatniCell)) {
        isplatniRed = isplatniCell;
    }
    if (!isplatniRed) isplatniRed = isplatniRedFromContext(headerContext);
    const rowText = String(line.text || '').trim().replace(/\s+/g, ' ');
    const rowCells = labels
        .map((header, index) => ({ header, value: (cells[index] || '').replace(/\s+/g, ' ').trim() }))
        .filter((cell) => cell.value && cell.header);
    const isTotal = rowKind !== 'line_item';
    return {
        tableNumber,
        tableKind,
        rowKind,
        pageNumber,
        rbr,
        creditor: isTotal ? null : (name || null),
        description: isTotal ? rowText : (name || rowText),
        oibInvalid: oibResult.oibInvalid,
        oib: oibResult.oib,
        address,
        amountHrk,
        amountEur,
        establishedHrk,
        establishedEur,
        paidEur,
        isplatniRed,
        contestedEur,
        cells: rowCells,
        headerContext,
        authorityLevel: 'operative',
        quote: rowText,
        sourceStartIndex: line.startIndex,
        sourceEndIndex: line.endIndex,
        columnCount,
    };
}

function classifyRowKind(firstCell, lineText) {
    const first = String(firstCell || '').trim();
    if (/^(?:ukupno|sveukupno|ukupan|ukupni|saldo)\b/i.test(first) || TOTAL_WORDS.test(lineText) && /^(?:ukupno|sveukupno|saldo)\b/i.test(first)) {
        return /sveukupno/i.test(lineText) || !/isplatni\s+red|vi[šs]i\s+red|ni[žz]i\s+red/i.test(lineText) ? 'total' : 'subtotal';
    }
    if (/^(?:i{1,3}\.?\s*)?(?:viši|niži)\s+isplatni\s+red\b/i.test(lineText)) {
        return /ukupno|sveukupno/i.test(lineText) ? 'subtotal' : 'line_item';
    }
    return 'line_item';
}

// Groups pipe-table line runs. A run that begins with header + separator and
// follows the previous run across only blank/image lines is a carried-over
// (repeated) header of the same logical table, not a new table.
function collectBlocks(lines) {
    const runs = [];
    let current = null;
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        if (!PIPE_LINE_RE.test(line.text)) {
            if (current) { current.endLine = index - 1; current = null; }
            continue;
        }
        if (!current) {
            current = { startLine: index, endLine: index, lines: [line] };
            runs.push(current);
        } else {
            // allow blank/image-only gaps inside a table run only when the next
            // pipe line repeats a header (handled at merge time); otherwise the
            // run already ended above. Consecutive pipe lines extend the run.
            current.lines.push(line);
            current.endLine = index;
        }
    }
    return runs.filter((run) => run.lines.length >= MIN_PIPE_LINES);
}

// Splits one pipe-line run into header band(s) and body rows. Lines before the
// first separator row are the header (multi-line headers like the GL tables
// keep their last line as the column-label row); repeated header+separator
// pairs inside a run (carried-over page headers) are treated as separators,
// so their header lines stay out of the body rows.
function splitRunIntoTable(run) {
    const headerLines = [];
    const bodyLines = [];
    let sawSeparator = false;
    for (const line of run.lines) {
        if (isSeparatorLine(line.text)) {
            sawSeparator = true;
            continue;
        }
        if (!sawSeparator) headerLines.push(line);
        else bodyLines.push(line);
    }
    return { headerLines, bodyLines, hasSeparator: sawSeparator };
}

function contextBefore(lines, startLine) {
    const collected = [];
    for (let index = startLine - 1; index >= 0 && collected.length < CONTEXT_LINES; index -= 1) {
        const text = String(lines[index]?.text || '').trim();
        if (!text || PIPE_LINE_RE.test(text)) continue;
        collected.unshift(text);
        if (collected.join(' ').length > CONTEXT_CHARS) break;
    }
    return collected.join(' | ').slice(-CONTEXT_CHARS);
}

function parseMarkdownTableBlocks({ text = '', pageRanges = [] } = {}) {
    const source = String(text || '');
    const lines = lineOffsets(source);
    const pages = Array.isArray(pageRanges) && pageRanges.length > 0 ? pageRanges : [];
    const runs = collectBlocks(lines);

    const blockMap = new Map();
    const blockOrder = [];
    let lastRoman = null;
    let autoIndex = 0;
    let proseCursor = 0;

    for (const run of runs) {
        // Track prose TABELA markers up to this run so blocks inherit roman
        // numbering like the digital parser (TABELE I/II/III in rulings).
        while (proseCursor < run.startLine) {
            const match = String(lines[proseCursor].text || '').match(ROMAN_TABLE_RE);
            if (match) lastRoman = match[1].toUpperCase();
            proseCursor += 1;
        }
        const { headerLines, bodyLines: rawBodyLines, hasSeparator } = splitRunIntoTable(run);
        if (!hasSeparator || headerLines.length === 0 || rawBodyLines.length < 2) continue;
        let labels = mergeHeaderLines(headerLines);
        let bodyLines = rawBodyLines.slice();
        let consumedHeaderLines = headerLines.slice();

        // Continuation page where mistral-ocr put `| --- |` under the first
        // DATA row (e.g. `| 16. | Stan u zgradi... | 957.770,06 |`): do not
        // eat row 16 as column headers; treat it as a body row instead.
        const firstRowIsData = headerLines.length === 1 && looksLikeDataRow(splitPipeCells(headerLines[0].text));
        if (firstRowIsData) {
            bodyLines = [headerLines[0], ...bodyLines];
            consumedHeaderLines = [];
            labels = new Array(splitPipeCells(headerLines[0].text).length).fill('');
        } else {
            // Merge a second header band emitted right AFTER the separator
            // (e.g. `| | konto | Opis | dupuje | potražuje | ... |` or
            // `| | | | jutro | čhv | m2 | |`) into labels.
            if (bodyLines.length >= 2) {
                const firstBodyCells = splitPipeCells(bodyLines[0].text);
                if (isEmbeddedHeaderRow(firstBodyCells) || isSpannedSubHeaderRow(labels, firstBodyCells)) {
                    labels = mergeSubHeaderCells(labels, firstBodyCells);
                    consumedHeaderLines.push(bodyLines[0]);
                    bodyLines = bodyLines.slice(1);
                }
            }
            // Banner-as-header table (e.g. Coast d.o.o. or Tenant d.o.o. where
            // row 0 is a title/date banner like `STANJE DOSPJELIH OBVEZA NA DAN: | 17.5.2021`
            // and `| Valuta | | EUR | | HRK |` appears a few lines down): promote
            // the embedded header row to labels.
            const nonEmptyHeaderCount = labels.filter((l) => l.trim() !== '').length;
            const looksLikeBannerHeader = nonEmptyHeaderCount <= 1
                || (nonEmptyHeaderCount <= 2 && labels.some((l) => DATE_CELL_RE.test(l)));
            if (looksLikeBannerHeader) {
                const embeddedIdx = bodyLines.slice(0, 6).findIndex((l) => isEmbeddedHeaderRow(splitPipeCells(l.text)));
                if (embeddedIdx >= 0) {
                    labels = splitPipeCells(bodyLines[embeddedIdx].text);
                    consumedHeaderLines.push(...bodyLines.slice(0, embeddedIdx + 1));
                    bodyLines = bodyLines.slice(embeddedIdx + 1);
                }
            }
        }

        const columnCount = Math.max(labels.length, ...bodyLines.map((line) => splitPipeCells(line.text).length));
        if (columnCount < 2 || bodyLines.length === 0) continue;

        // Carried-over header: same column count as the previous block and only
        // blank/image/page-number lines between the runs → continuation of that table.
        let block = null;
        const previous = blockOrder.at(-1) ? blockMap.get(blockOrder.at(-1)) : null;
        if (previous && previous.columnCount === columnCount) {
            const gapLines = lines.slice(previous.endLine + 1, run.startLine);
            if (gapLines.every((line) => isPageNoiseLine(line.text))) {
                block = previous;
                block.headerContext = contextBefore(lines, run.startLine) || block.headerContext;
                if (firstRowIsData) labels = block.labels;
            }
        }
        if (!block) {
            autoIndex += 1;
            const tableNumber = lastRoman || `MD-${autoIndex}`;
            const rawContext = contextBefore(lines, run.startLine);
            const bannerContext = consumedHeaderLines
                .slice(0, Math.max(0, consumedHeaderLines.length - 1))
                .map((l) => splitPipeCells(l.text).filter(Boolean).join(' '))
                .filter(Boolean)
                .join(' | ');
            const headerContext = [rawContext, bannerContext].filter(Boolean).join(' | ').slice(-CONTEXT_CHARS);
            const sampleCells = bodyLines.slice(0, 5).map((line) => splitPipeCells(line.text)[0] || '');
            const tableKind = classifyTableKind(labels, headerContext, { sampleCells });
            block = {
                tableNumber,
                tableKind,
                columnCount,
                labels,
                headerContext,
                rows: [],
                candidateCount: 0,
                alignedCount: 0,
                ranges: [],
                pages: new Set(),
                startLine: run.startLine,
                endLine: run.endLine,
                pageSegments: [],
            };
            blockMap.set(block.tableNumber + ':' + block.startLine, block);
            blockOrder.push(block.tableNumber + ':' + block.startLine);
        }
        block.endLine = run.endLine;

        let pendingRow = null;
        for (const line of bodyLines) {
            const cells = splitPipeCells(line.text);
            if (cells.length > 1 && cells.every((cell) => SEPARATOR_CELL_RE.test(cell))) continue;
            const aligned = Math.abs(cells.length - columnCount) <= 1;
            block.candidateCount += 1;
            if (aligned) block.alignedCount += 1;
            const firstCell = (cells[0] || '').trim();
            const nonEmpty = cells.filter((cell) => cell.trim() !== '');
            const hasDigits = cells.some((cell) => /\d/.test(cell));
            // Sub-header echo after the separator (e.g. "Iznos plade | Iznos
            // otpremnine" second band): no leading ordinal, no digits at all.
            if (firstCell === '' && !hasDigits && nonEmpty.length >= 1 && !pendingRow) continue;
            // Wrapped/continued row: empty leading cell, no ordinal, no OIB,
            // NOT a UKUPNO/total row, and sparse — continuation of the previous
            // row's content, never a split row.
            const looksLikeTotal = /\b(?:ukupno|sveukupno|saldo)\b/i.test(line.text);
            const isContinuation = firstCell === '' && !ORDINAL_RE.test(firstCell)
                && !looksLikeTotal
                && !cells.some((cell) => /^\d{9,11}$/.test(cell.trim()))
                && pendingRow && nonEmpty.length <= Math.max(1, Math.ceil(columnCount / 2));
            if (isContinuation) {
                pendingRow.cells = pendingRow.cells.map((cell, index) => {
                    const extra = (cells[index] || '').trim();
                    return extra ? { ...cell, value: `${cell.value} ${extra}`.trim() } : cell;
                });
                const mergedName = nameFromCells(pendingRow.cells.map((cell) => cell.value), block.labels, pendingRow.rbr ? `${pendingRow.rbr}.` : '');
                if (mergedName) {
                    pendingRow.creditor = mergedName;
                    pendingRow.description = mergedName;
                }
                pendingRow.quote = `${pendingRow.quote} ${String(line.text || '').trim().replace(/\s+/g, ' ')}`.trim();
                pendingRow.sourceEndIndex = line.endIndex;
                continue;
            }
            const pageNumber = pageNumberForOffset(pages, line.startIndex);
            const rowKind = classifyRowKind(firstCell, line.text);
            const row = rowFromCells({
                cells,
                labels: block.labels.length === columnCount ? block.labels : labels,
                headerContext: block.headerContext,
                tableNumber: block.tableNumber,
                tableKind: block.tableKind,
                line,
                pageNumber,
                rowKind,
            });
            if (row.creditor || row.amountHrk !== null || row.amountEur !== null || row.cells.length >= 2 || row.oib) {
                block.rows.push(row);
                pendingRow = row;
            } else {
                pendingRow = null;
            }
            block.pages.add(pageNumber);
            block.ranges.push({ startIndex: line.startIndex, endIndex: line.endIndex });
        }
        if (consumedHeaderLines.length) {
            for (const headerLine of consumedHeaderLines) {
                block.ranges.push({ startIndex: headerLine.startIndex, endIndex: headerLine.endIndex });
            }
        }
    }

    const tableBlocks = [];
    const parsedRows = [];
    const fallbackBlocks = [];
    const removedRanges = [];
    for (const key of blockOrder) {
        const block = blockMap.get(key);
        const alignment = block.candidateCount ? block.alignedCount / block.candidateCount : 0;
        const fallback = alignment < ALIGNMENT_FALLBACK_THRESHOLD;
        const tableRows = fallback ? [] : block.rows;
        if (fallback) {
            fallbackBlocks.push({
                tableNumber: block.tableNumber,
                tableKind: block.tableKind,
                pages: [...block.pages],
                headerContext: block.headerContext,
                alignment,
            });
        } else {
            parsedRows.push(...tableRows);
            removedRanges.push(...block.ranges);
        }
        // pageSegments per page so buildRowAlignedText can splice row-aligned
        // text back at the right offsets.
        const segmentsByPage = new Map();
        for (const row of fallback ? [] : block.rows) {
            const list = segmentsByPage.get(row.pageNumber) || { pageNumber: row.pageNumber, startIndex: row.sourceStartIndex, endIndex: row.sourceEndIndex };
            list.startIndex = Math.min(list.startIndex, row.sourceStartIndex);
            list.endIndex = Math.max(list.endIndex, row.sourceEndIndex);
            segmentsByPage.set(row.pageNumber, list);
        }
        tableBlocks.push({
            tableNumber: block.tableNumber,
            tableKind: block.tableKind,
            pages: [...block.pages],
            candidateRows: block.candidateCount,
            alignedRows: block.alignedCount,
            alignment,
            fallback,
            headerContext: block.headerContext,
            rowCount: tableRows.length,
            tableRows,
            pageSegments: fallback ? [] : [...segmentsByPage.values()],
        });
    }

    const normalized = buildRowAlignedText(source, pages, tableBlocks);
    const propertyFlow = [];
    for (const block of tableBlocks) {
        if (block.tableNumber !== 'I' || block.fallback || !/unovcenja/i.test(normalizeText(block.headerContext))) continue;
        for (const row of block.tableRows) {
            if (row.rowKind !== 'line_item' || row.oib) continue;
            const amountCell = row.cells.find((cell) => /iznos/i.test(normalizeText(cell.header)));
            if (!amountCell) continue;
            const rawAmounts = amountCell.value.match(/\d{1,3}(?:\.\d{3})*(?:,\d{1,2})/g) || [];
            if (!rawAmounts.length) continue;
            const value = numberValue(rawAmounts.at(-1));
            if (!Number.isFinite(value)) continue;
            propertyFlow.push({
                description: row.description,
                assetType: 'nekretnina',
                value,
                currency: rawAmounts.length > 1 || /eur/i.test(amountCell.header) ? 'EUR' : 'HRK',
                quote: row.quote,
                tableKind: block.tableKind,
                authorityLevel: 'operative',
            });
        }
    }
    const proceduralEvents = [];
    for (const block of tableBlocks) {
        if (!['II', 'III'].includes(block.tableNumber) || block.fallback) continue;
        for (const row of block.tableRows) {
            if (row.rowKind !== 'line_item' || !row.quote) continue;
            const status = normalizeText(row.cells.map((cell) => cell.value).join(' ') + ` ${row.quote}`);
            let outcome = 'unknown';
            if (/\bpotvrd(?:uje|ena|io)/.test(status)) outcome = 'upheld';
            else if (/\bukinut(?:a|o|i)?\b/.test(status)) outcome = 'overturned';
            else if (/\bpreinac(?:uje|ena|io)\b/.test(status)) outcome = 'modified';
            else if (/\busvoj(?:ena|en|io|e|a)?\b/.test(status)) outcome = 'granted';
            else if (/\bodbac(?:uje|ena|en|io|e)?\b/.test(status)) outcome = 'dismissed';
            else if (/\bodb(?:ija|ijena|ijen|io|ijeno)\b/.test(status)) outcome = 'rejected';
            proceduralEvents.push({
                eventType: 'other',
                outcome,
                finalityStated: 'unknown',
                description: `TABELA ${block.tableNumber}: ${String(row.description || row.quote).slice(0, 220)}`,
                quote: row.quote,
                authorityLevel: 'operative',
            });
        }
    }
    const llm = buildLlmText(source, pages, removedRanges);
    return {
        tableBlocks,
        tableRows: parsedRows,
        propertyFlow,
        proceduralEvents,
        fallbackBlocks,
        structuredRanges: mergeRanges(removedRanges),
        llmText: llm.text,
        llmPageRanges: llm.pageRanges,
        sourcePageRanges: pages,
        pageRanges: normalized.pageRanges,
        normalizedText: normalized.text,
        retrievalSections: normalized.retrievalSections,
        deterministicRowCount: parsedRows.filter((row) => row.rowKind === 'line_item').length,
        totalRowCount: parsedRows.filter((row) => row.rowKind !== 'line_item').length,
    };
}

function hasMarkdownPipeTables(text) {
    const value = String(text || '');
    if (!PIPE_LINE_RE.test(value)) {
        // multiline check
        if (!/^[ \t]*\|/m.test(value)) return false;
    }
    const pipeLines = (value.match(/^[ \t]*\|/gm) || []).length;
    const separatorLines = (value.match(/^[ \t]*\|?[\s:|-]*-{2,}[\s:|-]*\|?[ \t]*$/gm) || []).length;
    return pipeLines >= MIN_PIPE_LINES && separatorLines >= 1;
}

module.exports = { parseMarkdownTableBlocks, formatTableRow, hasMarkdownPipeTables, MIN_PIPE_LINES };
