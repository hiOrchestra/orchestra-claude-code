// node --test test/hooks.test.js — the Orchestra plugin's hooks, fed the JSON Claude Code sends on stdin,
// against real git repositories and worktrees in a scratch directory.
'use strict';
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');

const HOOK = path.join(__dirname, '..', 'scripts', 'orchestra-hook.js');
const H = require(HOOK);
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orchestra-cc-')));
const DATA = path.join(tmp, 'data');
const ENV = { ...process.env, CLAUDE_PLUGIN_DATA: DATA, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x', ORCHESTRA_ALWAYS_ON: '' };

const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: ENV }).trim();
function repo(name) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'remote', 'add', 'origin', `git@github.com:acme/${name}.git`);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'first');
  return dir;
}
const run = (event, input) => {
  const r = spawnSync('node', [HOOK, event], { input: JSON.stringify(input), encoding: 'utf8', env: ENV });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout) : null;
};
const runAsync = (event, input) => new Promise((ok) => {
  const p = spawn('node', [HOOK, event], { env: ENV });
  let o = '';
  p.stdout.on('data', (d) => { o += d; });
  p.on('close', () => ok(o ? JSON.parse(o) : null));
  p.stdin.end(JSON.stringify(input));
});
const mcp = (tool, input, answer, x = {}) => ({ hook_event_name: 'PostToolUse', tool_name: `mcp__orchestra-staging__${tool}`, tool_input: input, tool_response: [{ type: 'text', text: JSON.stringify(answer) }], ...x });
let n = 0;
const tid = () => `toolu_${++n}`;

/** A commit made as Claude Code would: PreToolUse, the command, PostToolUse. → { pre, post } */
function commit(sid, dir, msg = 'change', { extra = '', agent = null, file = `f${n}.txt` } = {}) {
  const id = tid();
  const command = `git add -A && git commit -q -m "${msg}"${extra}`;
  const base = { session_id: sid, cwd: dir, tool_name: 'Bash', tool_input: { command }, tool_use_id: id, ...(agent ? { agent_id: agent } : {}) };
  const pre = run('PreToolUse', { ...base, hook_event_name: 'PreToolUse' });
  if (pre && pre.hookSpecificOutput && pre.hookSpecificOutput.permissionDecision === 'deny') return { pre };
  fs.writeFileSync(path.join(dir, file), String(Math.random()));
  execFileSync('bash', ['-c', command], { cwd: dir, env: ENV });
  const post = run('PostToolUse', { ...base, hook_event_name: 'PostToolUse', tool_response: { stdout: '', stderr: '' } });
  return { pre, post, sha: git(dir, 'rev-parse', 'HEAD') };
}
const denied = (r) => r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny' ? r.hookSpecificOutput.permissionDecisionReason : null;
const stopNow = (sid, active = false) => run('Stop', { session_id: sid, hook_event_name: 'Stop', stop_hook_active: active });
/** What a stop says: one line of context for the assistant (never a block, never JSON or commit subjects). */
const said = (r) => {
  if (!r) return null;
  assert.strictEqual(r.decision, undefined, 'never a block');
  const line = r.hookSpecificOutput.additionalContext;
  assert.strictEqual(r.hookSpecificOutput.hookEventName, 'Stop');
  assert.strictEqual(line.split('\n').length, 1, 'one line');
  assert.ok(!/[{}]|trabajo_commit/.test(line), `no JSON, no link call: ${line}`);
  return line;
};
const prompt = (sid) => run('UserPromptSubmit', { session_id: sid, hook_event_name: 'UserPromptSubmit', prompt: 'next' });
const ctxOf = (r) => (r && r.hookSpecificOutput && r.hookSpecificOutput.additionalContext) || null;
const focus = (sid, dir, id, agent) => run('PostToolUse', mcp('trabajo_focus', { id }, { focused: { id } }, { session_id: sid, cwd: dir, ...(agent ? { agent_id: agent } : {}) }));
const update = (sid, dir, id) => run('PostToolUse', mcp('trabajo_update', { id, now: 'n', next: 'x', comment: 'c' }, { updated: true }, { session_id: sid, cwd: dir }));
const comment = (sid, dir, id) => run('PostToolUse', mcp('trabajo_comment', { id, body: 'c' }, { commented: true }, { session_id: sid, cwd: dir }));
/** A Bash command as Claude Code runs it: PreToolUse, the command, PostToolUse. */
function bash(sid, dir, command, _why, agent) {
  const base = { session_id: sid, cwd: dir, tool_name: 'Bash', tool_input: { command }, tool_use_id: tid(), ...(agent ? { agent_id: agent } : {}) };
  run('PreToolUse', { ...base, hook_event_name: 'PreToolUse' });
  spawnSync('bash', ['-c', command], { cwd: dir, env: ENV });
  return run('PostToolUse', { ...base, hook_event_name: 'PostToolUse', tool_response: { stdout: '', stderr: '' } });
}
function edit(sid, dir, agent) {
  const file = path.join(dir, 'a.txt');
  fs.appendFileSync(file, 'e');
  return run('PostToolUse', { session_id: sid, cwd: dir, hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: file }, tool_response: { filePath: file }, ...(agent ? { agent_id: agent } : {}) });
}
const sessionFiles = (sid, sub) => { try { return fs.readdirSync(path.join(DATA, 'sessions', sid, sub)); } catch { return []; } };

