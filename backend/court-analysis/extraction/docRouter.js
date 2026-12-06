'use strict';

const { documentSignalText } = require('../utils/docRoles');
const { normalizeText } = require('../utils/normalizeText');
const DOC_LANES = Object.freeze({
    NOISE_ATTACHMENT: 'noise_attachment',
    ADMIN_NOTICE: 'admin_notice',
    CREDITOR_SCHEDULE: 'creditor_schedule',
    COURT_RULING: 'court_ruling',
    CONTRACT_OR_SUBSTANTIVE_FILING: 'contract_or_substantive_filing',
});
const ROUTER_VERSION = 'doc-router-v2';

const SCHEDULE_TITLE_SIGNALS = [
    'diobeni popis',
    'diobni popis',
    'tablica ispitanih trazbina',
    'zavrsni racun',
    'popis trazbina',
];
const SCHEDULE_PAGE_SIGNALS = [
    'tablica ispitanih trazbina',
    'diobeni popis',
    'diobni popis',
    'popis trazbina',
    'zavrsni racun',
];
const ADMIN_SIGNALS = [
    'poziv na rociste',
    'poziv za rociste',
    'poziva stranke na rociste',
    'dostava poziva',
    'obavijest o rocistu',
    'poziv vjerovnicima na rociste',
];
const RULING_SIGNALS = ['rjesenj', 'presud', 'zakljucak'];
const SUBSTANTIVE_CUES = [
    'tabularn', 'ugovor', 'ustup', 'cesij', 'nekretnin', 'drazb', 'prodaj',
    'rjesenj', 'presud', 'zakljuc', 'diob', 'trazbin', 'izvod', 'racun',
    'izvjes', 'prigovor', 'zalb',
];
const NOISE_TITLE_SIGNALS = [
    'punomoc', 'osobna iskaznica', 'povratnica', 'dostavnica',
    'potvrda o dostavi', 'potvrda o primitku',
];

function classifyDocLane({ entryTitle = '', fileName = '', page1Text = '', pageCount = null } = {}) {
    const title = documentSignalText({ entryTitle, fileName });
    const combined = documentSignalText({ entryTitle, fileName, page1Text });
    const pageOne = normalizeText(page1Text);
    if (SCHEDULE_TITLE_SIGNALS.some((signal) => title.includes(signal))
        || SCHEDULE_PAGE_SIGNALS.some((signal) => pageOne.includes(signal))) {
        return DOC_LANES.CREDITOR_SCHEDULE;
    }
    if (RULING_SIGNALS.some((signal) => combined.includes(signal))) {
        return DOC_LANES.COURT_RULING;
    }
    if (ADMIN_SIGNALS.some((signal) => combined.includes(signal))) {
        return DOC_LANES.ADMIN_NOTICE;
    }
    const hasSubstantiveCue = SUBSTANTIVE_CUES.some((cue) => combined.includes(cue));
    const shortDocument = Number.isInteger(pageCount) && pageCount >= 1 && pageCount <= 2;
    if (!hasSubstantiveCue && shortDocument
        && NOISE_TITLE_SIGNALS.some((signal) => title.includes(signal))) {
        return DOC_LANES.NOISE_ATTACHMENT;
    }
    return DOC_LANES.CONTRACT_OR_SUBSTANTIVE_FILING;
}


module.exports = {
    DOC_LANES,
    ROUTER_VERSION,
    classifyDocLane,
};
