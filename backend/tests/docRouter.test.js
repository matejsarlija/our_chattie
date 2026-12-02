'use strict';

const { DOC_LANES, ROUTER_VERSION, classifyDocLane } = require('../court-analysis/extraction/docRouter');

describe('minimal deterministic document lanes', () => {
    test.each([
        ['Diobeni popis.pdf', DOC_LANES.CREDITOR_SCHEDULE],
        ['19:Završni račun.pdf', DOC_LANES.CREDITOR_SCHEDULE],
        ['Popis tražbina drugog višeg isplatnog reda', DOC_LANES.CREDITOR_SCHEDULE],
        ['attachment.pdf', DOC_LANES.CREDITOR_SCHEDULE, 'TABELA I — Popis tražbina'],
        ['Poziv za ročište.pdf', DOC_LANES.ADMIN_NOTICE],
        ['nepoznati podnesak.pdf', DOC_LANES.UNCLASSIFIED_LLM],
    ])('classifies %s from metadata or Page-1 text', (fileName, expected, page1Text = '') => {
        expect(classifyDocLane({ fileName, page1Text })).toBe(expected);
    });

    test('schedule content takes precedence over generic administrative terms', () => {
        expect(classifyDocLane({
            entryTitle: 'Poziv vjerovnicima',
            fileName: 'Diobeni popis.pdf',
            page1Text: 'TABELA I — Popis tražbina',
        })).toBe(DOC_LANES.CREDITOR_SCHEDULE);
    });

    test('exports a stable router version for checkpoint scoping', () => {
        expect(ROUTER_VERSION).toMatch(/^doc-router-v\d+$/);
    });
});