test('a shell command is read for its git commits: -C, cd, chains, quotes', () => {
  const g = H.gitCommands('cd sub && git -C ../x -c a=b commit -m "a && b; c" ; git push origin HEAD | cat', '/r');
  assert.deepStrictEqual(g.map((x) => [x.sub, x.dir]), [['commit', '/r/x'], ['push', '/r/sub']]);
  assert.deepStrictEqual(H.gitCommands('echo "git commit" && GIT_EDITOR=true git commit --amend', '/r').map((x) => x.sub), ['commit']);
  assert.deepStrictEqual(H.gitCommands('git commit -m "$(cat <<\'EOF\'\nmsg; with && stuff\nEOF\n)"', '/r').map((x) => x.sub), ['commit']);
  assert.deepStrictEqual(H.gitCommands('git status; git log', '/r').map((x) => x.sub), ['status', 'log']);
  assert.deepStrictEqual(H.answerOf([{ type: 'text', text: '{"focused":{"id":"WB-4"}}' }]), { focused: { id: 'WB-4' } });
  assert.deepStrictEqual(H.answerOf({ content: [{ type: 'text', text: '{"a":1}' }] }), { a: 1 });
  assert.strictEqual(H.toolOf('mcp__claude_ai_Orchestra__trabajo_focus'), 'trabajo_focus');
  assert.strictEqual(H.toolOf('mcp__other__list'), null);
});

test('SessionStart says how it works, in one line, with the add-on\'s own version (how the assistant knows it is installed)', () => {
  const r = run('SessionStart', { session_id: 's0', hook_event_name: 'SessionStart' });
  const own = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.claude-plugin', 'plugin.json'), 'utf8')).version;
  assert.match(r.hookSpecificOutput.additionalContext, /trabajo_focus/);
  assert.ok(r.hookSpecificOutput.additionalContext.startsWith(`Orchestra add-on v${own} active:`));
  assert.strictEqual(H.PLUGIN_VERSION, own);
  const market = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.claude-plugin', 'marketplace.json'), 'utf8'));
  assert.strictEqual(market.plugins[0].version || own, own, 'the marketplace entry says the same version');
});

test('inactive in a session that never used Orchestra: commits pass, stopping passes', () => {
  const dir = repo('plain');
  const c = commit('s-plain', dir);
  assert.strictEqual(c.pre, null);
  assert.strictEqual(c.post, null);
  assert.strictEqual(run('Stop', { session_id: 's-plain', hook_event_name: 'Stop', stop_hook_active: false }), null);
  assert.deepStrictEqual(sessionFiles('s-plain', 'commits'), [], 'nothing recorded');
});

