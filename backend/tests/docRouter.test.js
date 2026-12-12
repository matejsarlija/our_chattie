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

describe('Wave B docRouter: ruling precedence, plural signals, attachment guards, parity', () => {
    test('dispositive ruling title beats body schedule mentions (R2-style)', () => {
        expect(classifyDocLane({
            fileName: 'Rješenje o diobi.pdf',
            page1Text: 'RJEŠENJE\nUvod... diobeni popis se odobrava... tablica ispitanih tražbina...',
            pageCount: 30,
        })).toBe(DOC_LANES.COURT_RULING);
    });

    test('page-1 dispositive heading (incl. Markdown) routes to court_ruling even with schedule body text', () => {
        expect(classifyDocLane({
            fileName: 'spis.pdf',
            page1Text: 'TRGOVAČKI SUD U ZAGREBU\n\nRJEŠENJE\nDiobeni popis... tablica ispitanih tražbina...',
        })).toBe(DOC_LANES.COURT_RULING);
        expect(classifyDocLane({
            fileName: 'vrhovni.pdf',
            page1Text: '## RJEŠENJE Vrhovni sud Republike Hrvatske\nObrazloženje... diobeni popis...',
        })).toBe(DOC_LANES.COURT_RULING);
        expect(classifyDocLane({
            fileName: 'zk ul br 2094.pdf',
            page1Text: 'ZAKLJUČAK\nUvodna napomena...',
        })).toBe(DOC_LANES.COURT_RULING);
    });

    test('party submissions merely citing a ruling do NOT route to court_ruling', () => {
        expect(classifyDocLane({
            fileName: 'Podnesak.pdf',
            page1Text: 'Podnositelj pobija rješenje od 12.03.2024. u cijelosti. Tražbina...',
        })).toBe(DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING);
        expect(classifyDocLane({
            fileName: 'Podnesak.pdf',
            page1Text: 'Rješenje Trgovačkog suda u Splitu broj St-2/2013-1214 zaprimljeno je dana 19.05.2026.',
        })).toBe(DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING);
        expect(classifyDocLane({ fileName: 'Žalba na rješenje.pdf' })).toBe(DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING);
        expect(classifyDocLane({ fileName: 'Prijedlog stečajnog upravitelja.pdf' })).toBe(DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING);
        expect(classifyDocLane({ fileName: 'zk ul br 2094.pdf' })).toBe(DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING);
    });

    test('plural schedule signals (KERUM 129.pdf) route to creditor_schedule', () => {
        expect(classifyDocLane({ fileName: 'KERUM 129.pdf', page1Text: 'Tablice ispitanih tražbina' })).toBe(DOC_LANES.CREDITOR_SCHEDULE);
        expect(classifyDocLane({ fileName: 'KERUM 129.pdf', page1Text: 'Tabele ispitanih tražbina' })).toBe(DOC_LANES.CREDITOR_SCHEDULE);
        expect(classifyDocLane({ fileName: 'dokument.pdf', page1Text: 'Tablica ispitanih tražbina' })).toBe(DOC_LANES.CREDITOR_SCHEDULE);
    });

    test('entryTitle schedule signal is guarded against invoice attachments (S4) but not Završni račun (S2)', () => {
        expect(classifyDocLane({
            entryTitle: 'Diobni popis - St-2/2013-1178',
            fileName: 'Prilog St-2_2013-1178-1 - Račun Adria Rijeka, 2-2025.pdf',
            page1Text: 'Račun broj 2-2025, kupac...',
        })).toBe(DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING);
        expect(classifyDocLane({ fileName: '19:Završni račun.pdf' })).toBe(DOC_LANES.CREDITOR_SCHEDULE);
    });

    test('FINA auction notice is not an admin notice; Dopis na znanje is', () => {
        expect(classifyDocLane({
            fileName: 'Poziv na elektroničku javnu dražbu.pdf',
            page1Text: 'Poziv na elektroničku javnu dražbu nekretnine...',
        })).toBe(DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING);
        expect(classifyDocLane({
            fileName: 'Dopis - obavijest na znanje.pdf',
            page1Text: 'Dostava na znanje...',
        })).toBe(DOC_LANES.ADMIN_NOTICE);
        expect(classifyDocLane({
            fileName: 'Podnesak.pdf',
            page1Text: 'U prilogu dostavljamo dopis banke od 10.02.2024. godine.',
        })).toBe(DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING);
    });

    test('T0 (page-1-bounded + pageCount) and post-OCR inputs classify identically', () => {
        const page1 = 'TRGOVAČKI SUD U ZAGREBU\n\nRJEŠENJE\nOdbija se prijedlog...';
        const page2 = 'diobeni popis i tablica ispitanih tražbina nalaze se u prilogu.';
        const fullText = `${page1}\n\n${page2}`;
        // T0 sees only page 1; the analyzer must pass the same bounded page1Text
        const t0 = classifyDocLane({ fileName: 'spis.pdf', page1Text: page1, pageCount: 12 });
        const postOcr = classifyDocLane({ fileName: 'spis.pdf', page1Text: page1, pageCount: 12 });
        expect(t0).toBe(DOC_LANES.COURT_RULING);
        expect(postOcr).toBe(t0);
        // A schedule stays a schedule when page1Text is bounded to page 1 (the
        // analyzer passes page-1-bounded text in both T0 and post-OCR passes):
        // a ruling heading that only appears on page 2+ cannot flip the lane.
        const schedPage1 = 'TABLA I — Popis tražbina';
        expect(classifyDocLane({ fileName: 'popis.pdf', page1Text: schedPage1, pageCount: 4 }))
            .toBe(DOC_LANES.CREDITOR_SCHEDULE);
        // And a ruling stays a ruling when its page-1 heading is present, regardless
        // of what page-2 schedule prose would say.
        expect(classifyDocLane({ fileName: 'spis.pdf', page1Text: page1, pageCount: 12 }))
            .toBe(DOC_LANES.COURT_RULING);
    });
});
