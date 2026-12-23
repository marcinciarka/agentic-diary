import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseTranscript, renderTranscript, transcriptGlob, transcriptTarget, DEFAULT_TRANSCRIPT_PATH } from '../src/transcript.js';
import { initVault, runCli, tmpDir } from './helpers.js';

const SESSION = 'abcdef12-3456-7890-abcd-ef1234567890';
const at = (min) => `2026-12-17T10:${String(min).padStart(2, '0')}:00.000Z`;
let n = 0;
const user = (min, content, extra = {}) => ({ type: 'user', uuid: `u${n++}`, timestamp: at(min), message: { role: 'user', content }, ...extra });
const asst = (min, id, content, extra = {}) => ({ type: 'assistant', uuid: `a${n++}`, timestamp: at(min), message: { id, role: 'assistant', content }, ...extra });

// Every kind of line that must not reach the transcript carries the word SECRET.
const FIXTURE = [
  { type: 'attachment', timestamp: at(0), attachment: { type: 'hook_additional_context', content: ['SECRET session-start context'] } },
  user(0, '<system-reminder>SECRET diary context</system-reminder>', { isMeta: true }),
  user(1, '<system-reminder>\nSECRET reminder\n</system-reminder>\nThe doctor said it is borderline, probably nothing.'),
  asst(2, 'm1', [{ type: 'thinking', thinking: 'SECRET thinking' }]),
  asst(2, 'm1', [{ type: 'text', text: 'Noting that.' }]),
  asst(3, 'm1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'SECRET command' } }]),
  user(3, [{ type: 'tool_result', tool_use_id: 't1', content: 'SECRET decrypted diary text' }], { toolUseResult: { stdout: 'SECRET' } }),
  asst(4, 'm2', [{ type: 'text', text: 'Saved to today.' }]),
  user(5, [{ type: 'text', text: 'Here is the scan' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'SECRETBASE64' } }]),
  user(5, 'SECRET expanded skill text', { isMeta: true }),
  user(6, '<command-message>diary</command-message>\n<command-name>/diary</command-name>\n<command-args>lunch with Anna</command-args>'),
  user(6, '<local-command-stdout>SECRET stdout</local-command-stdout>'),
  user(7, '[Request interrupted by user]'),
  user(7, 'SECRET summary of the earlier conversation', { isCompactSummary: true }),
  asst(8, 'm3', [{ type: 'text', text: 'SECRET subagent' }], { isSidechain: true }),
  asst(8, 'm4', [{ type: 'text', text: 'SECRET api error' }], { isApiErrorMessage: true }),
  asst(9, 'm5', [{ type: 'text', text: 'Done.' }]),
  { type: 'summary', summary: 'SECRET title' },
].map((o) => JSON.stringify(o)).join('\n') + '\n{"truncated line';

