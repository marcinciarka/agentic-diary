// Conversation transcripts: turn a Claude Code or Codex session log (JSONL) into a
// short Markdown transcript of what the person typed and visible replies.
// Pure functions, no I/O: the CLI reads the log and encrypts the result.

import path from 'node:path';
import { normalizePath, PathError, isWithin } from './paths.js';
import { fmtTime } from './dates.js';

export const DEFAULT_TRANSCRIPT_PATH = 'transcripts/{YYYY}-{MM}-{DD}-{session}.md';

/** `transcripts` from the config, with defaults; enabled only when exactly true. */
export function transcriptSettings(cfg) {
  const t = cfg?.transcripts && typeof cfg.transcripts === 'object' ? cfg.transcripts : {};
  return { enabled: t.enabled === true, path: typeof t.path === 'string' && t.path.trim() ? t.path : DEFAULT_TRANSCRIPT_PATH };
}

/** Glob that matches every path the template can produce (for contextExclude). */
export function transcriptGlob(template) {
  return template.replace(/\{[A-Za-z]+\}/g, '*');
}

/** Diary path for a session that started on `date` (YYYY-MM-DD, local). */
export function transcriptTarget(template, date, sessionId, fullId = false) {
  const [y, m, d] = date.split('-');
  const p = normalizePath(template
    .replace(/\{YYYY\}/g, y).replace(/\{MM\}/g, m).replace(/\{DD\}/g, d)
    .replace(/\{session\}/g, fullId ? sessionId : sessionId.slice(0, 8)));
  if (isWithin(p, '.diary')) throw new PathError('The transcript path must be outside .diary/.');
  return p;
}

// Harness and tool plumbing inside user messages: dropped with their content.
const DROP_TAGS = [
  'system-reminder', 'local-command-stdout', 'local-command-stderr', 'local-command-caveat',
  'command-message', 'bash-input', 'bash-stdout', 'bash-stderr', 'user-prompt-submit-hook',
  'ide_selection', 'ide_opened_file', 'ide_diagnostics',
];
const DROP_RE = new RegExp(`<(${DROP_TAGS.join('|')})(?:\\s[^>]*)?>[\\s\\S]*?</\\1>`, 'g');
const INTERRUPTED = /^\[Request interrupted by user[^\]]*\]$/;

function tag(text, name) {
  return new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1].trim() ?? '';
}

function userText(text) {
  // A slash command is stored as tags; keep what was typed: "/name args".
  if (text.includes('<command-name>')) return `${tag(text, 'command-name')} ${tag(text, 'command-args')}`.trim();
  const t = text.replace(DROP_RE, '').trim();
  return INTERRUPTED.test(t) ? '' : t;
}

function userParts(content) {
  if (typeof content === 'string') return [userText(content)];
  if (!Array.isArray(content) || content.some((b) => b?.type === 'tool_result')) return [];
  return content.map((b) => {
    if (b?.type === 'text') return userText(String(b.text ?? ''));
    if (b?.type === 'image') return '[image]';
    if (b?.type === 'document') return '[document]';
    return '';
  });
}

function assistantParts(content) {
  if (typeof content === 'string') return [content.trim()];
  if (!Array.isArray(content)) return [];
  return content.filter((b) => b?.type === 'text').map((b) => String(b.text ?? '').trim());
}

/**
 * A message the person sent while Claude was working. Claude Code logs it as a
 * "queued_command" attachment (shown to the model as "The user sent a new
 * message while you were working: …"); `prompt` holds the typed text and any
 * images. Messages from other agents and task notifications use the same
 * attachment type with a different origin, and are not the person's words.
 */
function isMidTurnMessage(o) {
  const a = o.type === 'attachment' ? o.attachment : null;
  return a?.type === 'queued_command' && a.origin?.kind === 'human' && a.commandMode === 'prompt' && !a.isMeta;
}

