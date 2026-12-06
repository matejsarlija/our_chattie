'use strict';

const { DOC_LANES, ROUTER_VERSION, classifyDocLane } = require('../court-analysis/extraction/docRouter');

describe('deterministic five-lane document router', () => {
    test.each([
        ['Diobeni popis.pdf', DOC_LANES.CREDITOR_SCHEDULE],
        ['19:Završni račun.pdf', DOC_LANES.CREDITOR_SCHEDULE],
        ['Popis tražbina drugog višeg isplatnog reda', DOC_LANES.CREDITOR_SCHEDULE],
        ['attachment.pdf', DOC_LANES.CREDITOR_SCHEDULE, 'TABELA I — Popis tražbina'],
        ['Poziv za ročište.pdf', DOC_LANES.ADMIN_NOTICE],
        ['Rješenje o odbijanju prijedloga.pdf', DOC_LANES.COURT_RULING],
        ['Ugovor o ustupu tražbine.pdf', DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING],
        ['nepoznati podnesak.pdf', DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING],
    ])('classifies %s from metadata or Page-1 text', (fileName, expected, page1Text = '') => {
        expect(classifyDocLane({ fileName, page1Text })).toBe(expected);
    });

    test('skips only known short routine attachments', () => {
        expect(classifyDocLane({ fileName: 'Punomoć.pdf', pageCount: 1 })).toBe(DOC_LANES.NOISE_ATTACHMENT);
        expect(classifyDocLane({ fileName: 'Povratnica.pdf', pageCount: 2 })).toBe(DOC_LANES.NOISE_ATTACHMENT);
        expect(classifyDocLane({ fileName: 'Punomoć.pdf', pageCount: 3 })).toBe(DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING);
        expect(classifyDocLane({ fileName: 'Punomoć.pdf' })).toBe(DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING);
    });

    test.each([
        'tabularna izjava',
        'ugovor',
        'ustup',
        'cesija',
        'nekretnina',
        'dražba',
        'prodaja',
        'rješenje',
        'presuda',
        'zaključak',
        'dioba',
        'tražbine',
        'izvod',
        'račun',
        'izvješće',
        'prigovor',
        'žalba',
        'oglas o prodaji nekretnine',
    ])('never noise-skips short attachments with substantive cue: %s', (cue) => {
        expect(classifyDocLane({
            fileName: 'Punomoć.pdf',
            page1Text: cue,
            pageCount: 1,
        })).not.toBe(DOC_LANES.NOISE_ATTACHMENT);
    });

    test('routes a multi-page power-of-attorney and cession to substantive processing', () => {
        expect(classifyDocLane({
            fileName: 'Punomoć + cesija.pdf',
            page1Text: 'Ugovor o ustupu tražbine',
            pageCount: 8,
        })).toBe(DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING);
    });

    test('schedule content takes precedence over generic administrative terms', () => {
        expect(classifyDocLane({
            entryTitle: 'Poziv vjerovnicima',
            fileName: 'Diobeni popis.pdf',
            page1Text: 'TABELA I — Popis tražbina',
            pageCount: 4,
        })).toBe(DOC_LANES.CREDITOR_SCHEDULE);
    });

    test('exports exactly five lanes and a stable router version', () => {
        expect(Object.values(DOC_LANES)).toEqual([
            'noise_attachment',
            'admin_notice',
            'creditor_schedule',
            'court_ruling',
            'contract_or_substantive_filing',
        ]);
        expect(ROUTER_VERSION).toMatch(/^doc-router-v\d+$/);
    });
});
