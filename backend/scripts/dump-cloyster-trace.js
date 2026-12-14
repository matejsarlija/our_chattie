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

function fence(lang, text) {
    const str = String(text ?? '');
    const runs = str.match(/`+/g) || [];
    const maxLen = runs.reduce((m, r) => Math.max(m, r.length), 2);
    const ticks = '`'.repeat(Math.max(3, maxLen + 1));
    return `${ticks}${lang}\n${str}\n${ticks}`;
}

function unpackTruncatedToolArray(raw) {
    const str = String(raw || '');
    const match = str.match(/^\{"([a-zA-Z0-9_]+)":\[/);
    if (!match) return { kind: 'raw', arrayKey: null, items: [], tail: str };
    const arrayKey = match[1];
    const startIdx = match[0].length;
    const items = [];
    let inString = false;
    let escape = false;
    let depth = 0;
    let objStart = -1;
    let lastGoodEnd = startIdx;

    for (let i = startIdx; i < str.length; i += 1) {
        const ch = str[i];
        if (inString) {
            if (escape) escape = false;
            else if (ch === '\\') escape = true;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') {
            inString = true;
            continue;
        }
        if (ch === '{') {
            if (depth === 0) objStart = i;
            depth += 1;
        } else if (ch === '}') {
            depth -= 1;
            if (depth === 0 && objStart !== -1) {
                const parsed = safeJsonParse(str.slice(objStart, i + 1), null);
                if (parsed !== null) items.push(parsed);
                lastGoodEnd = i + 1;
                objStart = -1;
            }
        }
    }
    const tail = str.slice(lastGoodEnd).replace(/^\s*,\s*/, '');
    return { kind: 'truncated_array', arrayKey, items, tail };
}

function formatToolContent(rawContent) {
    const str = typeof rawContent === 'string' ? rawContent : JSON.stringify(rawContent ?? '');
    const parsed = safeJsonParse(str, null);
    if (parsed !== null) {
        return fence('json', JSON.stringify(parsed, null, 2));
    }
    const unpacked = unpackTruncatedToolArray(str);
    if (unpacked.kind === 'truncated_array') {
        const parts = [
            `> [!WARNING]\n> Truncated tool output (${str.length} chars): recovered ${unpacked.items.length} complete \`${unpacked.arrayKey}[]\` item(s) before slice.`,
        ];
        if (unpacked.items.length > 0) {
            parts.push(fence('json', JSON.stringify(unpacked.items, null, 2)));
        }
        if (unpacked.tail) {
            parts.push('**Trailing cut fragment:**', fence('text', unpacked.tail));
        }
        return parts.join('\n\n');
    }
    return fence('text', str);
}

function extractMessagesFromTrace(trace) {
    if (!trace) return [];
    const promptData = safeJsonParse(trace.user_prompt, null);
    if (Array.isArray(promptData)) return promptData;
    if (promptData && Array.isArray(promptData.messages)) return promptData.messages;
    const reqData = safeJsonParse(trace.request_json, null);
    if (reqData && Array.isArray(reqData.messages)) return reqData.messages;
    if (Array.isArray(reqData)) return reqData;
    return [];
}

function extractRawResponseFromTrace(trace) {
    if (!trace) return '';
    if (typeof trace.raw_response === 'string' && trace.raw_response.length > 0) {
        return trace.raw_response;
    }
    return safeJsonParse(trace.response_json, null)?.choices?.[0]?.message?.content || '';
}

function renderTraceMarkdown(run, traces) {
    const queryLabel = run.query || [run.query_type, run.query_value].filter(Boolean).join(': ') || '-';
    const lines = [
        `# Cloyster Trace Dump — Run \`${run.id}\``,
        '',
        `- **Status:** \`${run.status || '-'}\``,
        `- **Query:** \`${queryLabel}\``,
        `- **Created:** \`${run.created_at || '-'}\``,
        `- **Stage-2 Traces:** \`${traces.length}\``,
        '',
    ];

    if (traces.length > 0) {
        lines.push(
            '## Stage-2 Telemetry Summary',
            '',
            '| # | Timestamp | Task | Segment | Model | Provider | Finish | Latency | In | Out | Reasoning | Cost | Status |',
            '|---:|---|---|---|---|---|---|---:|---:|---:|---:|---:|---|',
        );
        traces.forEach((t, i) => {
            const lat = t.latency_ms != null ? `${(t.latency_ms / 1000).toFixed(2)}s` : '-';
            const cost = `\`\$${Number(t.cost_usd || 0).toFixed(5)}\``;
            const status = t.error_message ? `\`${String(t.error_message).slice(0, 80).replace(/\|/g, '/')}\`` : 'OK';
            lines.push(
                `| ${i + 1} | \`${t.created_at || '-'}\` | \`${t.task_type || '-'}\` | \`${t.segment_id || '-'}\` | \`${t.actual_model || t.requested_model || '-'}\` | ${t.actual_provider || '-'} | \`${t.finish_reason || '-'}\` | ${lat} | ${t.input_tokens ?? '-'} | ${t.output_tokens ?? '-'} | ${t.reasoning_tokens ?? '-'} | ${cost} | ${status} |`,
            );
        });
        lines.push('');
    }

    const investigateTraces = traces.filter((t) => t.task_type === 'InvestigateCase');
    const verifyTraces = traces.filter((t) => t.task_type === 'VerifyReport');

    const okInvestigateTraces = investigateTraces.filter((t) => !t.error_message);
    if (investigateTraces.length === 0) {
        lines.push('_No `InvestigateCase` traces found for this run._', '');
    } else if (okInvestigateTraces.length === 0) {
        lines.push('_All `InvestigateCase` attempts failed (see telemetry table above)._', '');
    } else {
        const finalTrace = okInvestigateTraces[okInvestigateTraces.length - 1];
        const messages = extractMessagesFromTrace(finalTrace);
        const traceBySeg = new Map(okInvestigateTraces.filter((t) => t.segment_id).map((t) => [t.segment_id, t]));

        const sysMsg = messages.find((m) => m.role === 'system');
        const firstUser = messages.find((m) => m.role === 'user');
        if (sysMsg || firstUser) {
            lines.push('## Turn 0 — Seed Context', '');
            if (sysMsg?.content) {
                lines.push(`### System Prompt (${String(sysMsg.content).length} chars)`, '', fence('text', sysMsg.content), '');
            }
            if (firstUser?.content) {
                lines.push(`### Case Brief (Initial User Message, ${String(firstUser.content).length} chars)`, '', fence('text', firstUser.content), '');
            }
        }

        let turnNum = 0;
        let idx = 0;
        while (idx < messages.length) {
            const msg = messages[idx];
            if (msg.role !== 'assistant') {
                idx += 1;
                continue;
            }
            turnNum += 1;
            const segMeta = traceBySeg.get(`cloyster-turn-${turnNum}`);
            const metaParts = [
                segMeta?.created_at ? `\`${segMeta.created_at}\`` : null,
                segMeta?.latency_ms != null ? `\`${(segMeta.latency_ms / 1000).toFixed(2)}s\`` : null,
                segMeta?.input_tokens != null ? `in=${segMeta.input_tokens}, out=${segMeta.output_tokens ?? 0}` : null,
                segMeta?.actual_provider ? `provider=${segMeta.actual_provider}` : null,
            ].filter(Boolean);
            lines.push(`## Turn ${turnNum}${metaParts.length ? ` (${metaParts.join(' · ')})` : ''}`, '');
            if (msg.content) {
                lines.push('**Assistant Reasoning Summary:**', '', fence('text', msg.content), '');
            }

            const toolMsgsByCallId = new Map();
            let j = idx + 1;
            while (j < messages.length && messages[j].role === 'tool') {
                toolMsgsByCallId.set(messages[j].tool_call_id, messages[j]);
                j += 1;
            }

            for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
                const fnName = tc.function?.name || tc.name || 'unknown_tool';
                const rawArgs = tc.function?.arguments || tc.arguments || '{}';
                const parsedArgs = safeJsonParse(rawArgs, null);
                const prettyArgs = parsedArgs !== null ? JSON.stringify(parsedArgs, null, 2) : String(rawArgs);
                lines.push(`### Tool Call: \`${fnName}\` (\`${tc.id || '-'}\`)`, '', '**Arguments:**', '', fence('json', prettyArgs), '');
                const toolMsg = toolMsgsByCallId.get(tc.id);
                if (toolMsg) {
                    lines.push('**Result:**', '', formatToolContent(toolMsg.content), '');
                }
            }
            idx = j;
        }

        const finalText = extractRawResponseFromTrace(finalTrace);
        if (finalText) {
            const parsedFinal = safeJsonParse(finalText, null);
            lines.push(`## Final Synthesis Output (\`${finalTrace.segment_id || finalTrace.id}\`)`, '');
            if (parsedFinal && typeof parsedFinal === 'object' && !Array.isArray(parsedFinal.tool_calls)) {
                if (parsedFinal.narrative) {
                    lines.push('### Narrative', '', fence('markdown', parsedFinal.narrative), '');
                }
                for (const key of ['findings', 'openQuestions', 'nextSteps']) {
                    if (Array.isArray(parsedFinal[key]) && parsedFinal[key].length > 0) {
                        lines.push(`### ${key} (${parsedFinal[key].length})`, '', fence('json', JSON.stringify(parsedFinal[key], null, 2)), '');
                    }
                }
            } else {
                lines.push(fence('text', finalText), '');
            }
        }
    }

    verifyTraces.forEach((trace, idx) => {
        const finalText = extractRawResponseFromTrace(trace);
        const verifyMsgs = extractMessagesFromTrace(trace);
        lines.push(
            `## VerifyReport #${idx + 1} (\`${trace.id}\`)`,
            '',
            `- **Model:** \`${trace.actual_model || trace.requested_model || '-'}\` (${trace.actual_provider || '-'})`,
            `- **Tokens:** in=${trace.input_tokens ?? 0}, out=${trace.output_tokens ?? 0}, reasoning=${trace.reasoning_tokens ?? 0}, cost=\`\$${Number(trace.cost_usd || 0).toFixed(5)}\``,
            '',
        );
        if (verifyMsgs.length > 0) {
            lines.push('### Verify Prompt', '');
            verifyMsgs.forEach((m, mIdx) => {
                lines.push(`#### Message ${mIdx + 1} (\`${m.role}\`)`, '', fence('text', m.content || ''), '');
            });
        }
        lines.push('### Verify Verdicts', '', formatToolContent(finalText), '');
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