/**
 * Parse a Claude Code or Codex session log. Keeps text the person typed (plus [image]
 * placeholders, also for messages sent mid-turn) and Claude's visible text.
 * Drops thinking, tool calls, tool results, hook output, other attachments,
 * sidechains and compaction summaries.
 * Consecutive parts from the same speaker are merged into one turn.
 * @returns {{who: 'me'|'claude', at: string, text: string}[]}
 */
export function parseTranscript(jsonl) {
  const turns = [];
  const seen = new Set();
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue; // a line being written while we read, or garbage: skip it
    }
    if (!o || !(o.type === 'user' || o.type === 'assistant' || isMidTurnMessage(o)) || o.isSidechain || o.isMeta || o.isCompactSummary) continue;
    if (o.uuid) {
      if (seen.has(o.uuid)) continue;
      seen.add(o.uuid);
    }
    let who, parts;
    if (o.type === 'attachment') {
      who = 'me';
      parts = userParts(o.attachment.prompt);
    } else if (o.type === 'user') {
      if (o.toolUseResult !== undefined || o.message?.role !== 'user') continue;
      // Background task results arrive as user turns with origin.kind "task-notification". Older logs have no origin.
      if (o.origin && o.origin.kind !== 'human') continue;
      who = 'me';
      parts = userParts(o.message.content);
    } else {
      if (o.isApiErrorMessage || o.message?.model === '<synthetic>') continue;
      who = 'claude';
      parts = assistantParts(o.message?.content);
    }
    const text = parts.filter(Boolean).join('\n\n');
    if (!text) continue;
    const at = typeof o.timestamp === 'string' && !Number.isNaN(Date.parse(o.timestamp)) ? o.timestamp : null;
    const last = turns.at(-1);
    if (last && last.who === who) last.text += `\n\n${text}`;
    else turns.push({ who, at: at ?? last?.at ?? new Date(0).toISOString(), text });
  }
  return turns;
}

// Codex stores the same messages in several forms. Only completed chat
// items distinguish human prompts from injected instructions and context.
export function parseCodexTranscript(log, sessionId, root) {
  const turns = [];
  let verified = false;
  for (const line of log.split('\n')) {
    if (!line.trim()) continue;
    const { type, payload, timestamp } = JSON.parse(line);
    if (type === 'session_meta') {
      if (payload.id !== sessionId || !path.isAbsolute(payload.cwd)) return [];
      const cwd = path.resolve(payload.cwd);
      if (cwd !== root && !cwd.startsWith(root + path.sep)) return [];
      verified = true;
      continue;
    }
    if (!verified || type !== 'event_msg' || payload?.type !== 'item_completed') continue;
    const item = payload.item;
    if (!['UserMessage', 'AgentMessage'].includes(item?.type)) continue;
    const who = item.type === 'UserMessage' ? 'me' : 'codex';
    const text = item.content.filter(c => ['text', 'Text'].includes(c.type) && typeof c.text === 'string')
      .map(c => c.text).join('\n\n');
    if (!text.trim()) continue;
    const last = turns.at(-1);
    if (last?.who === who) last.text += '\n\n' + text;
    else turns.push({ who, at: timestamp, text });
  }
  return turns;
}

/** Markdown: header with date, local time range and session id, then the turns. */
export function renderTranscript(turns, { sessionId, timeZone }) {
  const agent = turns.some(t => t.who === 'codex') ? 'GPT (Codex)' : 'Claude';
  const start = fmtTime(turns[0].at, timeZone);
  const end = fmtTime(turns.at(-1).at, timeZone);
  const day = start.slice(0, 10);
  const when = (t) => (t.startsWith(day) ? t.slice(11) : t);
  const lines = [
    `# Conversation ${day}, ${start.slice(11)}–${when(end)}`,
    '',
    `Session \`${sessionId}\`, ${turns.length} turn(s), times in ${timeZone}. ${agent}'s tool calls and their output are not kept.`,
  ];
  for (const t of turns) {
    lines.push('', `**${t.who === 'me' ? 'Me' : agent}:** _${when(fmtTime(t.at, timeZone))}_`, '', t.text);
  }
  return lines.join('\n') + '\n';
}
