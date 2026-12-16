'use strict';

const { splitCroatianRuling, remapPageRangesForSplit, authorityLevelForSection } = require('../court-analysis/extraction/rulingSplitter');

describe('splitCroatianRuling', () => {
    test('tags heading, disposition, reasons, and removes legal-remedy boilerplate', () => {
        const result = splitCroatianRuling('Trgovački sud u Zagrebu\nRJEŠENJE\nIZREKA:\nOdbija se prijedlog.\nOBRAZLOŽENJE\nUtvrđeno je stanje.\nUputa o pravnom lijeku\nŽalba se podnosi u roku.');
        expect(result.text).toContain('[ZAGLAVLJE]');
        expect(result.text).toContain('[IZREKA]\nOdbija se prijedlog.');
        expect(result.text).toContain('[OBRAZLOŽENJE]\nUtvrđeno je stanje.');
        expect(result.text).not.toContain('Žalba se podnosi');
    });

    test('splits Croatian rulings using standalone RJEŠENJE / PRESUDA / ZAKLJUČAK headings when IZREKA is omitted', () => {
        const result = splitCroatianRuling(
            'Trgovački sud u Splitu\nPoslovni broj: St-2/2013-1182\nR J E Š E N J E\nI. Utvrđuje se završnadioba.\nObrazloženje\nStečajni upravitelj je podnio popis.',
        );
        expect(result.text).toContain('[ZAGLAVLJE]\nTrgovački sud u Splitu\nPoslovni broj: St-2/2013-1182');
        expect(result.text).toContain('[IZREKA]\nI. Utvrđuje se završnadioba.');
        expect(result.text).toContain('[OBRAZLOŽENJE]\nStečajni upravitelj je podnio popis.');
    });

    test('splits Markdown-prefixed and inline court headings cleanly and remaps page ranges (#8, #5)', () => {
        const page1 = 'Trgovački sud u Splitu\nPoslovni broj: Revt-12/2023\n## RJEŠENJE Vrhovni sud Republike Hrvatske\nI. Odbija se revizija.';
        const page2 = 'OBRAZLOŽENJE\nRevident nije dokazao osnovanost.\nUputa o pravnom lijeku\nProtiv ovog rješenja žalba nije dopuštena.';
        const fullText = `${page1}\n${page2}`;
        const pageRanges = [
            { pageNumber: 1, startIndex: 0, endIndex: page1.length },
            { pageNumber: 2, startIndex: page1.length + 1, endIndex: fullText.length },
        ];
        const split = splitCroatianRuling(fullText);
        expect(split.text).toContain('[ZAGLAVLJE]\nTrgovački sud u Splitu');
        expect(split.text).toContain('[IZREKA]\nVrhovni sud Republike Hrvatske\nI. Odbija se revizija.');
        expect(split.text).toContain('[OBRAZLOŽENJE]\nRevident nije dokazao osnovanost.');

        const remapped = remapPageRangesForSplit(fullText, pageRanges, split.text);
        expect(remapped.length).toBeGreaterThanOrEqual(2);
        const izrekaStart = split.text.indexOf('[IZREKA]');
        const obrStart = split.text.indexOf('[OBRAZLOŽENJE]');
        expect(remapped.some((r) => r.pageNumber === 1 && r.startIndex <= izrekaStart && r.endIndex > izrekaStart)).toBe(true);
        expect(remapped.some((r) => r.pageNumber === 2 && r.startIndex <= obrStart && r.endIndex > obrStart)).toBe(true);
    });

    test('keeps mixed-case header mentions of Rješenje/Zaključak inside [ZAGLAVLJE]', () => {
        const text = [
            'Trgovački sud u Splitu',
            'Rješenje o otvaranju stečajnog postupka od 12.11.2018.',
            'Zaključak o prodaji nekretnine zaprimljen je dana 15.05.2019.',
            'Rješenje Trgovačkog suda u Splitu broj St-2/2013-1214',
            'IZREKA',
            'I. Odbija se prigovor vjerovnika kao neosnovan.',
            'OBRAZLOŽENJE',
            'Prigovor nije osnovan.',
        ].join('\n');
        const split = splitCroatianRuling(text);
        expect(split.sections[0]).toMatchObject({ type: 'header' });
        expect(split.sections[0].text).toContain('Rješenje o otvaranju stečajnog postupka');
        expect(split.sections[0].text).toContain('Zaključak o prodaji nekretnine');
        expect(split.sections[0].text).toContain('Rješenje Trgovačkog suda u Splitu broj St-2/2013-1214');
        expect(split.sections[1]).toEqual({ type: 'izreka', authorityLevel: 'operative', text: 'I. Odbija se prigovor vjerovnika kao neosnovan.' });
    });

    test('Wave 2 — sections carry authorityLevel: izreka=operative, obrazlozenje=recital, header=header', () => {
        expect(authorityLevelForSection('izreka')).toBe('operative');
        expect(authorityLevelForSection('obrazlozenje')).toBe('recital');
        expect(authorityLevelForSection('header')).toBe('header');
        const result = splitCroatianRuling('Trgovački sud u Splitu\nRJEŠENJE\nIZREKA:\nUsvaja se prijedlog.\nOBRAZLOŽENJE\nNema spornih činjenica.');
        expect(result.sections.map((s) => [s.type, s.authorityLevel])).toEqual([
            ['header', 'header'],
            ['izreka', 'operative'],
            ['obrazlozenje', 'recital'],
        ]);
        // tagged text format is unchanged (prompt/locks stability)
        expect(result.text).toBe('[ZAGLAVLJE]\nTrgovački sud u Splitu\nRJEŠENJE\n\n[IZREKA]\nUsvaja se prijedlog.\n\n[OBRAZLOŽENJE]\nNema spornih činjenica.');
    });
});
