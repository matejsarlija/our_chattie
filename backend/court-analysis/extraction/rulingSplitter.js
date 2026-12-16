'use strict';

const LEGAL_REMEDY = /(?:^|\n)\s*(?:Uputa\s+o\s+pravnom\s+lijeku|Pouka\s+o\s+pravnom\s+lijeku)\b[\s\S]*$/i;
const DISPOSITION = /(?:^|\n)\s*(?:#{1,6}[ \t]+)?(?:I\s*Z\s*R\s*E\s*K\s*A|IZREKA)\s*:?\s*/i;
const HEADING_DISPOSITION_STANDALONE = /(?:^|\n)[ \t]*(?:#{1,6}[ \t]+)?(?:R\s*J\s*E\s*[ŠS]\s*E\s*N\s*J\s*E|P\s*R\s*E\s*S\s*U\s*D\s*A|Z\s*A\s*K\s*L\s*J\s*U\s*[ČC]\s*A\s*K)[ \t]*:?(?:[ \t]*\n+|\s+$)/iu;
const HEADING_DISPOSITION_INLINE = /(?:^|\n)[ \t]*(?:#{1,6}[ \t]+)?(?:R\s*J\s*E\s*[ŠS]\s*E\s*N\s*J\s*E|P\s*R\s*E\s*S\s*U\s*D\s*A|Z\s*A\s*K\s*L\s*J\s*U\s*[ČC]\s*A\s*K)[ \t]+(?=[A-ZČĆĐŠŽ])/u;
const REASONS = /(?:^|\n)\s*(?:#{1,6}[ \t]+)?(?:O\s*B\s*R\s*A\s*Z\s*L\s*O\s*Ž\s*E\s*N\s*J\s*E|OBRAZLOŽENJE|OBRAZLOZENJE)\s*:?\s*/i;

// Wave 2 — section authority levels: [IZREKA] disposition clauses and
// authoritative schedule/distribution table rows are 'operative'; the
// [OBRAZLOŽENJE] reasoning, contract preambles, and party arguments are
// 'recital'; the caption is 'header'. The tagged text format is unchanged.
function authorityLevelForSection(type) {
    if (type === 'izreka') return 'operative';
    if (type === 'obrazlozenje') return 'recital';
    return 'header';
}

function splitCroatianRuling(text) {
    const source = String(text || '').replace(LEGAL_REMEDY, '').trim();
    const obrazlozenje = source.match(REASONS);
    const explicitIzreka = source.match(DISPOSITION);
    let headingMatch = null;
    if (!explicitIzreka) {
        const candidates = [
            source.match(HEADING_DISPOSITION_STANDALONE),
            source.match(HEADING_DISPOSITION_INLINE),
        ].filter((m) => m && (!obrazlozenje || m.index < obrazlozenje.index));
        candidates.sort((a, b) => a.index - b.index);
        headingMatch = candidates[0] || null;
    }
    const izreka = explicitIzreka || headingMatch;
    const sections = [];
    if (!izreka && !obrazlozenje) {
        return { text: `[ZAGLAVLJE]\n${source}`, sections: [{ type: 'header', authorityLevel: 'header', text: source }] };
    }
    const first = Math.min(...[izreka?.index, obrazlozenje?.index].filter(Number.isFinite));
    const header = source.slice(0, first).trim();
    if (header) sections.push({ type: 'header', authorityLevel: 'header', text: header });
    let dispositionText = '';
    if (izreka) {
        const start = izreka.index + izreka[0].length;
        const end = obrazlozenje && obrazlozenje.index > izreka.index ? obrazlozenje.index : source.length;
        dispositionText = source.slice(start, end).trim();
        sections.push({ type: 'izreka', authorityLevel: 'operative', text: dispositionText });
    }
    if (obrazlozenje) {
        const start = obrazlozenje.index + obrazlozenje[0].length;
        sections.push({ type: 'obrazlozenje', authorityLevel: 'recital', text: source.slice(start).trim() });
    } else if (izreka && source.slice(izreka.index).trim() && !dispositionText) {
        sections[sections.length - 1].text = source.slice(izreka.index + izreka[0].length).trim();
    }
    const tagged = sections.map((section) => {
        const tag = section.type === 'header' ? 'ZAGLAVLJE' : section.type === 'izreka' ? 'IZREKA' : 'OBRAZLOŽENJE';
        return `[${tag}]\n${section.text}`;
    }).join('\n\n');
    return { text: tagged, sections };
}

function remapPageRangesForSplit(originalText, originalPageRanges, taggedText) {
    if (!Array.isArray(originalPageRanges) || originalPageRanges.length === 0) return [];
    const source = String(originalText || '');
    const target = String(taggedText || '');
    if (!target) return [];

    const sectionRe = /\[(ZAGLAVLJE|IZREKA|OBRAZLOŽENJE)\]\n([\s\S]*?)(?=\n\n\[(?:ZAGLAVLJE|IZREKA|OBRAZLOŽENJE)\]\n|$)/g;
    const remapped = [];
    let searchFrom = 0;
    let match;
    while ((match = sectionRe.exec(target)) !== null) {
        const tagPrefixLen = match[1].length + 3;
        const body = match[2];
        if (!body) continue;
        const bodyStartInTarget = match.index + tagPrefixLen;
        let bodyStartInSource = source.indexOf(body, searchFrom);
        if (bodyStartInSource === -1) {
            const firstLine = body.split('\n').find((line) => line.trim().length >= 8)?.trim();
            if (firstLine) bodyStartInSource = source.indexOf(firstLine, searchFrom);
        }
        if (bodyStartInSource === -1) continue;
        const bodyEndInSource = bodyStartInSource + body.length;
        searchFrom = Math.max(searchFrom, bodyStartInSource);

        let firstForSection = true;
        for (const pageRange of originalPageRanges) {
            const overlapStart = Math.max(bodyStartInSource, pageRange.startIndex);
            const overlapEnd = Math.min(bodyEndInSource, pageRange.endIndex);
            if (overlapStart >= overlapEnd) continue;
            remapped.push({
                pageNumber: pageRange.pageNumber,
                startIndex: firstForSection ? match.index : bodyStartInTarget + (overlapStart - bodyStartInSource),
                endIndex: bodyStartInTarget + (overlapEnd - bodyStartInSource),
            });
            firstForSection = false;
        }
    }
    if (remapped.length > 0) return remapped;
    return [{
        pageNumber: originalPageRanges[0].pageNumber || 1,
        startIndex: 0,
        endIndex: target.length,
    }];
}

module.exports = { splitCroatianRuling, remapPageRangesForSplit, authorityLevelForSection };
