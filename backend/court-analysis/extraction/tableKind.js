'use strict';

// Deterministic table classification shared by pdfTableParser.js (digital
// (x,y) spans) and markdownTableParser.js (mistral-ocr pipe tables). Pure $0
// heuristics over normalized column labels + surrounding heading context —
// never an LLM call. Composite PDFs (Završni račun.pdf, kerum.pdf) carry
// several table kinds side by side; misreading a balance_sheet_gl / pnl_rdg
// table as a bankruptcy creditor schedule pollutes the creditor digest.

const TABLE_KINDS = Object.freeze([
    'creditor_schedule',
    'distribution_list',
    'asset_sales',
    'estate_costs',
    'balance_sheet_gl',
    'pnl_rdg',
    'valuation',
    'bank_statement',
    'unknown',
]);

function fold(value) {
    return String(value || '')
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase();
}
// fold() strips combining diacritics via the U+0300–U+036F range.

// 4-digit GL account headers ("konto", "0120", "grupa 01", "sintetika").
function looksLikeGlAccountCell(cell) {
    return /^\d{3,5}[a-z]?$/.test(String(cell || '').trim());
}

/**
 * @param {string[]} labels - normalized column header labels of the table.
 * @param {string} context - heading/prose context immediately around the table
 *   (e.g. "Prvi viši isplatni red", "Bruto bilanca", "Račun dobiti i gubitka").
 * @param {object} [options] - { sampleCells: string[] } first body-row cells.
 * @returns {string} one of TABLE_KINDS.
 */
function classifyTableKind(labels = [], context = '', options = {}) {
    const labelText = labels.map((label) => fold(label)).join(' | ');
    const ctx = fold(context || '');
    const samples = (options.sampleCells || []).map((cell) => fold(cell));
    const haystack = `${ctx} || ${labelText}`;

    const hasOibColumn = /\boib\b/.test(labelText) || /(^|\|)\s*oib/.test(labelText);
    const hasCreditorColumn = /vjerov|naziv|ime i prezime|tvrtka|dugotraj|duznik/.test(labelText);
    const hasClaimAmountColumn = /iznos\s+(?:prijavljene|priznate|osporene|utvrdene)?\s*trazbine|prijavljene trazbine|priznate trazbine/.test(labelText)
        || /osporen/.test(labelText)
        || /radni\s+broj\s+prijavljene/.test(labelText);
    const sampleText = samples.join(' | ');

    if (
        /tablic[ae]\s+(?:prijavljenih|ispitanih)\s+trazbina|dioben[ia]\s+popis|popis\s+vjerovnika|popis\s+trazbina|tablica\s+ispitanih|iznosi\s+trazbina|stanje\s+dospjelih\s+obveza/.test(haystack)
        || /stanje\s+dospjelih\s+obveza|ukupno\s+dospjelo\s+dugovanje/.test(sampleText)
        || /iznos\s+(?:prijavljenih|naplacenih|utvrdenih)\s+trazbina/.test(sampleText)
        || (hasCreditorColumn && hasOibColumn && hasClaimAmountColumn)
        || (hasCreditorColumn && hasOibColumn && /isplatni\s+red/.test(haystack))
    ) {
        // A distribution list (diobeni popis / raspodjela) lists creditors with
        // payout columns rather than claim-registration columns.
        if (/diob\w*\s+popis|raspodjel\w|dioba|za\s+isplatu|namiren\w*\s+(?:iznos|udio)/.test(ctx)
            || /za\s+isplatu|udio\s+diobe|namiren\w*\s+iznos/.test(labelText)) {
            return 'distribution_list';
        }
        return 'creditor_schedule';
    }

    if (/racun\s+dobiti|dobit\w*\s+i\s+gubitak|prihod\w*\s+i\s+rashod\w*|rdg|bruto\s+prihod|neto\s+dobit/.test(ctx)
        || (/prihod|rashod|dobit|gubitak/.test(labelText) && /konto|razdoblje|obracun/.test(labelText))) {
        return 'pnl_rdg';
    }

    if (/bruto\s+bilanc|bilanca\b|glavna\s+knjiga|analitic\w*\s+konto|analiticki\s+konto|saldo\s+analitickog|grupa\s+\d|sintetika/.test(ctx)
        || (/konto/.test(labelText) && /saldo|sklo|promet|duguje|dupuje|duque|dupcije|potrazuje|potrasje|analitic/.test(labelText))
        || (samples.length > 0 && samples.slice(0, 3).some(looksLikeGlAccountCell) && /saldo|sklo|promet|duguje|dupuje|duque|dupcije|potrazuje|potrasje/.test(labelText))) {
        return 'balance_sheet_gl';
    }

    if (/prodaja\s+nekretnin|prodaja\s+imovin|kupoprodaj\w*|otplatn\w*\s+plan|\bkupac\b|kupovnina|najvisa\s+ponuda|javn\w+\s+(?:prodaj|drazb)|sifra\s+oglasa/.test(haystack)
        || (/kupac|kupovnina/.test(labelText) && /nekretnin|imovin/.test(haystack))) {
        return 'asset_sales';
    }

    if (/popis\s+dugotrajne\s+materijalne\s+imovine|dugotrajna\s+materijalna\s+imovina|gradevine\s+i\s+zemljista|procjen\w|vrednovan\w|trzisn\w\s+vrijedn/.test(haystack)) {
        return 'valuation';
    }

    if (/troskov\w\s+stecajnog|troskov\w\s+postupka|troskovnik|stecajni\s+troskov|\bracun\s+br\.?|\bfaktur/.test(ctx)
        || (/troskov/.test(labelText) && !hasCreditorColumn)
        || (/\bpdv\b/.test(labelText) && /osnovic|ukupno|cijena|iznos|kolicin/.test(labelText))) {
        return 'estate_costs';
    }

    if (/izvod\s+(?:iz\s+)?ziro|ziro[ -]?racun|iban|bankovni\s+izvod|promet\s+po\s+racunu/.test(haystack)
        || (/saldo|sklo|promet|duguje|dupuje|duque|potrazuje/.test(labelText) && /racun|izvod/.test(labelText))) {
        return 'bank_statement';
    }

    if (/raspodjel\w|diob\w|isplatni\s+red|za\s+isplatu/.test(ctx) && hasCreditorColumn) {
        return 'distribution_list';
    }

    return 'unknown';
}

module.exports = { TABLE_KINDS, classifyTableKind };
