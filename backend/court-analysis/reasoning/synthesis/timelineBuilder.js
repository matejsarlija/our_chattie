/**
 * Parses various date formats into a timestamp.
 * Handles:
 * - ISO: YYYY-MM-DD
 * - Croatian: D.M.YYYY, DD.MM.YYYY, with dots, slashes or dashes.
 * - Month names? (Maybe later)
 * @param {string} rawDate 
 * @returns {number|null} timestamp or null
 */
function parseDate(rawDate) {
    if (!rawDate || typeof rawDate !== 'string') return null;
    const value = rawDate.trim();
    if (!value) return null;

    // 1. Try ISO YYYY-MM-DD
    const isoMatch = value.match(/^(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})$/);
    if (isoMatch) {
        const year = parseInt(isoMatch[1], 10);
        const month = parseInt(isoMatch[2], 10);
        const day = parseInt(isoMatch[3], 10);
        const ts = Date.UTC(year, month - 1, day);
        if (!isNaN(ts)) return ts;
    }

    // 2. Try Croatian D.M.YYYY
    const croMatch = value.match(/^(\d{1,2})[.\-/](\d{1,2})[.\-/](\d{2,4})\.?$/);
    if (croMatch) {
        const day = parseInt(croMatch[1], 10);
        const month = parseInt(croMatch[2], 10);
        let yearRaw = parseInt(croMatch[3], 10);
        const year = yearRaw < 100 ? 2000 + yearRaw : yearRaw; // Handle 2-digit years
        
        const ts = Date.UTC(year, month - 1, day);
        if (!isNaN(ts)) return ts;
    }

    // 3. Fallback to Date.parse (often handles YYYY-MM-DD well)
    const fallbackTs = Date.parse(value);
    if (!isNaN(fallbackTs)) return fallbackTs;

    return null;
}

/**
 * Sorts and processes events for the timeline.
 * @param {Array<object>} events 
 * @returns {Array<object>} Sorted events
 */
function buildTimeline(events) {
    if (!Array.isArray(events)) return [];

    const processed = events.map(event => {
        const ts = parseDate(event.date);
        return {
            ...event,
            _ts: ts // Internal timestamp for sorting
        };
    });

    processed.sort((a, b) => {
        if (a._ts !== null && b._ts !== null) {
            return a._ts - b._ts;
        }
        // Place undated events at the end
        if (a._ts === null && b._ts !== null) return 1;
        if (a._ts !== null && b._ts === null) return -1;
        return 0; // Both null, keep original order (stable sort)
    });

    // Remove internal property and return
    return processed.map(({ _ts, ...rest }) => rest);
}

const DEFAULT_MAX_TIMELINE_ENTRIES = 120;
const ATTACHMENT_TITLE_SEGMENT_RE = /^prilog\s+od\s*:/i;

function normalizeTimelineDateKey(rawDate) {
    const ts = parseDate(rawDate);
    if (ts !== null) {
        return new Date(ts).toISOString().slice(0, 10);
    }
    return String(rawDate || '').trim().toLocaleLowerCase('hr-HR');
}

