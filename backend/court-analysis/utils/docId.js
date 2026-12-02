'use strict';

const crypto = require('node:crypto');
const path = require('node:path');

function computeDocId(contentHash, file, fallbackIndex = '') {
    return crypto.createHash('sha256')
        .update([
            contentHash || file?.filePath || path.basename(file?.text || 'analysis-doc'),
            file?.sourceDocumentLinkId || file?.documentLinkId || '',
            file?.sourceEntryIndex ?? file?.entryIndex ?? fallbackIndex ?? '',
        ].join('\0'))
        .digest('hex');
}

module.exports = { computeDocId };
