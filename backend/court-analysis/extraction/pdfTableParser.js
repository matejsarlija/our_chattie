'use strict';
const { validateOib } = require('../utils/oibValidator');
const { classifyTableKind } = require('./tableKind');

const ROMAN_TABLE = /\bTABELA\s+(IV|III|II|I)\b/i;
const SCHEDULE_HEADING_RE = /\b(?:tablic[ae]|tabel[ae])\s+ispitanih\s+tra[zž]bina|\bdioben[ia]\s+popis|\bdiobn[ia]\s+popis|\bpopis\s+(?:vjerovnika|tra[zž]bina)\b/i;
const HEADER_WORDS = /r\.?\s*br|redni|naziv|vjerov|oib|adresa|sjedi|iznos|utvr|namiren|isplat|kn\b|hrk|eur|dugotraj|imovin|zk\b|kupac|kupovn|tuž|tuz|sud|status|predmet|napomena|pravo|traž|traz|opis|nekretn|ukupno/i;
const ORDINAL = /^\d{1,3}[.)]?$/;
const TOTAL_WORDS = /\b(ukupno|sveukupno)\b/i;

function normalizeText(value) {
    return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

function clusterLines(spans) {
    const sorted = spans.slice().sort((a, b) => a.y - b.y || a.x - b.x);
    const lines = [];
    for (const span of sorted) {
        let line = lines.at(-1);
        if (!line || Math.abs(line.y - span.y) > 2.2) {
            line = { y: span.y, spans: [] };
            lines.push(line);
        }
        line.spans.push(span);
        line.y = line.spans.reduce((sum, item) => sum + item.y, 0) / line.spans.length;
    }
    for (const line of lines) {
        line.spans.sort((a, b) => a.x - b.x);
        line.text = line.spans.map((span) => span.text.trim()).filter(Boolean).join(' ');
    }
    return lines;
}
function isTotalLine(line) {
    const first = line.spans[0]?.text.trim() || '';
    return /^(?:ukupno|sveukupno|ukupan|ukupni)\b/i.test(first)
        || /^ukup(?:an|ni)\s+tro[sš](?:ak|kov\w*)/i.test(line.text)
        || (/^(?:i{1,3}\.?\s*)?(?:viši|niži)\s+isplatni\s+red\b/i.test(line.text) && TOTAL_WORDS.test(line.text));
}

// Body-prose markers (case numbers like 599/2023, currency figures): such lines
// are never table header bands even when a single span matches a header word.
const PROSE_LINE_RE = /\d+\s*\/\s*\d{4}\b|\d+[.,]\d{2}\b/;

function detectHeaderBands(lines, firstRowY) {
    const headerLines = lines.filter((line) => line.y < firstRowY
        && line.text.length <= 200
        && !PROSE_LINE_RE.test(line.text)
        && line.spans.some((span) => HEADER_WORDS.test(span.text)))
        .slice(-7);
    const headerSpans = headerLines.flatMap((line) => line.spans)
        .filter((span) => HEADER_WORDS.test(span.text));
    const groups = [];
    for (const span of headerSpans.sort((a, b) => a.x - b.x)) {
        const center = span.x + Math.max(0, span.width || 0) / 2;
        let group = groups.at(-1);
        if (!group || center - group.maxX > 38) {
            group = { minX: center, maxX: center, centers: [], labels: [] };
            groups.push(group);
        }
        group.maxX = center;
        group.centers.push(center);
        group.labels.push(span.text.trim());
    }
    return {
        headerLines,
        headerSpans,
        bands: groups.map((group) => ({
            x: group.centers.reduce((sum, value) => sum + value, 0) / group.centers.length,
            label: group.labels.join(' '),
        })),
        context: headerLines.map((line) => line.text).join(' | ').slice(-1200),
    };
}

function numberValue(value) {
    const raw = String(value || '').replace(/[^\d,.-]/g, '');
    if (!raw || !/\d/.test(raw)) return null;
    const normalized = raw.includes(',')
        ? raw.replace(/\./g, '').replace(',', '.')
        : raw.replace(/\.(?=\d{3}(?:\D|$))/g, '');
    const parsed = Number(normalized);
    return Number.isFinite(parsed) ? parsed : null;
}

function textOffsetRange(spans, pageRange) {
    const indexes = spans.flatMap((span) => [span.startIndex, span.endIndex]).filter(Number.isFinite);
    if (!indexes.length) return null;
    return {
        startIndex: pageRange.startIndex + Math.min(...indexes),
        endIndex: pageRange.startIndex + Math.max(...indexes),
    };
}

function findColumn(bands, predicate) {
    return bands.find((band) => predicate(normalizeText(band.label))) || null;
}

function assignBand(span, bands, numberBand) {
    const value = span.text.trim();
    if (numberBand && span.x < 112 && ORDINAL.test(value)) return numberBand;
    if (/^\d{9,11}$/.test(value)) {
        return findColumn(bands, (label) => /\boib\b/.test(normalizeText(label))) || null;
    }
    if (/[A-Za-zÀ-ž]/.test(value) && span.x >= 55 && span.x < 175) {
        return findColumn(bands, (label) => /naziv|vjerov|dugotraj|imovin|opis|predmet|tuzitelj/.test(normalizeText(label)))
            || bands.find((band) => band.x > 60 && band.x < 170)
            || null;
    }
    if (!bands.length) return null;
    return bands.reduce((best, band) => Math.abs(span.x - band.x) < Math.abs(span.x - best.x) ? band : best, bands[0]);
}

function collectRowCells(spans, bands, numberBand) {
    const cells = new Map(bands.map((band) => [band, []]));
    for (const span of spans) {
        const band = assignBand(span, bands, numberBand);
        if (band) cells.get(band).push(span);
    }
    return cells;
}

function joinedCell(cells, band) {
    return band ? (cells.get(band) || []).slice().sort((a, b) => a.y - b.y || a.x - b.x)
        .map((span) => span.text.trim()).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim() : '';
}
function joinedNumericCell(cells, band) {
    if (!band) return '';
    const spans = (cells.get(band) || []).slice().sort((a, b) => a.y - b.y || a.x - b.x);
    const lines = [];
    for (const span of spans) {
        let line = lines.at(-1);
        if (!line || Math.abs(line.y - span.y) > 2.2) {
            line = { y: span.y, spans: [] };
            lines.push(line);
        }
        line.spans.push(span);
    }
    return lines.map((line) => {
        const parts = line.spans.sort((a, b) => a.x - b.x).map((span) => span.text.trim()).filter(Boolean);
        return parts.every((part) => /^[\d.,]+$/.test(part)) ? parts.join('') : parts.join(' ');
    }).filter(Boolean).join(' ');
}

function bandsForPage(lines, rowStarts, priorBands = []) {
    const detected = detectHeaderBands(lines, rowStarts[0]?.y ?? Infinity);
    if (detected.bands.length >= 2) return detected;
    return { ...detected, bands: priorBands, context: detected.context || '' };
}

// Extracts a payment-rank label ("ii visi isplatni red", "ii nizi isplatni red")
// from block/table header context while preserving viši vs. niži tier.
function isplatniRedFromContext(headerContext) {
    if (!headerContext) return null;
    const folded = normalizeText(headerContext);
    const term = /isplatn\w*\s+red\w*/i.exec(folded);
    if (!term) return null;
    const rawBefore = folded.slice(Math.max(0, term.index - 40), term.index).trim();
    const tierMatch = /(visi|nizi)\w*\s*$/i.exec(rawBefore);
    const tier = tierMatch ? tierMatch[1].toLowerCase() : null;
    const before = rawBefore
        .replace(/(visi\w*|nizi\w*)\s*$/i, '')
        .trim()
        .replace(/[^a-z0-9.]+$/, '')
        .trim();
    const ordinal = /([ivx]{1,4})\.?\s*$/.exec(before) || /(prvi|drugi|treci|cetvrti|peti)\w*$/.exec(before);
    if (!ordinal) return null;
    const ord = (ordinal[1] || ordinal[2]).trim();
    return [ord, tier, term[0]].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
}

function rowFromSpans({ spans, bands, headerContext, tableNumber, pageRange, pageNumber, rowKind = 'line_item' }) {
    const numberBand = bands.find((band) => /r\.?\s*br|redni|broj/i.test(normalizeText(band.label)))
        || bands.find((band) => band.x < 100) || null;
    const cells = collectRowCells(spans, bands, numberBand);
    const orderedBands = bands.slice().sort((a, b) => a.x - b.x);
    const indexSpan = spans.find((span) => span.x < 112 && ORDINAL.test(span.text.trim()));
    const rbr = indexSpan?.text.trim().replace(/[.)]$/, '') || null;
    const bandFor = (expression) => findColumn(bands, (label) => expression.test(normalizeText(label)));
    const oibBand = bandFor(/\boib\b/);
    const addressBand = bandFor(/adresa|sjediste/);
    const nameBand = bandFor(/naziv|vjerov|dugotraj|imovin|opis|predmet|tuzitelj|tuz(enik)?/)
        || orderedBands.find((band) => band !== numberBand && band !== oibBand && band !== addressBand);
    const name = spans.filter((span) => span.x >= 55 && span.x < 175 && /[A-Za-zÀ-ž]/.test(span.text))
        .sort((a, b) => a.y - b.y || a.x - b.x)
        .map((span) => span.text.trim()).join(' ').replace(/\s+/g, ' ').trim()
        || joinedCell(cells, nameBand);
    const oibText = oibBand
        ? (spans.find((span) => /^\d{9,11}$/.test(span.text.trim()))?.text.trim() || joinedCell(cells, oibBand))
        : '';
    const oibResult = validateOib(oibText);
    const oib = oibResult.oib;
    const address = joinedCell(cells, addressBand) || null;
    const numericCellValue = (include, exclude = null) => {
        const band = orderedBands.find((candidate) => {
            const label = normalizeText(candidate.label);
            return include.test(label) && (!exclude || !exclude.test(label));
        });
        return numberValue(joinedNumericCell(cells, band));
    };
    const amountHrk = numericCellValue(/\bkn\b|hrk/);
    const amountEur = numericCellValue(/\beur\b/, /namiren/);
    const paidEur = numericCellValue(/namiren/);
    // Payment rank: dedicated "Isplatni red" column when present, else the
    // TABELA heading in the block header context (e.g. "II. viši isplatni red").
    const isplatniBand = bandFor(/isplatn\w*\s*red|red\w*\s*isplatn|isplatnog\s*reda/);
    const isplatniCell = isplatniBand ? joinedCell(cells, isplatniBand).trim() : '';
    let isplatniRed = null;
    if (isplatniCell && /(?:\d|[ivx]{1,4}\.?$|prvi|drugi|treci|cetvrti|peti)/i.test(isplatniCell)) {
        isplatniRed = isplatniCell;
    }
    if (!isplatniRed) isplatniRed = isplatniRedFromContext(headerContext);
    // Contested amount from the "osporeno" column, when the table has one.
    const contestedBand = bandFor(/osporen/);
    const contestedEur = contestedBand ? numberValue(joinedNumericCell(cells, contestedBand)) : null;
    const rowText = spans.slice().sort((a, b) => a.y - b.y || a.x - b.x)
        .map((span) => span.text.trim()).filter(Boolean).join(' ').replace(/\s+/g, ' ');
    const source = textOffsetRange(spans, pageRange);
    return {
        tableNumber,
        rowKind,
        pageNumber,
        rbr,
        creditor: name || null,
        description: name || rowText,
        oibInvalid: oibResult.oibInvalid,
        oib,
        address,
        amountHrk,
        amountEur,
        establishedHrk: amountHrk,
        establishedEur: amountEur,
        paidEur,
        isplatniRed,
        contestedEur,
        cells: orderedBands.map((band) => ({ header: band.label, value: joinedNumericCell(cells, band) })).filter((cell) => cell.value),
        headerContext,
        quote: source ? null : rowText,
        sourceStartIndex: source?.startIndex ?? null,
        sourceEndIndex: source?.endIndex ?? null,
        _sourceSpans: spans,
    };
}