test('a commit without a task is denied; with one it passes, is captured, and the exact link call is said; stop says it once', () => {
  const dir = repo('web');
  const sid = 's-one';
  run('PostToolUse', mcp('trabajo_mine', {}, { currentTasks: [] }, { session_id: sid, cwd: dir }));
  // The repo is Orchestra's once a task was taken there (here, then let go).
  focus(sid, dir, 'WB-1');
  run('PostToolUse', mcp('trabajo_focus', { id: 'WB-1', release: true }, { released: [{ id: 'WB-1' }] }, { session_id: sid, cwd: dir }));
  const no = commit(sid, dir);
  assert.match(denied(no.pre), /no task for this commit.*trabajo_focus.*focus: true/s);
  assert.strictEqual(git(dir, 'log', '--format=%s', '-1'), 'first', 'nothing committed');

  run('PostToolUse', mcp('trabajo_focus', { id: 'WB-4' }, { focused: { id: 'WB-4', status: 'in_progress' } }, { session_id: sid, cwd: dir }));
  const ok = commit(sid, dir, 'La portada');
  assert.strictEqual(denied(ok.pre), null);
  const ctx = ok.post.hookSpecificOutput.additionalContext;
  const call = JSON.parse(ctx.split('trabajo_commit ')[1]);
  assert.deepStrictEqual(call, { id: 'WB-4', commits: [{ repo: 'git@github.com:acme/web.git', sha: ok.sha, subject: 'La portada' }] });

  assert.strictEqual(said(stopNow(sid)), 'Orchestra: WB-4 needs its update and 1 commit linked.');
  assert.strictEqual(stopNow(sid, true), null, 'continuing because of a stop hook: never blocked again');
  assert.strictEqual(stopNow(sid), null, 'the same pending state is said once');

  run('PostToolUse', mcp('trabajo_commit', { commits: call.commits }, { id: 'WB-4', results: [{ linked: true }] }, { session_id: sid, cwd: dir }));
  assert.strictEqual(stopNow(sid), null, 'linked; the update was already said');
  run('PostToolUse', mcp('trabajo_update', { id: 'WB-4', now: 'hecha la portada', next: 'el pie' }, { updated: true }, { session_id: sid, cwd: dir }));
  assert.strictEqual(stopNow(sid), null, 'linked and up to date: it may stop');

  // An edit after the update is work again: said once.
  edit(sid, dir);
  assert.strictEqual(said(stopNow(sid)), 'Orchestra: WB-4 needs its update.');
  assert.strictEqual(stopNow(sid), null);
});

test('taking a task and changing nothing never blocks: focus then stop, read-only commands, tests that write nothing tracked', () => {
  const dir = repo('quiet');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'out/\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'ignore');
  const sid = 's-quiet';
  focus(sid, dir, 'QT-1');
  assert.strictEqual(stopNow(sid), null, 'focus then stop');
  bash(sid, dir, 'ls -la && grep -r a . ; cat a.txt | wc -c; git log --oneline -3; git status');
  bash(sid, dir, 'mkdir -p out && echo result > out/report.txt', 'a test writing only ignored output');
  bash(sid, '/', 'cd ' + JSON.stringify(tmp) + ' && echo x > not-a-repo.txt', 'outside any repository');
  assert.strictEqual(stopNow(sid), null, 'nothing real changed');
  assert.deepStrictEqual(sessionFiles(sid, 'changed'), []);
});

test('focus + an edit → one block; after the update no block; more read-only bash → none; a real bash change → once', () => {
  const dir = repo('flow');
  const sid = 's-flow';
  focus(sid, dir, 'FL-1');
  edit(sid, dir);
  assert.strictEqual(said(stopNow(sid)), 'Orchestra: FL-1 needs its update.');
  update(sid, dir, 'FL-1');
  assert.strictEqual(stopNow(sid), null);
  bash(sid, dir, 'cat a.txt; git diff; ls');
  assert.strictEqual(stopNow(sid), null, 'read-only after the update');
  bash(sid, dir, 'echo more >> a.txt');
  assert.match(said(stopNow(sid)), /FL-1 needs its update/);
  assert.strictEqual(stopNow(sid), null, 'once');
  bash(sid, dir, 'echo again >> a.txt', 'a file already modified, modified again');
  assert.strictEqual(stopNow(sid), null, 'still the same pending state since the last update');
  comment(sid, dir, 'FL-1');
  bash(sid, dir, 'echo and-again >> a.txt');
  assert.match(said(stopNow(sid)), /FL-1/, 'a comment brought it up to date; a change after it is new');
});

