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
// Lane is the only router output that feeds segment_checkpoints (keyed by
// docLane + routerVersion), so lane-preserving classification fixes keep
// 'doc-router-v2' valid; bump only when lane semantics for identical inputs change.
const ROUTER_VERSION = 'doc-router-v2';

const SCHEDULE_TITLE_SIGNALS = [
    'diobeni popis',
    'diobni popis',
    'tablica ispitanih trazbina',
    'tablice ispitanih trazbina',
    'tabele ispitanih trazbina',
    'zavrsni racun',
    'popis trazbina',
];
const SCHEDULE_PAGE_SIGNALS = [
    'tablica ispitanih trazbina',
    'tablice ispitanih trazbina',
    'tabele ispitanih trazbina',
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
    // routine transmittals ("Dopis ... na znanje") — specific phrases only, so a
    // substantive FINA notice ("Poziv na elektroničku javnu dražbu") never matches
    'na znanje',
    'dostava na znanje',
    'obavijest o urucenju',
    'potvrda urucenja',
];
const ADMIN_TITLE_SIGNALS = ['dopis'];
const ADMIN_BLOCKING_CUES = ['drazb', 'nekretnin', 'ustup', 'cesij', 'ugovor', 'prodaj'];
const RULING_SIGNALS = ['rjesenj', 'presud', 'zakljucak'];
// Party-submission titles that merely cite a ruling never make the document a
// court ruling by title alone (word-boundary matched on normalized text).
const PARTY_SUBMISSION_TITLE_RE = /\b(?:podnesak|zalba|prijedlog|prigovor|odgovor|molba|ocitovanje|izvjesce|izvjestaj|dopis)\b/;
// A standalone dispositive heading line or ALL-CAPS inline heading line at the top of page 1.
const RULING_HEADING_STANDALONE_RE = /^\s*(?:#{1,3}\s*)?(?:r\s*j\s*e\s*s\s*e\s*n\s*j\s*e|p\s*r\s*e\s*s\s*u\s*d\s*a|z\s*a\s*k\s*l\s*j\s*u\s*c\s*a\s*k)\s*:?\s*$/;
const RULING_HEADING_INLINE_RAW_RE = /^\s*(?:#{1,3}[ \t]+)?(?:R\s*J\s*E\s*[ŠS]\s*E\s*N\s*J\s*E|P\s*R\s*E\s*S\s*U\s*D\s*A|Z\s*A\s*K\s*L\s*J\s*U\s*[ČC]\s*A\s*K)[ \t]+(?=[A-ZČĆĐŠŽ])/u;
// Attachment file names that carry an invoice/cost document, not a schedule:
// an entryTitle schedule signal must not re-lane "Prilog ... Račun ..." (S4-style).
const ATTACHMENT_INVOICE_RE = /\bprilog\b[\s\S]*\b(?:racun|faktura|troskovnik|izvod)\b|\b(?:racun|faktura|troskovnik|izvod)\b[\s\S]*\bprilog\b/;
const SUBSTANTIVE_CUES = [
    'tabularn', 'ugovor', 'ustup', 'cesij', 'nekretnin', 'drazb', 'prodaj',
    'rjesenj', 'presud', 'zakljuc', 'diob', 'trazbin', 'izvod', 'racun',
    'izvjes', 'prigovor', 'zalb',
];
const NOISE_TITLE_SIGNALS = [
    'punomoc', 'osobna iskaznica', 'povratnica', 'dostavnica',
    'potvrda o dostavi', 'potvrda o primitku',
];

function hasDispositiveRulingTitle(title) {
    if (PARTY_SUBMISSION_TITLE_RE.test(title)) return false;
    return RULING_SIGNALS.some((signal) => title.includes(signal));
}

function hasRulingHeader(page1Text) {
    const rawHead = String(page1Text || '').slice(0, 1500);
    if (!rawHead) return false;
    return rawHead.split(/\r?\n/).some((line) => (
        RULING_HEADING_INLINE_RAW_RE.test(line)
        || RULING_HEADING_STANDALONE_RE.test(normalizeText(line))
    ));
}

function hasScheduleTitleSignal(title, fileNameNorm) {
    // Guard entryTitle schedule signals against invoice/cost attachments
    // ("Prilog ... Račun ..."): the attachment itself is not a creditor schedule.
    if (ATTACHMENT_INVOICE_RE.test(fileNameNorm)) return false;
    return SCHEDULE_TITLE_SIGNALS.some((signal) => title.includes(signal));
}

function classifyDocLane({ entryTitle = '', fileName = '', page1Text = '', pageCount = null } = {}) {
    const title = documentSignalText({ entryTitle, fileName });
    const fileNameNorm = normalizeText(fileName);
    const combined = documentSignalText({ entryTitle, fileName, page1Text });
    const pageOne = normalizeText(page1Text);
    // 1. Dispositive judicial documents (Rješenje/Presuda/Zaključak in the
    //    filename/title or as a page-1 heading when not an explicit party submission)
    //    take precedence over body mentions of schedules.
    if (hasDispositiveRulingTitle(title)
        || (!PARTY_SUBMISSION_TITLE_RE.test(title) && hasRulingHeader(page1Text))) {
        return DOC_LANES.COURT_RULING;
    }
    // 2. Creditor schedules: title signal (guarded) or page-1 body signals.
    if (hasScheduleTitleSignal(title, fileNameNorm)
        || SCHEDULE_PAGE_SIGNALS.some((signal) => pageOne.includes(signal))) {
        return DOC_LANES.CREDITOR_SCHEDULE;
    }
    if (ADMIN_SIGNALS.some((signal) => combined.includes(signal))
        || (ADMIN_TITLE_SIGNALS.some((signal) => title.includes(signal))
            && !ADMIN_BLOCKING_CUES.some((cue) => combined.includes(cue)))) {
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