function normalizeTimelineDescriptionKey(value) {
    return String(value || '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '');
}

function cleanEntryTitle(rawTitle) {
    const title = typeof rawTitle === 'string' ? rawTitle.trim() : '';
    if (!title) return '';
    const segments = title.split(';').map((segment) => segment.trim()).filter(Boolean);
    if (segments.length === 0) return title;
    const attachmentSegments = [];
    const mainSegments = [];
    for (const segment of segments) {
        if (ATTACHMENT_TITLE_SEGMENT_RE.test(segment)) attachmentSegments.push(segment);
        else mainSegments.push(segment);
    }
    if (attachmentSegments.length === 0) return title;
    if (mainSegments.length === 0) {
        if (attachmentSegments.length === 1) return title;
        const base = attachmentSegments[0];
        const extraCount = attachmentSegments.length - 1;
        return `${base} (+${extraCount} ${extraCount === 1 ? 'prilog' : 'priloga'})`;
    }
    const count = attachmentSegments.length;
    return `${mainSegments.join('; ')} (+${count} ${count === 1 ? 'prilog' : 'priloga'})`;
}

function selectEvenlySpaced(items, maxEntries) {
    const limit = Number.isFinite(Number(maxEntries)) && Number(maxEntries) > 0
        ? Math.floor(Number(maxEntries))
        : DEFAULT_MAX_TIMELINE_ENTRIES;
    if (!Array.isArray(items) || items.length <= limit) return items;
    if (limit === 1) return [items[0]];
    const last = items.length - 1;
    const selected = [];
    const seen = new Set();
    for (let step = 0; step < limit; step += 1) {
        const index = Math.round((step * last) / (limit - 1));
        if (seen.has(index)) continue;
        seen.add(index);
        selected.push(items[index]);
    }
    return selected;
}

/**
 * Builds a full-span case chronology for reports.
 *
 * Prefers dated `procedural_outcome` facts from `pkg.factLedger` (active,
 * grounded, deduplicated). Falls back to `pkg.entries` across the ENTIRE
 * range (never slicing off older years) with repeated `Prilog od:` title spam
 * collapsed. Large timelines are thinned to earliest + latest + evenly spaced
 * milestones instead of truncating the tail.
 *
 * @param {object} pkg
 * @param {{ maxEntries?: number }} [options]
 * @returns {Array<{ date: string|null, description: string, citations: Array<object> }>}
 */
function buildCaseTimeline(pkg, { maxEntries = DEFAULT_MAX_TIMELINE_ENTRIES } = {}) {
    const max = Number.isFinite(Number(maxEntries)) && Number(maxEntries) > 0
        ? Math.floor(Number(maxEntries))
        : DEFAULT_MAX_TIMELINE_ENTRIES;
    const facts = Array.isArray(pkg?.factLedger) ? pkg.factLedger : [];
    const datedOutcomeFacts = facts.filter((fact) => (
        fact
        && typeof fact === 'object'
        && fact.kind === 'procedural_outcome'
        && parseDate(fact.date) !== null
    ));
    if (datedOutcomeFacts.length > 0) {
        const activeFacts = datedOutcomeFacts.filter((fact) => (
            fact.active !== false
            && fact.isActive !== false
            && fact.superseded !== true
        ));
        const pool = activeFacts.length > 0 ? activeFacts : datedOutcomeFacts;
        const groundedFacts = pool.filter((fact) => fact.grounded !== false);
        const selectedFacts = groundedFacts.length > 0 ? groundedFacts : pool;
        const seen = new Set();
        const events = [];
        for (const fact of selectedFacts) {
            const description = String(
                fact.description || fact.quote || fact.eventType || 'Postupovni događaj',
            ).trim() || 'Postupovni događaj';
            const dedupeKey = `${normalizeTimelineDateKey(fact.date)}|${normalizeTimelineDescriptionKey(description)}`;
            if (seen.has(dedupeKey)) continue;
            seen.add(dedupeKey);
            const fileName = fact.fileName || fact.doc?.fileName || null;
            events.push({
                date: fact.date,
                description,
                citations: [{
                    source: fact.docId || fact.sourceChunkId || 'fact',
                    text: fact.quote || description,
                    ...(fact.docId ? { docId: fact.docId } : {}),
                    ...(fact.sourceChunkId ? { chunkId: fact.sourceChunkId } : {}),
                    ...(fileName ? { fileName } : {}),
                }],
            });
        }
        const orderedFacts = buildTimeline(events);
        return selectEvenlySpaced(orderedFacts, max).map((event) => ({
            date: event.date ?? null,
            description: event.description || 'Postupovni događaj',
            citations: Array.isArray(event.citations) ? event.citations : [],
        }));
    }

    const entries = Array.isArray(pkg?.entries) ? pkg.entries : [];
    if (entries.length === 0) return [];
    const events = entries.map((entry, index) => {
        const cleanedTitle = cleanEntryTitle(entry?.title);
        const text = cleanedTitle || entry?.detailLink || 'Objava bez naslova';
        return {
            date: entry?.date || null,
            description: cleanedTitle || 'Objava',
            citations: [{
                source: entry?.detailLink || `${pkg?.clusterId || 'case'}:entry-${index + 1}`,
                text,
            }],
        };
    });
    const orderedEntries = buildTimeline(events);
    return selectEvenlySpaced(orderedEntries, max).map((event) => ({
        date: event.date ?? null,
        description: event.description || 'Objava',
        citations: Array.isArray(event.citations) ? event.citations : [],
    }));
}

module.exports = {
    buildTimeline,
    parseDate, // Export for testing if needed
    buildCaseTimeline,
};