test('the live sequence (2026-12-11): focus, a subagent works in another repo, stop, update, the subagent goes on, stop → the second stop does not block', () => {
  const main = repo('ops');
  const other = repo('approvals');
  const sid = 's-live';
  focus(sid, main, 'AP-12');
  bash(sid, other, 'grep -n export a.txt', 'subagent reading', 'ag-bg');
  edit(sid, other, 'ag-bg');
  bash(sid, other, 'echo x >> a.txt', 'subagent changing its repo', 'ag-bg');
  assert.strictEqual(stopNow(sid), null, 'first stop: the main conversation changed nothing');
  update(sid, main, 'AP-12');
  edit(sid, other, 'ag-bg');
  bash(sid, other, 'grep -n x a.txt', 'subagent reading', 'ag-bg');
  assert.strictEqual(stopNow(sid), null, 'second stop: no block');
  // Its commits still go to the only task held, and are said once.
  const c = commit(sid, other, 'AP-12: from the subagent', { agent: 'ag-bg' });
  assert.match(c.post.hookSpecificOutput.additionalContext, /"id":"AP-12"/);
  assert.strictEqual(said(stopNow(sid)), 'Orchestra: AP-12 needs its update and 1 commit linked.');
  assert.strictEqual(stopNow(sid), null);
});

test('stop_hook_active: never blocks, even with a new pending state; that state is still said at a later stop', () => {
  const dir = repo('active');
  const sid = 's-active';
  focus(sid, dir, 'AC-1');
  edit(sid, dir);
  assert.strictEqual(stopNow(sid, true), null);
  assert.strictEqual(stopNow(sid, true), null);
  assert.ok(said(stopNow(sid)));
  assert.deepStrictEqual(H.placesOf('cd sub && ls; git -C ../x status', '/r').sort(), ['/r', '/r/sub', '/r/x'].sort());
});

test('the debug log: one line per event, the decision, no tool content', () => {
  const dir = repo('dbg');
  const sid = 's-dbg';
  const env = { ...ENV, ORCHESTRA_HOOK_DEBUG: '1' };
  const r = (ev, input) => spawnSync('node', [HOOK, ev], { input: JSON.stringify(input), encoding: 'utf8', env });
  r('PostToolUse', mcp('trabajo_focus', { id: 'DB-1' }, { focused: { id: 'DB-1' } }, { session_id: sid, cwd: dir }));
  const id = tid();
  const base = { session_id: sid, cwd: dir, tool_name: 'Bash', tool_input: { command: 'echo secret-content >> a.txt' }, tool_use_id: id };
  r('PreToolUse', { ...base, hook_event_name: 'PreToolUse' });
  execFileSync('bash', ['-c', base.tool_input.command], { cwd: dir });
  r('PostToolUse', { ...base, hook_event_name: 'PostToolUse', tool_response: { stdout: 'secret-content' } });
  r('Stop', { session_id: sid, hook_event_name: 'Stop', stop_hook_active: false });
  const raw = fs.readFileSync(path.join(DATA, 'sessions', sid, 'log.jsonl'), 'utf8');
  const lines = raw.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepStrictEqual(lines.map((l) => [l.event, l.decision]), [['PostToolUse', 'took DB-1'], ['PreToolUse', 'printed 1'], ['PostToolUse', 'changed DB-1'], ['Stop', 'remind DB-1']]);
  assert.doesNotMatch(raw, /secret-content/);
});

test('two tasks in two worktrees: each commit goes to the task bound there; elsewhere it is ambiguous and denied; a trailer resolves it', () => {
  const dir = repo('multi');
  const wa = path.join(tmp, 'multi-a');
  const wb = path.join(tmp, 'multi-b');
  git(dir, 'worktree', 'add', '-q', '-b', 'feat-a', wa);
  git(dir, 'worktree', 'add', '-q', '-b', 'feat-b', wb);
  const sid = 's-multi';
  run('PostToolUse', mcp('trabajo_focus', { id: 'WB-4' }, { focused: { id: 'WB-4' } }, { session_id: sid, cwd: wa, agent_id: 'ag-a' }));
  run('PostToolUse', mcp('trabajo_focus', { id: 'WB-5' }, { focused: { id: 'WB-5' } }, { session_id: sid, cwd: wb, agent_id: 'ag-b' }));
  const a = commit(sid, wa, 'in a');
  const b = commit(sid, wb, 'in b');
  assert.match(a.post.hookSpecificOutput.additionalContext, /"id":"WB-4"/);
  assert.match(b.post.hookSpecificOutput.additionalContext, /"id":"WB-5"/);
  const amb = commit(sid, dir, 'in main');
  assert.match(denied(amb.pre), /which task.*WB-4.*WB-5.*Orchestra-Task: /s);
  const tr = commit(sid, dir, 'in main', { extra: ' -m "Orchestra-Task: wb-5"' });
  assert.strictEqual(denied(tr.pre), null);
  assert.match(tr.post.hookSpecificOutput.additionalContext, /"id":"WB-5"/, 'the trailer names it');
  const recs = sessionFiles(sid, 'commits').map((f) => JSON.parse(fs.readFileSync(path.join(DATA, 'sessions', sid, 'commits', f), 'utf8')));
  assert.deepStrictEqual(recs.map((c) => [c.sha, c.task]).sort(), [[a.sha, 'WB-4'], [b.sha, 'WB-5'], [tr.sha, 'WB-5']].sort());
});

