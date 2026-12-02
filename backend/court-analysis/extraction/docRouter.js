'use strict';

const { documentSignalText } = require('../utils/docRoles');
const { normalizeText } = require('../utils/normalizeText');
const DOC_LANES = Object.freeze({
    ADMIN_NOTICE: 'admin_notice',
    CREDITOR_SCHEDULE: 'creditor_schedule',
    UNCLASSIFIED_LLM: 'unclassified_llm',
});
const ROUTER_VERSION = 'doc-router-v1';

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

function classifyDocLane({ entryTitle = '', fileName = '', page1Text = '' } = {}) {
    const title = documentSignalText({ entryTitle, fileName });
    const pageOne = normalizeText(page1Text);
    if (SCHEDULE_TITLE_SIGNALS.some((signal) => title.includes(signal))
        || SCHEDULE_PAGE_SIGNALS.some((signal) => pageOne.includes(signal))) {
        return DOC_LANES.CREDITOR_SCHEDULE;
    }
    if (ADMIN_SIGNALS.some((signal) => title.includes(signal) || pageOne.includes(signal))) {
        return DOC_LANES.ADMIN_NOTICE;
    }
    return DOC_LANES.UNCLASSIFIED_LLM;
}

module.exports = {
    DOC_LANES,
    ROUTER_VERSION,
    classifyDocLane,
};
