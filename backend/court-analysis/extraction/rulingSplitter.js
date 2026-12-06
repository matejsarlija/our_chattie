'use strict';

const LEGAL_REMEDY = /(?:^|\n)\s*(?:Uputa\s+o\s+pravnom\s+lijeku|Pouka\s+o\s+pravnom\s+lijeku)\b[\s\S]*$/i;
const DISPOSITION = /(?:^|\n)\s*(?:I\s*Z\s*R\s*E\s*K\s*A|IZREKA)\s*:?\s*/i;
const HEADING_DISPOSITION = /(?:^|\n)[ \t]*(?:R\s*J\s*E\s*[ŠS]\s*E\s*N\s*J\s*E|P\s*R\s*E\s*S\s*U\s*D\s*A|Z\s*A\s*K\s*L\s*J\s*U\s*[ČC]\s*A\s*K)[ \t]*:?(?:[ \t]*\n+|\s+$)/iu;
const REASONS = /(?:^|\n)\s*(?:O\s*B\s*R\s*A\s*Z\s*L\s*O\s*Ž\s*E\s*N\s*J\s*E|OBRAZLOŽENJE|OBRAZLOZENJE)\s*:?\s*/i;

function splitCroatianRuling(text) {
    const source = String(text || '').replace(LEGAL_REMEDY, '').trim();
    const obrazlozenje = source.match(REASONS);
    const explicitIzreka = source.match(DISPOSITION);
    const headingMatch = !explicitIzreka ? source.match(HEADING_DISPOSITION) : null;
    const izreka = explicitIzreka
        || (headingMatch && (!obrazlozenje || headingMatch.index < obrazlozenje.index) ? headingMatch : null);
    const sections = [];
    if (!izreka && !obrazlozenje) {
        return { text: `[ZAGLAVLJE]\n${source}`, sections: [{ type: 'header', text: source }] };
    }
    const first = Math.min(...[izreka?.index, obrazlozenje?.index].filter(Number.isFinite));
    const header = source.slice(0, first).trim();
    if (header) sections.push({ type: 'header', text: header });
    let dispositionText = '';
    if (izreka) {
        const start = izreka.index + izreka[0].length;
        const end = obrazlozenje && obrazlozenje.index > izreka.index ? obrazlozenje.index : source.length;
        dispositionText = source.slice(start, end).trim();
        sections.push({ type: 'izreka', text: dispositionText });
    }
    if (obrazlozenje) {
        const start = obrazlozenje.index + obrazlozenje[0].length;
        sections.push({ type: 'obrazlozenje', text: source.slice(start).trim() });
    } else if (izreka && source.slice(izreka.index).trim() && !dispositionText) {
        sections[sections.length - 1].text = source.slice(izreka.index + izreka[0].length).trim();
    }
    const tagged = sections.map((section) => {
        const tag = section.type === 'header' ? 'ZAGLAVLJE' : section.type === 'izreka' ? 'IZREKA' : 'OBRAZLOŽENJE';
        return `[${tag}]\n${section.text}`;
    }).join('\n\n');
    return { text: tagged, sections };
}

module.exports = { splitCroatianRuling };