test('two subagents committing at the same time: no commit is lost', async () => {
  const dir = repo('para');
  const sid = 's-para';
  const wts = [0, 1, 2, 3].map((i) => { const w = path.join(tmp, `para-${i}`); git(dir, 'worktree', 'add', '-q', '-b', `b${i}`, w); return w; });
  for (const [i, w] of wts.entries()) run('PostToolUse', mcp('trabajo_focus', { id: `PA-${i + 1}` }, { focused: { id: `PA-${i + 1}` } }, { session_id: sid, cwd: w, agent_id: `ag${i}` }));
  // Each subagent: PreToolUse, its commit, then every PostToolUse at once.
  const posts = [];
  const shas = [];
  for (const [i, w] of wts.entries()) {
    const id = tid();
    const base = { session_id: sid, cwd: w, agent_id: `ag${i}`, tool_name: 'Bash', tool_input: { command: 'git commit -qam "x"' }, tool_use_id: id };
    assert.strictEqual(denied(run('PreToolUse', { ...base, hook_event_name: 'PreToolUse' })), null);
    fs.writeFileSync(path.join(w, 'a.txt'), `changed ${i}`);
    execFileSync('bash', ['-c', 'git commit -qam "x"'], { cwd: w, env: ENV });
    shas.push(git(w, 'rev-parse', 'HEAD'));
    posts.push({ ...base, hook_event_name: 'PostToolUse', tool_response: {} });
  }
  await Promise.all(posts.map((p) => runAsync('PostToolUse', p)));
  const recs = sessionFiles(sid, 'commits').map((f) => JSON.parse(fs.readFileSync(path.join(DATA, 'sessions', sid, 'commits', f), 'utf8')));
  assert.deepStrictEqual(recs.map((c) => c.sha).sort(), [...shas].sort());
  assert.deepStrictEqual(recs.map((c) => c.task).sort(), ['PA-1', 'PA-2', 'PA-3', 'PA-4']);
  // The main conversation hears of them on its next prompt, with the exact calls (context only)…
  const told = ctxOf(prompt(sid));
  for (const s of shas) assert.ok(told.includes(s), 'every one waits to be linked');
  // …and the stop says it in one short line.
  assert.strictEqual(said(run('Stop', { session_id: sid, hook_event_name: 'Stop', stop_hook_active: false })), 'Orchestra: PA-1 needs its update and 1 commit linked; PA-2 needs its update and 1 commit linked; PA-3 needs its update and 1 commit linked; PA-4 needs its update and 1 commit linked.');
});

test('a commit followed by a failing command (PostToolUseFailure) is still captured; a released task is not a commit\'s', () => {
  const dir = repo('fail');
  const sid = 's-fail';
  run('PostToolUse', mcp('trabajo_create', { title: 'x', focus: true }, { created: true, focus: true, focused: { id: 'FA-1' }, item: { id: 'FA-1' } }, { session_id: sid, cwd: dir }));
  const id = tid();
  const command = 'git commit -qam "y" && false';
  const base = { session_id: sid, cwd: dir, tool_name: 'Bash', tool_input: { command }, tool_use_id: id };
  assert.strictEqual(run('PreToolUse', { ...base, hook_event_name: 'PreToolUse' }), null);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed');
  spawnSync('bash', ['-c', command], { cwd: dir, env: ENV });
  const post = run('PostToolUseFailure', { ...base, hook_event_name: 'PostToolUseFailure', error: 'Exit code 1' });
  assert.match(post.hookSpecificOutput.additionalContext, /"id":"FA-1"/);
  run('PostToolUse', mcp('trabajo_focus', { id: 'FA-1', release: true }, { released: [{ id: 'FA-1', upToDate: true }], currentTasks: [] }, { session_id: sid, cwd: dir }));
  assert.match(denied(commit(sid, dir).pre), /no task for this commit/);
});

// ── Only in repositories linked to Orchestra (2026-12-11: «will the add-on block me on things unrelated to Orchestra?») ──
const NOTE_RE = /this repo isn't linked to any Orchestra task/;

