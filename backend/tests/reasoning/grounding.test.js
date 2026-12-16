// Fixture manifest (I-06): offline grounding + property-flow coverage.
//
// - Tražbina lifecycle pair: the stecaj-klaster eval fixture carries a
//   prijava entry (doc 2, becomes prop-1 at collect time) and a later ustup
//   entry (doc 3, supersedes "prop-1") sharing one normalized description.
//   Expected: ONE valueChanges timeline (84500 → 15000), ZERO conflicts.
// - False-conflict case: two competing cessions below share one description
//   with NO resolving supersedes chain and different transferees.
//   Expected: ONE genuine conflict.
// - Hallucinated quote: an amounts entry whose quote appears nowhere in the
//   source text. Expected: grounded:false, run never fails.
// - Pre-migration entries (no quote/grounded fields at all) must not crash
//   any consumer (spec §7.1 backward compatibility).

const {
    isQuoteGrounded,
    applyGroundingToAnalysis,
    countGroundedClaims,
    checkAmountAgainstQuote,
    extractNumbersFromText,
} = require('../../court-analysis/reasoning/ledger/grounding');

describe('reasoning grounding containment check', () => {
    const SOURCE = 'Polog za troškove stečajnog postupka u iznosu od 1.200,00 EUR dužnik je uplatio na žiro račun suda.';

    test('exact substring match → grounded:true', () => {
        expect(isQuoteGrounded('Polog za troškove stečajnog postupka', SOURCE)).toBe(true);
    });

    test('near-match tolerant of whitespace/line-break/OCR noise → grounded:true', () => {
        expect(isQuoteGrounded('Polog  za  troškove\nstečajnog\tpostupka', SOURCE)).toBe(true);
    });

    test('no match anywhere in source text → grounded:false, never throws', () => {
        expect(() => isQuoteGrounded('Izmišljeni trošak od 9.999,99 EUR', SOURCE)).not.toThrow();
        expect(isQuoteGrounded('Izmišljeni trošak od 9.999,99 EUR', SOURCE)).toBe(false);
    });

    test('empty/missing quote → grounded:false (not a crash, not silently true)', () => {
        expect(isQuoteGrounded('', SOURCE)).toBe(false);
        expect(isQuoteGrounded(null, SOURCE)).toBe(false);
        expect(isQuoteGrounded(undefined, SOURCE)).toBe(false);
        expect(isQuoteGrounded('   ', SOURCE)).toBe(false);
    });

    test('runs per-entry across both amounts[] and propertyFlow[]', () => {
        const aiResult = {
            amounts: [{ description: 'Polog', amount: 1200, currency: 'EUR', quote: 'Polog za troškove stečajnog postupka u iznosu od 1.200,00 EUR' }],
            propertyFlow: [
                { description: 'Strojevi', assetType: 'pokretnina', quote: 'proizvodne strojeve' },
                { description: 'Halucinacija', assetType: 'nekretnina', quote: 'nepostojeća katastarska čestica 9999' },
            ],
        };
        applyGroundingToAnalysis(aiResult, `${SOURCE} Prodaju se proizvodne strojeve kupcu.`);
        expect(aiResult.amounts[0].grounded).toBe(true);
        expect(aiResult.propertyFlow[0].grounded).toBe(true);
        expect(aiResult.propertyFlow[1].grounded).toBe(false);
    });
    test('document party OIBs are grounded against the source quote', () => {
        const aiResult = {
            documentParties: [{ name: 'ADRIA', oib: '08697489827', quote: 'ADRIA d.o.o., OIB: 08697489827' }],
        };
        applyGroundingToAnalysis(aiResult, 'ADRIA d.o.o., OIB: 08697489827.');
        expect(aiResult.documentParties[0].grounded).toBe(true);
    });

    test.each([
        ['different extracted identifier', '08697489828', 'ADRIA d.o.o., OIB: 08697489827', 'ADRIA d.o.o., OIB: 08697489827.'],
        ['different source identifier despite high token overlap', '08697489827', 'Dužnik ADRIA d.o.o. sa sjedištem u Rijeci OIB 08697489827', 'Dužnik ADRIA d.o.o. sa sjedištem u Rijeci OIB 08697489828'],
        ['identifier missing from quote', '08697489827', 'Dužnik ADRIA d.o.o. sa sjedištem u Rijeci', 'Dužnik ADRIA d.o.o. sa sjedištem u Rijeci OIB 08697489827'],
        ['identifier only elsewhere in source', '08697489827', 'Dužnik ADRIA d.o.o. sa sjedištem u Rijeci OIB 08697489827', 'Dužnik ADRIA d.o.o. sa sjedištem u Rijeci OIB 08697489828. Vjerovnik OIB 08697489827.'],
        ['longer identifier in source', '08697489827', 'OIB: 08697489827', 'OIB: 086974898279'],
        ['longer identifier in quote', '08697489827', 'OIB: 108697489827', 'OIB: 108697489827'],
        ['unsupported source separators', '08697489827', 'OIB: 08697489827', 'OIB: 086/974/89827'],
        ['line break splitting the OIB digits never glues (Wave 2)', '66124057408', 'OIB: 66124057408', 'OIB: 661240\n57408'],
        ['line break between MBS and OIB glues nothing (Wave 2)', '66124057408', 'MBS: 01234567\nOIB: 66124057408', 'MBS: 01234567 66124057408'],
        ['OCR letter substitution', '08697489827', 'OIB: 08697489827', 'OIB: O8697489827'],
        ['unsupported extracted separators', '086/974/89827', 'OIB: 08697489827', 'OIB: 08697489827'],
        ['missing extracted identifier', undefined, 'OIB: 08697489827', 'OIB: 08697489827'],
    ])('does not ground a party with %s', (_description, oib, quote, source) => {
        const aiResult = { documentParties: [{ name: 'ADRIA', oib, quote }] };
        applyGroundingToAnalysis(aiResult, source);
        expect(aiResult.documentParties[0].grounded).toBe(false);
    });

    test.each([
        ['08697489827', 'ADRIA OIB: 086 974 89827', 'ADRIA OIB: 08697489827.'],
        ['08697489827', 'ADRIA OIB: 08697489827', 'ADRIA OIB: 086-974-89827.'],
        ['086-974-89827', 'ADRIA OIB: 08697489827', 'ADRIA OIB: 086 974\t89827.'],
    ])('grounds exact party digits with supported separator formatting (%s, %s)', (oib, quote, source) => {
        const aiResult = { documentParties: [{ name: 'ADRIA', oib, quote }] };
        applyGroundingToAnalysis(aiResult, source);
        expect(aiResult.documentParties[0].grounded).toBe(true);
    });
    test('procedural events are grounded per document and missing quotes degrade', () => {
        const aiResult = {
            amounts: [],
            propertyFlow: [],
            proceduralEvents: [
                { eventType: 'decision', description: 'Odluka.', quote: 'Ovim rješenjem se odlučuje.' },
                { eventType: 'appeal', description: 'Žalba.', quote: '' },
            ],
        };
        applyGroundingToAnalysis(aiResult, 'Ovim rješenjem se odlučuje. Stranka podnosi žalbu.');
        expect(aiResult.proceduralEvents.map((event) => event.grounded)).toEqual([true, false]);
        expect(countGroundedClaims([aiResult])).toEqual({
            groundedClaims: 0,
            totalClaims: 0,
            groundedProceduralEvents: 1,
            totalProceduralEvents: 2,
        });
    });


    test('pre-migration entries without quote fields degrade gracefully', () => {
        const aiResult = { amounts: [{ description: 'Polog', amount: 1200, currency: 'EUR' }] };
        expect(() => applyGroundingToAnalysis(aiResult, SOURCE)).not.toThrow();
        expect(aiResult.amounts[0].grounded).toBe(false);
    });

    test('countGroundedClaims counts across amounts + propertyFlow', () => {
        const analyses = [
            { amounts: [{ grounded: true }, { grounded: false }], propertyFlow: [{ grounded: true }] },
            { amounts: [], propertyFlow: [] },
        ];
        expect(countGroundedClaims(analyses)).toEqual({ groundedClaims: 2, totalClaims: 3 });
    });

    test('a run with zero grounded claims does not fail', () => {
        const aiResult = { amounts: [{ description: 'X', amount: 1, quote: 'nigdje' }], propertyFlow: [] };
        expect(() => applyGroundingToAnalysis(aiResult, SOURCE)).not.toThrow();
        expect(countGroundedClaims([{ amounts: aiResult.amounts, propertyFlow: [] }])).toEqual({ groundedClaims: 0, totalClaims: 1 });
    });

    test.each([
        ['newline inside OIB label', 'KERUM d.o.o., OIB:\n66124057408', 'KERUM d.o.o., OIB: 66124057408. Tražbina...'],
        ['punctuation spacing', 'Užarska 28 , OIB: 66124057408', 'KERUM d.o.o., Užarska 28, OIB: 66124057408, sjedište...'],
        ['spaced dots in d.o.o .', 'KERUM d.o.o ., OIB: 66124057408', 'KERUM d.o.o., OIB: 66124057408.'],
        ['OCR OIB label 01B:', '01B: 66124057408', 'KERUM d.o.o. 01B: 66124057408.'],
        ['markdown pipe separators', 'Kerum d.o.o. | OIB: 66124057408', 'Kerum d.o.o. | OIB: 66124057408 | 10.000,00 EUR'],
    ])('grounding tolerates %s', (_desc, quote, source) => {
        expect(isQuoteGrounded(quote, source)).toBe(true);
        const aiResult = { documentParties: [{ name: 'KERUM', oib: '66124057408', quote }] };
        applyGroundingToAnalysis(aiResult, source);
        expect(aiResult.documentParties[0].grounded).toBe(true);
    });

    test('line break between MBS/phone code and OIB still grounds the OIB (Wave 2 recovery)', () => {
        const aiResult = {
            documentParties: [{ name: 'KERUM', oib: '66124057408', quote: 'MBS: 01234567\nOIB: 66124057408' }],
        };
        applyGroundingToAnalysis(aiResult, 'MBS: 01234567\nOIB: 66124057408\nKerum d.o.o. u stečaju.');
        expect(aiResult.documentParties[0].grounded).toBe(true);
    });

    test('ellipsis-trimmed and table-cell-split party quotes still verify on exact OIB + name proximity', () => {
        // quote trimmed with "..." across table cells
        const aiResult = {
            documentParties: [{ name: 'Kerum d.o.o.', oib: '66124057408', quote: 'Kerum d.o.o. | OIB: 66124057408 ... prijavio tražbinu od 10.000,00 EUR' }],
        };
        applyGroundingToAnalysis(aiResult, 'Kerum d.o.o. | OIB: 66124057408 | prijavio je tražbinu od 10.000,00 EUR dana 12.05.2018.');
        expect(aiResult.documentParties[0].grounded).toBe(true);
        // ellipsis variant with "…"
        const aiResult2 = {
            documentParties: [{ name: 'Kerum d.o.o.', oib: '66124057408', quote: 'Kerum d.o.o., OIB: 66124057408 … uplatio 5.000,00' }],
        };
        applyGroundingToAnalysis(aiResult2, 'Kerum d.o.o., OIB: 66124057408, uplatio je 5.000,00 EUR.');
        expect(aiResult2.documentParties[0].grounded).toBe(true);
        // name far away from the OIB → no proximity → not grounded
        const aiResult3 = {
            documentParties: [{ name: 'Potpuno Drugačija Tvrtka', oib: '66124057408', quote: 'OIB: 66124057408' }],
        };
        applyGroundingToAnalysis(aiResult3, 'KERUM d.o.o., OIB: 66124057408. Nepovezana osoba daleko od OIB-a.');
        expect(aiResult3.documentParties[0].grounded).toBe(false);
    });

    describe('Wave 2 — quote-to-number grounding', () => {
        test('extractNumbersFromText parses Croatian and US formats', () => {
            const nums = extractNumbersFromText('Iznos 1.234.567,89 kn i 1,234,567.89 EUR te 63,38 i 10.000').map((n) => n.value);
            expect(nums).toContain(1234567.89);
            expect(nums).toContain(1234567.89);
            expect(nums).toContain(63.38);
            expect(nums).toContain(10000);
        });

        test('amount matching its quote number stays grounded', () => {
            const aiResult = {
                amounts: [{ description: 'Tražbina', amount: 24086121.10, currency: 'EUR', quote: 'Tražbina iznosi 24.086.121,10 EUR.' }],
            };
            applyGroundingToAnalysis(aiResult, 'Tražbina iznosi 24.086.121,10 EUR.');
            expect(aiResult.amounts[0].grounded).toBe(true);
            expect(aiResult.amounts[0].groundingCode).toBeUndefined();
        });

        test('100x / decimal-shift hallucination is caught with grounded:false + code', () => {
            // exact 100x shift → decimal-shift-suspect
            const aiResult = {
                amounts: [{ description: 'Tražbina', amount: 2408612110, currency: 'EUR', quote: 'Tražbina iznosi 24.086.121,10 EUR.' }],
            };
            applyGroundingToAnalysis(aiResult, 'Tražbina iznosi 24.086.121,10 EUR.');
            expect(aiResult.amounts[0].grounded).toBe(false);
            expect(aiResult.amounts[0].groundingCode).toBe('decimal-shift-suspect');
            // the forensic 2,486,121,210 vs "24.086.121,10 EUR" case is caught too
            const forensic = {
                amounts: [{ description: 'Tražbina', amount: 2486121210, currency: 'EUR', quote: 'Tražbina iznosi 24.086.121,10 EUR.' }],
            };
            applyGroundingToAnalysis(forensic, 'Tražbina iznosi 24.086.121,10 EUR.');
            expect(forensic.amounts[0].grounded).toBe(false);
            expect(['decimal-shift-suspect', 'amount-not-in-quote']).toContain(forensic.amounts[0].groundingCode);
        });

        test('OIB-as-amount (Kotanyi-style 546,576,310.85 next to OIB label) is rejected', () => {
            const aiResult = {
                amounts: [{ description: 'Vjerovnik', amount: 54657631085, currency: 'EUR', quote: 'Kotanyi, OIB: 54657631085, prijavio tražbinu' }],
            };
            applyGroundingToAnalysis(aiResult, 'Kotanyi, OIB: 54657631085, prijavio tražbinu');
            expect(aiResult.amounts[0].grounded).toBe(false);
            expect(aiResult.amounts[0].groundingCode).toBe('oib-or-register-number-as-amount');
        });

        test('11-digit OIB parsed as amount without label is rejected too', () => {
            expect(checkAmountAgainstQuote({ amount: 66124057408, quote: 'OIB 66124057408 upisan' }).ok).toBe(false);
            expect(checkAmountAgainstQuote({ amount: 66124057408, quote: 'OIB 66124057408 upisan' }).code).toBe('oib-or-register-number-as-amount');
        });

        test('generic amount-not-in-quote is caught with its own code, never silent', () => {
            const res = checkAmountAgainstQuote({ amount: 12345.67, quote: 'Potpuno drugi iznos od 1.000,00 EUR je naveden.' });
            expect(res.ok).toBe(false);
            expect(res.code).toBe('amount-not-in-quote');
            expect(res.detail).toContain('12345.67');
        });

        test('±0.01 rounding tolerance still grounds', () => {
            expect(checkAmountAgainstQuote({ amount: 1000, quote: 'iznos od 1.000,00 EUR' }).ok).toBe(true);
            expect(checkAmountAgainstQuote({ amount: 1000.01, quote: 'iznos od 1.000,00 EUR' }).ok).toBe(true);
            expect(checkAmountAgainstQuote({ amount: 1000.02, quote: 'iznos od 1.000,00 EUR' }).ok).toBe(false);
        });

        test('dual-currency HRK/EUR quote verifies both stated values', () => {
            expect(checkAmountAgainstQuote({
                amount: 7121.93, currency: 'EUR', amountEur: 7121.93, amountHrk: 53660.16,
                quote: '7.121,93 EUR (53.660,16 kn)',
            }).ok).toBe(true);
            // amountHrk inconsistent with quote → flagged
            const bad = checkAmountAgainstQuote({
                amount: 7121.93, currency: 'EUR', amountEur: 7121.93, amountHrk: 99999,
                quote: '7.121,93 EUR (53.660,16 kn)',
            });
            expect(bad.ok).toBe(false);
            expect(bad.code).toBe('amount-hrk-not-in-quote');
        });

        test('entries without amount or quote are skipped, never crash', () => {
            expect(checkAmountAgainstQuote({ description: 'x' }).ok).toBe(true);
            expect(checkAmountAgainstQuote({ amount: 5 }).ok).toBe(true);
            expect(checkAmountAgainstQuote(null).ok).toBe(true);
        });

        test('null or empty amountHrk/amountEur does not coerce to 0 and fail valid EUR quotes', () => {
            expect(checkAmountAgainstQuote({
                amount: 1000,
                currency: 'EUR',
                amountHrk: null,
                valueHrk: null,
                amountEur: null,
                valueEur: null,
                quote: 'Plaćanje 1.000,00 EUR.',
            }).ok).toBe(true);
            expect(checkAmountAgainstQuote({
                amount: 1000,
                currency: 'EUR',
                amountHrk: '',
                amountEur: '',
                quote: 'Plaćanje 1.000,00 EUR.',
            }).ok).toBe(true);
        });
    });

    test('single paraphrased/OCR-mangled token still grounds, invented quotes do not', () => {
        // One word swapped out of six → 5/6 token overlap → grounded.
        expect(isQuoteGrounded(
            'Polog za troškove stečajnog postupka izmišljeni',
            SOURCE
        )).toBe(true);
        // Wholly invented quote shares too few tokens → ungrounded.
        expect(isQuoteGrounded('Izmišljena katastarska čestica devet tisuća devetsto', SOURCE)).toBe(false);
        // Short quotes never take the fuzzy path (too generic to verify).
        expect(isQuoteGrounded('kod banke', 'Nepovezani tekst o nečem drugom.')).toBe(false);
    });
});
