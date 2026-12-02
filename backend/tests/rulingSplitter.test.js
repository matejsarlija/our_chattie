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
});