test('a repo never linked to Orchestra: a commit is never denied, one short note once per repo and session, nothing recorded or reminded', () => {
  const dir = repo('side');
  const sid = 's-side';
  run('PostToolUse', mcp('trabajo_mine', {}, { currentTasks: [] }, { session_id: sid, cwd: dir }));
  const a = commit(sid, dir, 'unrelated');
  assert.strictEqual(denied(a.pre), null);
  assert.match(a.post.hookSpecificOutput.additionalContext, NOTE_RE);
  assert.strictEqual(a.post.hookSpecificOutput.additionalContext.split('\n').length, 1, 'one line');
  const b = commit(sid, dir, 'unrelated again');
  assert.strictEqual(denied(b.pre), null);
  assert.strictEqual(b.post, null, 'never mentioned again in that repo this session');
  edit(sid, dir);
  bash(sid, dir, 'echo y >> a.txt');
  assert.deepStrictEqual(sessionFiles(sid, 'commits'), []);
  assert.strictEqual(stopNow(sid), null, 'an unrelated project never reminds anything at a stop');
  // Even holding a task taken elsewhere: its commits here are not that task's, and edits here are not its work.
  const ops = repo('side-ops');
  focus(sid, ops, 'OPS-1');
  update(sid, ops, 'OPS-1');
  const c = commit(sid, dir, 'still unrelated');
  assert.strictEqual(denied(c.pre), null);
  assert.strictEqual(c.post, null);
  edit(sid, dir);
  assert.strictEqual(stopNow(sid), null);
  // A session that never used Orchestra: not even the note.
  const quiet = commit('s-side-quiet', dir, 'no orchestra here');
  assert.strictEqual(quiet.pre, null);
  assert.strictEqual(quiet.post, null);
});

test('a repo becomes Orchestra\'s once a task is taken there — remembered in a new session, its worktrees too; there a commit without a task is denied', () => {
  const dir = repo('becomes');
  const first = commit('s-bec-1', dir, 'before');
  assert.strictEqual(denied(first.pre), null);
  focus('s-bec-1', dir, 'BC-1');
  const ok = commit('s-bec-1', dir, 'with its task');
  assert.match(ok.post.hookSpecificOutput.additionalContext, /"id":"BC-1"/);
  // A new session, before any Orchestra call: covered from the start.
  const later = commit('s-bec-2', dir, 'next day');
  assert.match(denied(later.pre), /no task for this commit/);
  // A worktree of the same repository (same remote) too.
  const wt = path.join(tmp, 'becomes-wt');
  git(dir, 'worktree', 'add', '-q', '-b', 'feature', wt);
  assert.match(denied(commit('s-bec-3', wt, 'in a worktree').pre), /no task for this commit/);
  // A subject naming a held task, or a trailer, in a repo not linked yet: it is that task's — and the repo becomes Orchestra's.
  const other = repo('becomes-by-subject');
  focus('s-bec-4', dir, 'BC-2');
  const named = commit('s-bec-4', other, 'BC-2: the fix');
  assert.match(named.post.hookSpecificOutput.additionalContext, /"id":"BC-2"/);
  assert.match(denied(commit('s-bec-5', other, 'later').pre), /no task/);
  const repos = JSON.parse(fs.readFileSync(path.join(DATA, 'repos.json'), 'utf8'));
  assert.ok(repos.orchestra.some((r) => r.remote === 'github.com/acme/becomes'), 'kept by its remote');
});

test('a repo the person marked as not Orchestra\'s: never denied, never noted, even after a task is taken there', () => {
  const byPath = repo('private-a');
  const byRemote = repo('private-b');
  const cfg = path.join(DATA, 'config.json');
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(cfg, JSON.stringify({ notOrchestra: [byPath] }));
  const store = path.join(DATA, 'repos.json');
  const before = fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, 'utf8')) : {};
  fs.writeFileSync(store, JSON.stringify({ ...before, notOrchestra: ['git@github.com:acme/private-b.git'] }));
  try {
    const sid = 's-private';
    for (const dir of [byPath, byRemote]) {
      focus(sid, dir, 'PV-1');
      const c = commit(sid, dir, 'mine');
      assert.strictEqual(denied(c.pre), null);
      assert.strictEqual(c.post, null, 'no note, no link call');
      assert.strictEqual(commit('s-private-2', dir, 'mine again').pre, null);
    }
    const repos = JSON.parse(fs.readFileSync(store, 'utf8'));
    assert.ok(!(repos.orchestra || []).some((r) => /private-/.test(r.remote || '')), 'taking a task there did not make it Orchestra\'s');
  } finally {
    fs.rmSync(cfg, { force: true });
  }
});

