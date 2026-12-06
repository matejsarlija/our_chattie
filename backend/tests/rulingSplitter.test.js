'use strict';

const { splitCroatianRuling } = require('../court-analysis/extraction/rulingSplitter');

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
});