function repairWrappedNumericCells(rows) {
    if (!rows.some((row) => row.oib || row.oibInvalid)) return;
    const definitions = [
        { field: 'amountHrk', matches: (header) => /\bkn\b|hrk/.test(normalizeText(header)) },
        { field: 'amountEur', matches: (header) => /\beur\b/.test(normalizeText(header)) && !/namiren/.test(normalizeText(header)) },
        { field: 'paidEur', matches: (header) => /namiren/.test(normalizeText(header)) },
    ];
    for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index];
        for (const definition of definitions) {
            const cell = row.cells.find((candidate) => definition.matches(candidate.header));
            const values = String(cell?.value || '').trim().split(/\s+/).map(numberValue).filter(Number.isFinite);
            if (values.length < 2) continue;
            const firstIndex = index - values.length + 1;
            if (firstIndex < 0) continue;
            const targets = rows.slice(firstIndex, index + 1);
            const firstOrdinal = Number(targets[0]?.rbr);
            if (targets.length !== values.length
                || targets.some((target, offset) => Number(target.rbr) !== firstOrdinal + offset || target[definition.field] !== null)) continue;
            targets.forEach((target, offset) => {
                target[definition.field] = values[offset];
                if (definition.field === 'amountHrk') target.establishedHrk = values[offset];
                if (definition.field === 'amountEur') target.establishedEur = values[offset];
                const targetCell = target.cells.find((candidate) => normalizeText(candidate.header) === normalizeText(cell.header));
                if (targetCell) targetCell.value = String(values[offset]);
                else target.cells.push({ header: cell.header, value: String(values[offset]) });
            });
        }
    }
}

