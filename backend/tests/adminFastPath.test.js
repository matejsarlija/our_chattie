'use strict';

const {
    canUseAdminFastPath,
    extractAdminNoticeFastPath,
} = require('../court-analysis/extraction/adminFastPath');

describe('Stage T0.5 adminFastPath', () => {
    test('accepts routine short admin notice without currency or cession cues and extracts grounded metadata', () => {
        const text = [
            'PUNOMOĆ',
            'Poslovni broj: St-2/2013-14',
            'Split, 14.03.2024.',
            'Opunomoćitelj: ADRIA d.o.o., OIB: 08697489827',
            'Ovlašćuje se odvjetnik za zastupanje u predmetu St-2/2013.',
        ].join('\n');

        expect(canUseAdminFastPath({
            text,
            docRole: 'admin',
            docClass: 'digital_text',
            file: { text: 'Punomoc.pdf' },
        })).toBe(true);

        const extracted = extractAdminNoticeFastPath({
            text,
            file: { text: 'Punomoc.pdf', entryDate: '2024-03-15' },
            caseInfo: { participants: [{ name: 'ADRIA d.o.o.', role: 'Vjerovnik' }] },
        });

        expect(extracted).toMatchObject({
            caseNumber: 'St-2/2013-14',
            decisionDate: '2024-03-14',
            decisionOutcome: null,
            amounts: [],
            propertyFlow: [],
            proceduralEvents: [],
            adminFastPath: true,
        });
        expect(extracted.citedFilingReferences).toContain('St-2/2013');
        expect(extracted.documentParties).toEqual([
            expect.objectContaining({
                oib: '08697489827',
                quote: 'Opunomoćitelj: ADRIA d.o.o., OIB: 08697489827',
            }),
        ]);
    });

    test('declines fast-path when currency amounts, cession cues, long text, or non-admin roles appear', () => {
        expect(canUseAdminFastPath({
            text: 'Troškovnik iznosi 1.250,00 EUR.',
            docRole: 'admin',
            docClass: 'digital_text',
        })).toBe(false);

        expect(canUseAdminFastPath({
            text: 'Račun za 500 EUR bez decimala.',
            docRole: 'admin',
            docClass: 'digital_text',
        })).toBe(false);

        expect(canUseAdminFastPath({
            text: 'Obavijest o ustupu tražbine na novog vjerovnika.',
            docRole: 'admin',
            docClass: 'digital_text',
        })).toBe(false);

        expect(canUseAdminFastPath({
            text: 'A'.repeat(1005),
            docRole: 'admin',
            docClass: 'digital_text',
        })).toBe(false);

        expect(canUseAdminFastPath({
            text: 'Kratko rješenje suda.',
            docRole: 'decision',
            docClass: 'digital_text',
        })).toBe(false);

        expect(canUseAdminFastPath({
            text: 'Punomoć skenirana.',
            docRole: 'admin',
            docClass: 'scanned_full',
        })).toBe(false);
    });

    test('Wave B: routine "Dopis ... na znanje" transmittals qualify; FINA auction notices never do (#6)', () => {
        const dopis = [
            'Dopis - obavijest na znanje',
            'Poslovni broj: St-2/2013-901',
            'Dostava na znanje svim strankama u postupku.',
        ].join('\n');
        expect(canUseAdminFastPath({
            text: dopis,
            docClass: 'digital_text',
            file: { text: 'Dopis - na znanje.pdf', entryTitle: 'Dopis - obavijest na znanje' },
        })).toBe(true);

        // FINA-style substantive auction notice: has currency figures → declined
        const fina = 'Poziv na elektroničku javnu dražbu nekretnine, početna cijena 250.000,00 EUR. Rok: 30 dana.';
        expect(canUseAdminFastPath({
            text: fina,
            docClass: 'digital_text',
            file: { text: 'Poziv na elektroničku javnu dražbu.pdf', entryTitle: 'Poziv na elektroničku javnu dražbu' },
        })).toBe(false);

        // Even without amounts, the dražba/nekretnina asset cue keeps it out of the $0 path
        const finaNoAmount = 'Poziv na elektroničku javnu dražbu nekretnine. Rok za prijavu je 30 dana od objave.';
        expect(canUseAdminFastPath({
            text: finaNoAmount,
            docClass: 'digital_text',
            file: { text: 'Poziv na elektroničku javnu dražbu.pdf', entryTitle: 'Poziv na elektroničku javnu dražbu' },
        })).toBe(false);
    });
});