// ── Versions: Orchestra updated during a session, a newer add-on ───────────────────────────────────────────
test('versions: semver compare', () => {
  assert.ok(H.newer('0.1.3', '0.1.2'));
  assert.ok(H.newer('v1.0.0', '0.9.9'));
  assert.ok(H.newer('0.10.0', '0.9.0'));
  assert.ok(!H.newer('0.1.2', '0.1.2'));
  assert.ok(!H.newer('0.1.1', '0.1.2'));
  assert.ok(!H.newer('', '0.1.2'));
  assert.strictEqual(H.normRemote('git@github.com:Acme/Web.git'), 'github.com/acme/web');
  assert.strictEqual(H.normRemote('https://github.com/acme/web/'), 'github.com/acme/web');
});

test('versions: Orchestra updated mid-session → reconnect, once per new version; a newer add-on → offer it once; overview counts', () => {
  const dir = repo('versions');
  const sid = 's-versions';
  const own = H.PLUGIN_VERSION;
  const ctxOf = (r) => (r && r.hookSpecificOutput && r.hookSpecificOutput.additionalContext) || '';
  const say = (tool, answer) => ctxOf(run('PostToolUse', mcp(tool, {}, { ...answer }, { session_id: sid, cwd: dir })));
  assert.strictEqual(say('overview', { orchestraVersion: 'aaa111', pluginLatest: own }), '', 'first seen, same add-on: nothing');
  assert.strictEqual(say('trabajo_mine', { orchestraVersion: 'aaa111', pluginLatest: own }), '');
  const upd = say('trabajo_list', { orchestraVersion: 'bbb222', pluginLatest: own });
  assert.match(upd, /Orchestra was updated; new tools may exist\. Ask the person to run \/mcp and reconnect Orchestra/);
  assert.strictEqual(say('trabajo_list', { orchestraVersion: 'bbb222', pluginLatest: own }), '', 'once per new version');
  assert.match(say('trabajo_get', { orchestraVersion: 'ccc333' }), /Orchestra was updated/, 'another new version: said again');
  const [maj, min, pat] = own.split('.').map(Number);
  const next = `${maj}.${min}.${pat + 1}`;
  const addon = say('trabajo_mine', { orchestraVersion: 'ccc333', pluginLatest: next });
  assert.ok(addon.includes(`A newer Orchestra add-on (v${next}) exists`));
  assert.ok(addon.includes('claude plugin marketplace update orchestra && claude plugin update orchestra@orchestra'));
  assert.strictEqual(say('trabajo_mine', { orchestraVersion: 'ccc333', pluginLatest: next }), '', 'once a session');
  assert.strictEqual(ctxOf(run('PostToolUse', mcp('trabajo_mine', {}, { pluginLatest: '0.0.1' }, { session_id: 's-versions-old', cwd: dir }))), '', 'an older one: nothing');
  // An answer without versions (an older Orchestra) says nothing.
  assert.strictEqual(ctxOf(run('PostToolUse', mcp('trabajo_mine', {}, { currentTasks: [] }, { session_id: 's-versions-none', cwd: dir }))), '');
});