function parsePage(page, pageRange, tableNumber, priorBands) {
    const lines = clusterLines(page.spans || []);
    const rowStarts = [];
    for (const line of lines) {
        const ordinal = line.spans.find((span) => span.x < 112 && ORDINAL.test(span.text.trim()));
        if (ordinal) rowStarts.push({ line, ordinal, y: line.y });
    }
    const header = bandsForPage(lines, rowStarts, priorBands);
    if (rowStarts.length === 0 || header.bands.length < 2) {
        return { rows: [], totalRows: [], candidateCount: 0, alignedCount: 0, bands: header.bands, headerContext: header.context, headerSpans: header.headerSpans };
    }
    const rows = [];
    let alignedCount = 0;
    for (let index = 0; index < rowStarts.length; index += 1) {
        const current = rowStarts[index];
        const previousY = rowStarts[index - 1]?.y;
        const nextY = rowStarts[index + 1]?.y;
        const lowY = Number.isFinite(previousY) ? (previousY + current.y) / 2 : current.y - 12;
        const followingTotal = Number.isFinite(nextY) ? null : lines.find((line) => line.y > current.y && isTotalLine(line));
        const highY = Number.isFinite(nextY) ? (current.y + nextY) / 2
            : (followingTotal ? (current.y + followingTotal.y) / 2 : current.y + 24);
        const rowSpans = page.spans.filter((span) => span.y >= lowY && span.y < highY);
        const distinctBands = new Set(rowSpans.map((span) => assignBand(span, header.bands, null)).filter(Boolean));
        if (distinctBands.size >= 2) alignedCount += 1;
        if (rowSpans.reduce((length, span) => length + span.text.length, 0) > 650) continue;
        const row = rowFromSpans({ spans: rowSpans, bands: header.bands, headerContext: header.context, tableNumber, pageRange, pageNumber: pageRange.pageNumber });
        row.rbr = current.ordinal.text.trim().replace(/[.)]$/, '');
        if (row.creditor || row.amountHrk !== null || row.amountEur !== null || row.cells.length >= 2) rows.push(row);
    }
    repairWrappedNumericCells(rows);
    const totalRows = [];
    for (const line of lines) {
        if (!isTotalLine(line)) continue;
        const totalSpans = page.spans.filter((span) => Math.abs(span.y - line.y) <= 9);
        const totalRow = rowFromSpans({
            spans: totalSpans, bands: header.bands, headerContext: header.context,
            tableNumber,
            pageRange,
            pageNumber: pageRange.pageNumber,
            rowKind: /sveukupno/i.test(line.text) || !/\b(?:isplatni red|vi[šs]i red|ni[žz]i red)\b/i.test(line.text) ? 'total' : 'subtotal',
        });
        totalRow.description = line.text.trim();
        totalRow.creditor = null;
        if (totalRow.amountHrk !== null || totalRow.amountEur !== null || totalRow.paidEur !== null) totalRows.push(totalRow);
    }
    return {
        rows, totalRows, candidateCount: rowStarts.length, alignedCount,
        bands: header.bands, headerContext: header.context, headerSpans: header.headerSpans,
    };
}