describe('parseTranscript / renderTranscript', () => {
  test('keeps only typed text and visible assistant text, with an [image] placeholder', () => {
    const turns = parseTranscript(FIXTURE);
    assert.deepEqual(turns.map((t) => [t.who, t.text]), [
      ['me', 'The doctor said it is borderline, probably nothing.'],
      ['claude', 'Noting that.\n\nSaved to today.'],
      ['me', 'Here is the scan\n\n[image]\n\n/diary lunch with Anna'],
      ['claude', 'Done.'],
    ]);
    const md = renderTranscript(turns, { sessionId: SESSION, timeZone: 'Europe/Warsaw' });
    assert.doesNotMatch(md, /SECRET/);
    assert.match(md, /^# Conversation 2026-12-17, 11:01–11:09\n/);
    assert.match(md, new RegExp(`Session \`${SESSION}\``));
    assert.match(md, /\*\*Me:\*\* _11:01_\n\nThe doctor said it is borderline, probably nothing\./);
    assert.match(md, /\*\*Claude:\*\* _11:09_\n\nDone\.\n$/);
  });

  test('keeps messages the person sent mid-turn, drops messages from agents and tasks', () => {
    // Shapes as Claude Code 2.1.27x–2.1.35x logs them: a "queued_command" attachment between tool calls.
    const queued = (min, prompt, extra = {}) => ({
      type: 'attachment', uuid: `q${n++}`, timestamp: at(min), isSidechain: false,
      attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, humanTurn: true, prompt, timestamp: at(min), ...extra },
    });
    const wrapped = (text) => [{ content: [{ type: 'text', text: `<system-reminder>\nThe user sent a new message while you were working:\n${text}\n\nSECRET boilerplate\n</system-reminder>` }] }];
    const lines = [
      user(0, 'Note the appointment.'),
      asst(1, 'm1', [{ type: 'text', text: 'Checking.' }]),
      asst(1, 'm1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'SECRET' } }]),
      { ...queued(2, [{ type: 'text', text: 'Also add the dose: 5 mg, maybe 10.' }]), rendered: wrapped('Also add the dose: 5 mg, maybe 10.') },
      queued(2, [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'SECRETBASE64' } }, { type: 'text', text: 'this one too' }]),
      queued(2, '<teammate-message from="x">SECRET peer</teammate-message>', { origin: { kind: 'peer' }, isMeta: true, humanTurn: undefined }),
      queued(2, '<task-notification>SECRET task</task-notification>', { origin: { kind: 'task-notification' }, commandMode: 'task-notification', humanTurn: undefined }),
      user(3, [{ type: 'tool_result', tool_use_id: 't1', content: 'SECRET tool output' }], { toolUseResult: { stdout: 'SECRET' } }),
      asst(4, 'm2', [{ type: 'text', text: 'Added.' }]),
      user(5, '<task-notification>SECRET background task done</task-notification>', { origin: { kind: 'task-notification' } }),
    ].map((o) => JSON.stringify(o)).join('\n');
    const turns = parseTranscript(lines);
    assert.deepEqual(turns.map((t) => [t.who, t.at, t.text]), [
      ['me', at(0), 'Note the appointment.'],
      ['claude', at(1), 'Checking.'],
      ['me', at(2), 'Also add the dose: 5 mg, maybe 10.\n\n[image]\n\nthis one too'],
      ['claude', at(4), 'Added.'],
    ]);
    assert.doesNotMatch(renderTranscript(turns, { sessionId: SESSION, timeZone: 'UTC' }), /SECRET/);
  });

  test('duplicate lines (same uuid) count once; times past midnight get the date', () => {
    const lines = [
      { ...user(0, 'hi'), uuid: 'same' }, { ...user(0, 'hi'), uuid: 'same' },
      { ...asst(1, 'm', [{ type: 'text', text: 'late' }]), timestamp: '2026-12-18T00:30:00.000Z' },
    ].map((o) => JSON.stringify(o)).join('\n');
    const turns = parseTranscript(lines);
    assert.equal(turns[0].text, 'hi');
    const md = renderTranscript(turns, { sessionId: SESSION, timeZone: 'UTC' });
    assert.match(md, /10:00–2026-12-18 00:30/);
    assert.equal(transcriptTarget(DEFAULT_TRANSCRIPT_PATH, '2026-12-17', SESSION), 'transcripts/2026-12-17-abcdef12.md');
    assert.equal(transcriptGlob(DEFAULT_TRANSCRIPT_PATH), 'transcripts/*-*-*-*.md');
    assert.throws(() => transcriptTarget('.diary/{session}.md', '2026-12-17', SESSION), /outside \.diary/);
  });
});