// ── Pending things told to the assistant, never shown to the person as a problem ─────────────────────────────────────
test('a subagent\'s commit: the subagent gets the link call; the main conversation one line on its next tool, once; handled → no stop', () => {
  const dir = repo('nudge');
  const sid = 's-nudge';
  focus(sid, dir, 'NU-1');
  update(sid, dir, 'NU-1');
  const c = commit(sid, dir, 'from a subagent', { agent: 'ag-n' });
  assert.match(ctxOf(c.post), /trabajo_commit .*"id":"NU-1"/, 'the subagent: its own commit, right after');
  // The subagent's next tools: nothing more for it.
  assert.strictEqual(bash(sid, dir, 'ls', '', 'ag-n'), null);
  // The main conversation's next tool (here, the Agent call returning): one line and the call, once.
  const main = run('PostToolUse', { session_id: sid, cwd: dir, hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_input: {}, tool_response: {} });
  const line = ctxOf(main);
  assert.ok(line.startsWith('Orchestra: link 1 new commit to NU-1; bring NU-1 up to date'), line);
  assert.ok(line.includes(`trabajo_commit {"id":"NU-1","commits":[{"repo":"git@github.com:acme/nudge.git","sha":"${c.sha}"}]}`), 'the exact call, no subject');
  assert.strictEqual(run('PostToolUse', { session_id: sid, cwd: dir, hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_input: {}, tool_response: {} }), null, 'once per state');
  assert.strictEqual(prompt(sid), null, 'already told: not again at the prompt');
  // The assistant handles it: no stop.
  run('PostToolUse', mcp('trabajo_commit', { commits: [{ repo: 'acme/nudge', sha: c.sha }] }, { id: 'NU-1', results: [{ linked: true }] }, { session_id: sid, cwd: dir }));
  update(sid, dir, 'NU-1');
  assert.strictEqual(stopNow(sid), null, 'handled: nothing at the stop');
});

test('at the person\'s next prompt: what the main conversation left, once, as context; the stop then says one short line only if still pending', () => {
  const dir = repo('prompted');
  const sid = 's-prompted';
  focus(sid, dir, 'PR-1');
  edit(sid, dir);
  const p1 = prompt(sid);
  assert.strictEqual(p1.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.strictEqual(ctxOf(p1), 'Orchestra: bring PR-1 up to date (trabajo_update now/next, or close it).');
  assert.strictEqual(prompt(sid), null, 'once');
  assert.strictEqual(said(stopNow(sid)), 'Orchestra: PR-1 needs its update.', 'still pending at the stop: the safety net, one line');
  assert.strictEqual(stopNow(sid), null);
  // A session that never used Orchestra: nothing at a prompt.
  assert.strictEqual(prompt('s-prompted-none'), null);
});

test('a commit this Orchestra will not link (BAD_COMMIT) is handled: one line, never pending again; other refusals stay pending (0.1.4)', () => {
  const dir = repo('unlinkable');
  const sid = 's-unlinkable';
  focus(sid, dir, 'AP-14');
  const c = commit(sid, dir, 'Textos');
  const call = JSON.parse(ctxOf(c.post).split('trabajo_commit ')[1]);
  update(sid, dir, 'AP-14');
  // Production, 2026-12-11: a company's own repo, refused for good.
  const refusal = { id: 'AP-14', linked: false, code: 'BAD_COMMIT', error: 'Only hiOrchestra\'s repos are tracked here (that commit is acme\'s).' };
  // A refusal a retry changes first: still pending.
  run('PostToolUse', mcp('trabajo_commit', { commits: call.commits }, { linked: false, code: 'NO_CURRENT_TASK', error: 'x' }, { session_id: sid, cwd: dir }));
  assert.strictEqual(said(stopNow(sid)), 'Orchestra: AP-14 needs 1 commit linked.', 'NO_CURRENT_TASK: doing it right links it');
  const r = run('PostToolUse', mcp('trabajo_commit', { id: 'AP-14', commits: call.commits }, refusal, { session_id: sid, cwd: dir }));
  assert.strictEqual(ctxOf(r), 'Orchestra: this Orchestra can\'t link that commit yet; leave it in a comment.');
  assert.strictEqual(stopNow(sid), null, 'handled: the stop never asks for it again');
  assert.strictEqual(prompt(sid), null, 'nor the next prompt');
  const again = run('PostToolUse', mcp('trabajo_commit', { id: 'AP-14', commits: call.commits }, refusal, { session_id: sid, cwd: dir }));
  assert.strictEqual(ctxOf(again), null, 'said once');
  // Several at once: only the refused one is handled; the linked one is linked.
  const c2 = commit(sid, dir, 'Más');
  const c3 = commit(sid, dir, 'Y más');
  update(sid, dir, 'AP-14');
  run('PostToolUse', mcp('trabajo_commit', { id: 'AP-14', commits: [{ repo: 'acme/x', sha: c2.sha }, { repo: 'acme/x', sha: c3.sha }] }, { id: 'AP-14', results: [{ linked: false, code: 'BAD_COMMIT' }, { linked: false, code: 'SERVER_ERROR' }] }, { session_id: sid, cwd: dir }));
  assert.strictEqual(said(stopNow(sid)), 'Orchestra: AP-14 needs 1 commit linked.', 'the one that failed otherwise stays pending');
});