function mergeRanges(ranges) {
    const sorted = ranges.filter(Boolean).sort((a, b) => a.startIndex - b.startIndex);
    const merged = [];
    for (const range of sorted) {
        const last = merged.at(-1);
        if (last && range.startIndex <= last.endIndex) last.endIndex = Math.max(last.endIndex, range.endIndex);
        else merged.push({ ...range });
    }
    return merged;
}

function buildLlmText(text, pageRanges, removedRanges) {
    const rangesByPage = new Map();
    for (const range of mergeRanges(removedRanges)) {
        for (const pageRange of pageRanges) {
            const startIndex = Math.max(range.startIndex, pageRange.startIndex);
            const endIndex = Math.min(range.endIndex, pageRange.endIndex);
            if (startIndex >= endIndex) continue;
            const pageRemoved = rangesByPage.get(pageRange.pageNumber) || [];
            pageRemoved.push({ startIndex: startIndex - pageRange.startIndex, endIndex: endIndex - pageRange.startIndex });
            rangesByPage.set(pageRange.pageNumber, pageRemoved);
        }
    }
    const parts = [];
    const llmPageRanges = [];
    for (const pageRange of pageRanges) {
        const pageText = text.slice(pageRange.startIndex, pageRange.endIndex);
        let cursor = 0;
        const fragments = [];
        for (const range of mergeRanges(rangesByPage.get(pageRange.pageNumber) || [])) {
            if (range.startIndex > cursor) fragments.push(pageText.slice(cursor, range.startIndex));
            cursor = Math.max(cursor, range.endIndex);
        }
        if (cursor < pageText.length) fragments.push(pageText.slice(cursor));
        const value = fragments.join(' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
        if (!value) continue;
        const startIndex = parts.length ? parts.join('\n\n').length + 2 : 0;
        parts.push(value);
        llmPageRanges.push({ pageNumber: pageRange.pageNumber, startIndex, endIndex: startIndex + value.length });
    }
    return { text: parts.join('\n\n'), pageRanges: llmPageRanges };
}

function isOrdinalCell(cell, rbr) {
    const header = normalizeText(cell?.header || '');
    if (/^(?:r\.?\s*br\.?|redni\s+broj|rb\.?)$/.test(header)) return true;
    const raw = String(cell?.value || '').replace(/\s+/g, ' ').trim();
    if (!raw || !rbr) return false;
    return raw === String(rbr) || raw === `${rbr}.` || raw === `${rbr})`;
}

function formatTableRow(row) {
    const values = (Array.isArray(row.cells) ? row.cells : [])
        .filter((cell) => !isOrdinalCell(cell, row.rbr))
        .map((cell) => String(cell?.value || '').replace(/\s+/g, ' ').trim())
        .filter(Boolean);
    const hasValue = (value) => value && values.some((candidate) => normalizeText(candidate).includes(normalizeText(value)));
    if (row.creditor && row.creditor.length <= 120 && !hasValue(row.creditor)) values.unshift(row.creditor);
    if (row.address && !hasValue(row.address)) values.push(row.address);
    if (row.oib && !hasValue(row.oib)) values.push(`OIB: ${row.oib}`);
    if (row.oibInvalid && !hasValue(row.oibInvalid)) values.push(`OIB nevaljan: ${row.oibInvalid}`);
    const rowLabel = row.rbr ? `R.br.: ${row.rbr}` : `Vrsta retka: ${row.rowKind}`;
    return [rowLabel, ...values].join(' | ');
}

function tableHeaderLine(block, rows) {
    const labels = [...new Set((rows[0]?.cells || [])
        .map((cell) => String(cell?.header || '').replace(/\s+/g, ' ').trim())
        .filter((label) => label && label.length <= 60))];
    return `[[TABLE ${block.tableNumber}]]${labels.length ? ` headers: ${labels.join(' | ')}` : ''}`;
}

function groupTableRows(rows, maxRows = 20) {
    if (!rows.length) return [];
    const groupCount = Math.max(Math.ceil(rows.length / maxRows), Math.floor(rows.length / 15));
    const baseSize = Math.floor(rows.length / groupCount);
    const remainder = rows.length % groupCount;
    const groups = [];
    let cursor = 0;
    for (let index = 0; index < groupCount; index += 1) {
        const size = baseSize + (index < remainder ? 1 : 0);
        groups.push(rows.slice(cursor, cursor + size));
        cursor += size;
    }
    return groups;
}

function buildRowAlignedText(text, pageRanges, tableBlocks) {
    const parsedBlocks = tableBlocks.filter((block) => !block.fallback && block.tableRows.length);
    const replacementsByPage = new Map();
    for (const block of parsedBlocks) {
        const firstPageNumber = block.pageSegments[0]?.pageNumber;
        for (const pageSegment of block.pageSegments) {
            const replacements = replacementsByPage.get(pageSegment.pageNumber) || [];
            replacements.push({
                ...pageSegment,
                block,
                insertBlock: pageSegment.pageNumber === firstPageNumber && pageSegment === block.pageSegments[0],
            });
            replacementsByPage.set(pageSegment.pageNumber, replacements);
        }
    }

    const pieces = [];
    const normalizedPageRanges = [];
    const retrievalSections = [];
    let length = 0;
    const append = (value, pageNumber, separator = '\n\n') => {
        if (!value) return null;
        if (pieces.length && separator) {
            pieces.push(separator);
            length += separator.length;
        }
        const startIndex = length;
        pieces.push(value);
        length += value.length;
        if (Number.isFinite(pageNumber)) normalizedPageRanges.push({ pageNumber, startIndex, endIndex: length });
        return { startIndex, endIndex: length };
    };

    const appendBlock = (block) => {
        const rows = block.tableRows.slice().sort((a, b) => a.sourceStartIndex - b.sourceStartIndex);
        const groups = groupTableRows(rows);
        for (const group of groups) {
            const header = tableHeaderLine(block, group);
            const firstPage = group[0]?.pageNumber;
            const headerRange = append(header, firstPage);
            let lastRange = headerRange;
            for (const row of group) {
                row.quote = formatTableRow(row);
                const rowRange = append(row.quote, row.pageNumber, '\n');
                row.sourceStartIndex = rowRange.startIndex;
                row.sourceEndIndex = rowRange.endIndex;
                lastRange = rowRange;
            }
            retrievalSections.push({
                tableNumber: block.tableNumber,
                tableKind: block.tableKind || 'unknown',
                rowCount: group.length,
                startIndex: headerRange.startIndex,
                endIndex: lastRange.endIndex,
            });
        }
    };

    for (const pageRange of pageRanges) {
        const replacements = (replacementsByPage.get(pageRange.pageNumber) || [])
            .slice().sort((a, b) => a.startIndex - b.startIndex);
        let cursor = pageRange.startIndex;
        for (const replacement of replacements) {
            const startIndex = Math.max(cursor, replacement.startIndex);
            const endIndex = Math.min(pageRange.endIndex, replacement.endIndex);
            if (startIndex > cursor) append(text.slice(cursor, startIndex), pageRange.pageNumber);
            if (replacement.insertBlock) appendBlock(replacement.block);
            cursor = Math.max(cursor, endIndex);
        }
        if (cursor < pageRange.endIndex) append(text.slice(cursor, pageRange.endIndex), pageRange.pageNumber);
    }
    return { text: pieces.join(''), pageRanges: normalizedPageRanges, retrievalSections };
}

function hasCreditorScheduleHeader(bands = []) {
    if (!Array.isArray(bands) || bands.length < 3) return false;
    const labels = bands.map((b) => normalizeText(b?.label || ''));
    const hasCreditorOrOib = labels.some((l) => /naziv|vjerov|\boib\b/.test(l));
    const hasAmountOrCurrency = labels.some((l) => /\b(?:eur|hrk|kn)\b|iznos|utvr|namiren|osporen|prijav/.test(l));
    return hasCreditorOrOib && hasAmountOrCurrency;
}

function parsePdfTableBlocks({ text = '', pageRanges = [], pageSpans = [] } = {}) {
    const pages = new Map(pageSpans.map((page) => [page.pageNumber, page]));
    const blockMap = new Map();
    let activeTable = null;
    let previousBands = [];
    let previousContext = '';
    for (const pageRange of pageRanges) {
        const page = pages.get(pageRange.pageNumber);
        const pageText = text.slice(pageRange.startIndex, pageRange.endIndex);
        const marker = pageText.match(ROMAN_TABLE);
        let preParsed = null;
        if (marker) {
            activeTable = marker[1].toUpperCase();
            previousBands = [];
            previousContext = '';
        } else if (!activeTable) {
            if (SCHEDULE_HEADING_RE.test(pageText)) {
                activeTable = 'SCHEDULE';
                previousBands = [];
                previousContext = '';
            } else if (page && page.spans.length > 0) {
                const probe = parsePage(page, pageRange, 'SCHEDULE', previousBands);
                if (hasCreditorScheduleHeader(probe.bands) && probe.candidateCount >= 2) {
                    activeTable = 'SCHEDULE';
                    preParsed = probe;
                }
            }
        }
        if (!activeTable) continue;
        if (!page || page.spans.length === 0) continue;
        const result = preParsed || parsePage(page, pageRange, activeTable, previousBands);
        if (result.bands.length >= 2) {
            previousBands = result.bands;
            previousContext = result.headerContext || previousContext;
        }
        if (!result.candidateCount) continue;
        const block = blockMap.get(activeTable) || {
            tableNumber: activeTable,
            candidateCount: 0,
            alignedCount: 0,
            rows: [],
            totalRows: [],
            pages: [],
            headerContext: '',
            ranges: [],
            fallbackPages: [],
            pageSegments: [],
        };
        block.candidateCount += result.candidateCount;
        block.alignedCount += result.alignedCount;
        block.pages.push(pageRange.pageNumber);
        block.headerContext = result.headerContext || previousContext || block.headerContext;
        const pageRows = [...result.rows, ...result.totalRows];
        block.rows.push(...pageRows);
        const rangeSpans = page.spans.filter((span) => result.rows.some((row) => row._sourceSpans.includes(span))
            || result.totalRows.some((row) => row._sourceSpans.includes(span)));
        const rowRange = textOffsetRange(rangeSpans, pageRange);
        const headerRange = textOffsetRange(result.headerSpans || [], pageRange);
        if (rowRange) block.ranges.push(rowRange);
        if (headerRange) block.ranges.push(headerRange);
        const pageRangesOnTable = [rowRange, headerRange].filter(Boolean);
        if (pageRangesOnTable.length) {
            block.pageSegments.push({
                pageNumber: pageRange.pageNumber,
                startIndex: Math.min(...pageRangesOnTable.map((range) => range.startIndex)),
                endIndex: Math.max(...pageRangesOnTable.map((range) => range.endIndex)),
            });
        }
        blockMap.set(activeTable, block);
    }

    const tableBlocks = [];
    const parsedRows = [];
    const fallbackBlocks = [];
    const removedRanges = [];
    for (const block of blockMap.values()) {
        const alignment = block.candidateCount ? block.alignedCount / block.candidateCount : 0;
        const fallback = alignment < 0.7;
        const blockLabels = [...new Set(block.rows.flatMap((row) => (row.cells || []).map((cell) => String(cell?.header || '').trim())).filter(Boolean))];
        const tableKind = classifyTableKind(blockLabels, block.headerContext || '', {
            sampleCells: block.rows.slice(0, 5).map((row) => String(row.cells?.[0]?.value || row.rbr || '')),
        });
        const tableRows = fallback ? [] : block.rows.map((row) => {
            const { _sourceSpans, ...publicRow } = row;
            publicRow.tableKind = tableKind;
            if (Number.isFinite(row.sourceStartIndex) && Number.isFinite(row.sourceEndIndex)) {
                publicRow.quote = text.slice(row.sourceStartIndex, row.sourceEndIndex).trim();
            }
            return publicRow;
        });
        if (fallback) {
            fallbackBlocks.push({ tableNumber: block.tableNumber, pages: block.pages, headerContext: block.headerContext, alignment });
        } else {
            parsedRows.push(...tableRows);
            removedRanges.push(...block.ranges);
        }
        tableBlocks.push({
            tableNumber: block.tableNumber,
            tableKind,
            pages: [...new Set(block.pages)],
            candidateRows: block.candidateCount,
            alignedRows: block.alignedCount,
            alignment,
            fallback,
            headerContext: block.headerContext,
            rowCount: fallback ? 0 : tableRows.length,
            tableRows,
            pageSegments: fallback ? [] : block.pageSegments,
        });
    }
    const normalized = buildRowAlignedText(text, pageRanges, tableBlocks);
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
            });
        }
    }
    const llm = buildLlmText(text, pageRanges, removedRanges);
    return {
        tableBlocks,
        tableRows: parsedRows,
        propertyFlow,
        proceduralEvents,
        fallbackBlocks,
        structuredRanges: mergeRanges(removedRanges),
        llmText: llm.text,
        llmPageRanges: llm.pageRanges,
        sourcePageRanges: pageRanges,
        pageRanges: normalized.pageRanges,
        normalizedText: normalized.text,
        retrievalSections: normalized.retrievalSections,
        deterministicRowCount: parsedRows.filter((row) => row.rowKind === 'line_item').length,
        totalRowCount: parsedRows.filter((row) => row.rowKind !== 'line_item').length,
    };
}

module.exports = {
    parsePdfTableBlocks,
    formatTableRow,
    // Shared building blocks reused by markdownTableParser.js so OCR pipe
    // tables produce the exact same output contract as digital (x,y) tables.
    normalizeText,
    numberValue,
    mergeRanges,
    buildLlmText,
    buildRowAlignedText,
    groupTableRows,
    tableHeaderLine,
    isplatniRedFromContext,
    isTotalLine,
    TOTAL_WORDS,
    hasCreditorScheduleHeader,
};