describe('diary transcript --hook', () => {
  function setup({ enable = true } = {}) {
    const ctx = initVault();
    const home = tmpDir('diary-claude-');
    const projects = path.join(home, 'projects', '-proj');
    fs.mkdirSync(projects, { recursive: true });
    const env = { CLAUDE_CONFIG_DIR: home };
    const run = (args, opts = {}) => runCli(args, { vault: ctx.dir, key: ctx.key, env, ...opts });
    assert.equal(run(['config', 'timezone', 'UTC']).code, 0);
    if (enable) assert.equal(run(['config', 'transcripts', '{"enabled": true}']).code, 0);
    const log = path.join(projects, `${SESSION}.jsonl`);
    fs.writeFileSync(log, FIXTURE);
    const hook = (p = log, opts = {}) => run(['transcript', '--hook'], { input: JSON.stringify({ session_id: SESSION, transcript_path: p, hook_event_name: 'Stop' }), ...opts });
    const files = () => JSON.parse(run(['ls', '-r', '--json']).stdout).filter((e) => e.path.startsWith('transcripts/') && e.kind === 'file');
    return { ctx, home, projects, log, run, hook, files };
  }

  test('Codex Stop updates only the matching session and excludes tools and injected context', () => {
    const s = setup();
    const dir = path.join(s.home, 'sessions');
    fs.mkdirSync(dir);
    const log = path.join(dir, 'rollout.jsonl');
    const hook = (id, file = log) => s.run(['transcript', '--hook', '--codex'], {
      env: { CODEX_HOME: s.home },
      input: JSON.stringify({ session_id: id, transcript_path: file }),
    });
    const message = (type, text) => ({ type: 'event_msg', timestamp: at(1), payload: {
      type: 'item_completed', item: { type, content: [{ type: 'text', text }] },
    } });
    const write = (id, cwd = process.cwd()) => fs.writeFileSync(log, [
      { type: 'session_meta', payload: { id, cwd } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: 'SECRET' } },
      message('UserMessage', 'hello'), message('CommandExecution', 'SECRET'),
      message('AgentMessage', 'welcome'),
    ].map(row => JSON.stringify(row)).join('\n'));
    write(SESSION, s.home);
    assert.equal(hook(SESSION).stdout, '');
    write(SESSION);
    assert.match(hook(SESSION, s.log).stderr, /refused/);
    assert.equal(hook(SESSION + '2').stdout, '');
    assert.match(hook(SESSION).stdout, /saved .*2 turns/);
    assert.match(hook(SESSION).stdout, /up to date/);
    fs.appendFileSync(log, '\n' + JSON.stringify(message('UserMessage', 'again')));
    assert.match(hook(SESSION).stdout, /saved .*3 turns/);
    const saved = s.run(['cat', '--raw', s.files()[0].path]).stdout;
    assert.match(saved, /hello.*GPT \(Codex\).*welcome.*again/s);
    assert.doesNotMatch(saved, /SECRET/);
    write(SESSION + '2');
    assert.match(hook(SESSION + '2').stdout, /saved/);
    assert.equal(s.files().length, 2);
  });

  test('saves an encrypted transcript, prints no content, and a second run changes nothing', () => {
    const s = setup();
    const r1 = s.hook();
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(r1.stdout, 'transcript: saved (4 turns)\n');
    assert.equal(r1.stderr, '');
    const first = s.run(['cat', '--raw', 'transcripts/2026-12-17-abcdef12.md']).stdout;
    assert.match(first, /borderline, probably nothing/);
    assert.doesNotMatch(first, /SECRET/);
    const [meta] = s.files();
    const r2 = s.hook();
    assert.equal(r2.code, 0);
    assert.equal(r2.stdout, 'transcript: up to date (4 turns)\n');
    assert.equal(s.run(['cat', '--raw', 'transcripts/2026-12-17-abcdef12.md']).stdout, first);
    assert.deepEqual(s.files(), [meta], 'one file, not rewritten');
    // No plaintext reached the vault directory.
    for (const f of fs.readdirSync(path.join(s.ctx.dir, 'd'))) {
      assert.ok(!fs.readFileSync(path.join(s.ctx.dir, 'd', f)).includes('borderline'));
    }
  });

  test('does nothing when disabled, locked, or the log is missing or empty', () => {
    const off = setup({ enable: false });
    const r = off.hook();
    assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', '']);
    assert.deepEqual(off.files(), []);

    const s = setup();
    const locked = s.hook(s.log, { key: undefined });
    assert.deepEqual([locked.code, locked.stdout, locked.stderr], [0, '', '']);
    const missing = s.hook(path.join(s.projects, 'gone.jsonl'));
    assert.deepEqual([missing.code, missing.stdout, missing.stderr], [0, '', '']);
    fs.writeFileSync(s.log, '');
    const empty = s.hook();
    assert.deepEqual([empty.code, empty.stdout, empty.stderr], [0, '', '']);
    const noInput = s.run(['transcript', '--hook'], { input: 'not json SECRET' });
    assert.equal(noInput.code, 0);
    assert.doesNotMatch(noInput.stdout + noInput.stderr, /SECRET/);
    assert.deepEqual(s.files(), []);
    assert.equal(s.run(['transcript']).code, 2, 'only runs as a hook');
  });

  test('refuses logs outside the Claude Code projects folder, non-.jsonl files and symlinks', () => {
    const s = setup();
    const outside = path.join(tmpDir(), `${SESSION}.jsonl`);
    fs.writeFileSync(outside, FIXTURE);
    const txt = path.join(s.projects, 'notes.txt');
    fs.writeFileSync(txt, FIXTURE);
    const link = path.join(s.projects, 'link.jsonl');
    fs.symlinkSync(outside, link);
    const dirLink = path.join(s.home, 'projects', 'linked');
    fs.symlinkSync(path.dirname(outside), dirLink);
    for (const p of [outside, txt, link, path.join(dirLink, `${SESSION}.jsonl`), 'relative.jsonl']) {
      const r = s.hook(p);
      assert.equal(r.code, 0, p);
      assert.equal(r.stdout, '', p);
      assert.match(r.stderr, /refused/, p);
      assert.doesNotMatch(r.stderr, /borderline|SECRET/);
    }
    const bad = s.run(['transcript', '--hook'], { input: JSON.stringify({ session_id: '../../x', transcript_path: s.log }) });
    assert.match(bad.stderr, /invalid session_id/);
    assert.deepEqual(s.files(), []);
  });

  test('diary context skips transcripts; search still finds them', () => {
    const s = setup();
    s.hook();
    assert.doesNotMatch(s.run(['context']).stdout, /borderline/);
    assert.match(s.run(['search', 'borderline']).stdout, /^transcripts\/2026-12-17-abcdef12\.md:/m);
  });

  test('config transcripts is validated', () => {
    const s = setup({ enable: false });
    for (const bad of ['true', '{"enabled": "yes"}', '{"enabled": true, "x": 1}', '{"enabled": true, "path": "t/{YYYY}.md"}', '{"enabled": true, "path": ".diary/{session}.md"}', '{"enabled": true, "path": "../{session}.md"}']) {
      assert.notEqual(s.run(['config', 'transcripts', bad]).code, 0, bad);
    }
    assert.equal(s.run(['config', 'transcripts', '{"enabled": true, "path": "talks/{YYYY}/{session}.md"}']).code, 0);
    assert.equal(s.hook().code, 0);
    assert.equal(s.files().length, 0);
    assert.match(s.run(['ls', '-r']).stdout, /^talks\/2026\/abcdef12\.md/m);
  });
});
