#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const DEFAULT_DB_PATH = path.resolve(__dirname, '../data/analysis/analysis.db');

function parseArgs(argv) {
    const args = { runId: null, latest: false, out: null, db: DEFAULT_DB_PATH };
    for (let i = 2; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--latest') {
            args.latest = true;
        } else if (a === '--out' && argv[i + 1]) {
            args.out = argv[++i];
        } else if (a === '--db' && argv[i + 1]) {
            args.db = path.resolve(argv[++i]);
        } else if (!a.startsWith('-') && !args.runId) {
            args.runId = a;
        }
    }
    return args;
}

function safeJsonParse(raw, fallback = null) {
    if (!raw || typeof raw !== 'string') return fallback;
    try {
        return JSON.parse(raw);
    } catch {
        return fallback;
    }
}

function escapeDollars(text) {
    return String(text ?? '').replace(/\$/g, '\\$');
}

function formatToolContent(rawContent) {
    const str = typeof rawContent === 'string' ? rawContent : JSON.stringify(rawContent ?? '');
    const parsed = safeJsonParse(str, null);
    if (parsed !== null) {
        return ['```json', JSON.stringify(parsed, null, 2), '```'].join('\n');
    }
    return ['```text', str, '```'].join('\n');
}

function renderTraceMarkdown(run, traces) {
    const lines = [
        `# Cloyster Trace Dump — Run \`${run.id}\``,
        '',
        `- **Status:** ${run.status || '-'}`,
        `- **Query:** ${escapeDollars(run.query || '-')}`,
        `- **Created:** ${run.created_at || '-'}`,
        `- **Stage-2 Traces:** ${traces.length}`,
        '',
    ];

    const investigateTraces = traces.filter((t) => t.task_type === 'InvestigateCase');
    const verifyTraces = traces.filter((t) => t.task_type === 'VerifyReport');

    if (investigateTraces.length === 0) {
        lines.push('_No `InvestigateCase` traces found for this run._', '');
    }

    investigateTraces.forEach((trace, idx) => {
        const req = safeJsonParse(trace.request_json, {});
        const res = safeJsonParse(trace.response_json, {});
        const messages = Array.isArray(req?.messages) ? req.messages : [];
        lines.push(
            `## InvestigateCase #${idx + 1} (\`${trace.id}\`)`,
            '',
            `- **Model:** ${trace.actual_model || trace.requested_model || '-'}`,
            `- **Tokens:** in=${trace.input_tokens ?? 0}, out=${trace.output_tokens ?? 0}, cached=${trace.cached_tokens ?? 0}, cost=\$${Number(trace.cost_usd || 0).toFixed(5)}`,
            `- **Finish Reason:** ${trace.finish_reason || '-'}`,
            '',
        );

        if (idx === 0) {
            const sysMsg = messages.find((m) => m.role === 'system');
            if (sysMsg?.content) {
                lines.push('### System Prompt', '', '```text', String(sysMsg.content), '```', '');
            }
            const firstUser = messages.find((m) => m.role === 'user');
            if (firstUser?.content) {
                lines.push('### Case Brief (Initial User Message)', '', '```text', String(firstUser.content), '```', '');
            }
        }

        const turns = messages.filter((m) => m.role === 'assistant' || m.role === 'tool');
        if (turns.length > 0) {
            lines.push('### Conversation Turns', '');
            for (const m of turns) {
                if (m.role === 'assistant') {
                    if (m.content) {
                        lines.push('**Assistant:**', '', escapeDollars(m.content), '');
                    }
                    if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
                        for (const tc of m.tool_calls) {
                            const fnName = tc.function?.name || tc.name || 'unknown_tool';
                            const fnArgs = tc.function?.arguments || tc.arguments || '{}';
                            lines.push(`**Tool Call:** \`${fnName}\` (\`${tc.id || '-'}\`)`, '', '```json', String(fnArgs), '```', '');
                        }
                    }
                } else if (m.role === 'tool') {
                    lines.push(`**Tool Result** (\`${m.tool_call_id || '-'}\`):`, '', formatToolContent(m.content), '');
                }
            }
        }

        const finalText = res?.choices?.[0]?.message?.content || trace.raw_response || '';
        if (finalText) {
            const parsedFinal = safeJsonParse(finalText, null);
            lines.push('### Final Output', '');
            if (parsedFinal && typeof parsedFinal === 'object') {
                if (parsedFinal.narrative) {
                    lines.push('#### Narrative', '', escapeDollars(parsedFinal.narrative), '');
                }
                for (const key of ['findings', 'openQuestions', 'nextSteps']) {
                    if (Array.isArray(parsedFinal[key]) && parsedFinal[key].length > 0) {
                        lines.push(`#### ${key}`, '', '```json', JSON.stringify(parsedFinal[key], null, 2), '```', '');
                    }
                }
            } else {
                lines.push('```text', String(finalText), '```', '');
            }
        }
    });

    verifyTraces.forEach((trace, idx) => {
        const finalText = safeJsonParse(trace.response_json, null)?.choices?.[0]?.message?.content || trace.raw_response || '';
        lines.push(
            `## VerifyReport #${idx + 1} (\`${trace.id}\`)`,
            '',
            `- **Model:** ${trace.actual_model || trace.requested_model || '-'}`,
            `- **Tokens:** in=${trace.input_tokens ?? 0}, out=${trace.output_tokens ?? 0}, cost=\$${Number(trace.cost_usd || 0).toFixed(5)}`,
            '',
            formatToolContent(finalText),
            '',
        );
    });

    return lines.join('\n');
}

function main() {
    const args = parseArgs(process.argv);
    if (!args.runId && !args.latest) {
        console.error('Usage: node backend/scripts/dump-cloyster-trace.js <runId|--latest> [--out path] [--db path]');
        process.exit(1);
    }
    if (!fs.existsSync(args.db)) {
        console.error(`SQLite database not found at: ${args.db}`);
        process.exit(1);
    }

    const db = new Database(args.db, { readonly: true });
    try {
        let run;
        if (args.latest) {
            run = db.prepare(`
                SELECT r.* FROM runs r
                WHERE EXISTS (
                    SELECT 1 FROM llm_traces t
                    WHERE t.run_id = r.id AND t.task_type IN ('InvestigateCase', 'VerifyReport')
                )
                ORDER BY r.created_at DESC LIMIT 1
            `).get() || db.prepare('SELECT * FROM runs ORDER BY created_at DESC LIMIT 1').get();
        } else {
            run = db.prepare('SELECT * FROM runs WHERE id = ?').get(args.runId);
        }

        if (!run) {
            console.error('No matching run found.');
            process.exit(1);
        }

        const traces = db.prepare(`
            SELECT * FROM llm_traces
            WHERE run_id = ? AND task_type IN ('InvestigateCase', 'VerifyReport')
            ORDER BY created_at ASC, id ASC
        `).all(run.id);

        const markdown = renderTraceMarkdown(run, traces);
        if (args.out) {
            fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
            fs.writeFileSync(args.out, markdown, 'utf8');
            console.log(`Wrote ${markdown.length} bytes to ${args.out}`);
        } else {
            process.stdout.write(markdown);
        }
    } finally {
        db.close();
    }
}

if (require.main === module) {
    main();
}

module.exports = { renderTraceMarkdown, parseArgs };
