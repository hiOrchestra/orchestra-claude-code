#!/usr/bin/env node
'use strict';
/**
 * Orchestra's hooks for Claude Code: keep the coding assistant's work in Orchestra, almost unperceivable to the person
 * and light on the assistant.
 *
 * The assistant works for a person through Orchestra's MCP. This plugin holds NO credentials and never calls Orchestra:
 * it watches the assistant's own calls and steers it —
 *   - only in an Orchestra repository: one where a task was taken (trabajo_focus, or trabajo_create focus: true) or a
 *     commit was linked, remembered across sessions (repos.json in the data folder, by top level and remote), unless
 *     the person listed it as not Orchestra's (config notOrchestra, or repos.json notOrchestra). Any other repository
 *     is never blocked: a commit there gets one line, once per repository and session, saying how to link it if it is
 *     the company's work. Outside git: nothing, ever;
 *   - PostToolUse on the Orchestra tools (mcp__<server>__trabajo_*, overview): records the tasks it took, bound to
 *     where it took them (repo top level, branch, subagent), the ones it brought up to date (trabajo_update now / next
 *     / status / result / comment, trabajo_comment), the commits it linked (trabajo_commit); and the versions the
 *     answers carry (orchestraVersion, pluginLatest): Orchestra updated during the session → reconnect, once per new
 *     version; a newer add-on → offer the update, once per session;
 *   - PreToolUse on Bash: a `git commit` in an Orchestra repository — which task is it for? A trailer «Orchestra-Task:
 *     WB-4» in the command, else the one task bound to that repo and branch, else the one this subagent took, else the
 *     only task held. None, or several: denied, saying how. And, for every command, a cheap fingerprint of the
 *     Orchestra working trees it may touch (HEAD + `git status --porcelain=v1 -z` + each listed path's size and mtime);
 *   - PostToolUse (and PostToolUseFailure) on Bash: the new commits, each with its task, and the exact trabajo_commit
 *     call to make now. A command is work on a task only by its effect: a commit, or a working tree whose fingerprint
 *     changed. Read-only commands (ls, grep, git log, tests that write nothing tracked) never are. Edit / Write /
 *     MultiEdit / NotebookEdit inside an Orchestra repository are;
 *   - which task receives that work: the one bound to the repo and branch where it happened, else the only one this
 *     same agent (the main conversation, or a subagent) took. A subagent working elsewhere never makes the main
 *     conversation's task stale;
 *   - what is left pending (commits not linked yet, a task with changes after its last update — by a sequence number,
 *     not the clock) is told to the assistant only, as additionalContext the person never sees as a problem, once per
 *     pending state: on the main conversation's next tool (what subagents left: their commits, tasks they changed —
 *     also when an Agent / Task call returns), and at the person's next prompt (UserPromptSubmit: all of it). Never
 *     into a subagent's context but for its own commits right after it commits;
 *   - Stop, the last safety net: what is still pending in ONE short line («Orchestra: WB-4 needs its update and 3
 *     commits linked.»), no JSON, no subjects, once per pending state, as additionalContext (not a block: the person
 *     sees «Stop hook says», never «reported a problem»). Never when stop_hook_active. Taking a task and changing
 *     nothing never says anything. Subagents are never stopped;
 *   - SessionStart: one line — the add-on and its version, and how it works.
 *
 * State, per session (subagents' hooks carry their parent's session_id, and their own agent_id): a directory of small
 * files, each written whole (temporary file + rename), one per task, per commit, per pending command — parallel
 * subagents never overwrite each other's records.
 *   <CLAUDE_PLUGIN_DATA or tmp/orchestra-claude-code>/sessions/<session_id>/
 *     active                 the session uses Orchestra
 *     seq                    the session's sequence counter (incremented under seq.lock)
 *     tasks/<ID>.json        a task held: { id, company, cwd, toplevel, branch, agentId, at }
 *     changed/<ID>           the sequence number of its last real change
 *     uptodate/<ID>          the sequence number of its last update
 *     commits/<sha>.json     a commit made here: { sha, repo, url, subject, task, toplevel, branch, at, linked }
 *     pending/<tool_use_id>.json  a Bash command about to run: { commits: [{ dir, toplevel, branch, head, task }], prints }
 *     stop.json              { said }: the pending things (commit shas, task@update) already said once at a stop
 *     told.json              { said }: the pending things already told to the main conversation (context)
 *     changedby/<ID>         who made its last real change: main, or the subagent's id
 *     noted/<repo>           a commit in a repository not linked to Orchestra was noted once (this session)
 *     versions.json          { first, said: [versions], addon }: Orchestra's version first seen, what was said
 *     log.jsonl              with ORCHESTRA_HOOK_DEBUG=1 (or config debug: true): one line per event — event, tool,
 *                            agent, decision; never any tool content
 * Across sessions: <data>/repos.json — { orchestra: [{ toplevel, remote }], notOrchestra: [{ toplevel, remote }] }.
 *
 * Usage: node orchestra-hook.js <SessionStart|UserPromptSubmit|PreToolUse|PostToolUse|PostToolUseFailure|Stop>  (the hook's JSON on stdin)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ID_RE = /^[A-Za-z][A-Za-z0-9]{1,5}-\d{1,6}$/;
const TRAILER_RE = /Orchestra-Task:\s*([A-Za-z][A-Za-z0-9]{1,5}-\d{1,6})\b/i;
const EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

// ── Where things are ──────────────────────────────────────────────────────────────────────────────────────────────
const baseDir = () => process.env.CLAUDE_PLUGIN_DATA || path.join(os.tmpdir(), 'orchestra-claude-code');
const safe = (s) => String(s || 'none').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
const sessionDir = (sid) => path.join(baseDir(), 'sessions', safe(sid));

function config() {
  const files = [process.env.ORCHESTRA_CLAUDE_CODE_CONFIG, path.join(baseDir(), 'config.json')].filter(Boolean);
  for (const f of files) { try { return JSON.parse(fs.readFileSync(f, 'utf8')) || {}; } catch { /* next */ } }
  return {};
}

/** This add-on's own version (its plugin.json). */
const PLUGIN_VERSION = (() => {
  try { return String(JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.claude-plugin', 'plugin.json'), 'utf8')).version || '0.0.0'); } catch { return '0.0.0'; }
})();
/** a > b, by their numeric major.minor.patch (anything after them ignored). Pure. */
function newer(a, b) {
  const parts = (v) => String(v || '').trim().replace(/^v/i, '').split(/[.+-]/).slice(0, 3).map((x) => parseInt(x, 10) || 0);
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

// ── Small files, written whole ────────────────────────────────────────────────────────────────────────────────────
function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, typeof value === 'string' ? value : JSON.stringify(value));
  fs.renameSync(tmp, file);
}
function read(file, fallback = null) {
  try { const t = fs.readFileSync(file, 'utf8'); try { return JSON.parse(t); } catch { return t; } } catch { return fallback; }
}
function list(dir) {
  try { return fs.readdirSync(dir).filter((f) => !f.endsWith('.tmp')); } catch { return []; }
}
const rm = (file) => { try { fs.unlinkSync(file); } catch { /* gone already */ } };
const norm = (id) => String(id || '').trim().toUpperCase();
const pause = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no wait */ } };

/** The next number of the session's sequence: hooks of parallel subagents each get their own, in order. */
function nextSeq(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, 'seq.lock');
  const file = path.join(dir, 'seq');
  for (let i = 0; i < 400; i++) {
    let fd;
    try { fd = fs.openSync(lock, 'wx'); } catch {
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 2000) rm(lock); } catch { /* gone */ }
      pause(5);
      continue;
    }
    try {
      const n = (Number(read(file)) || 0) + 1;
      write(file, String(n));
      return n;
    } finally { fs.closeSync(fd); rm(lock); }
  }
  // Never stuck: a number past any taken so far.
  const n = (Number(read(file)) || 0) + 1;
  write(file, String(n));
  return n;
}

function State(sid) {
  const dir = sessionDir(sid);
  const seqOf = (sub, id) => Number(read(path.join(dir, sub, safe(norm(id))))) || 0;
  return {
    dir,
    isActive: () => fs.existsSync(path.join(dir, 'active')) || config().alwaysOn === true || process.env.ORCHESTRA_ALWAYS_ON === '1',
    activate: () => { if (!fs.existsSync(path.join(dir, 'active'))) write(path.join(dir, 'active'), String(Date.now())); },
    tasks: () => list(path.join(dir, 'tasks')).map((f) => read(path.join(dir, 'tasks', f))).filter((t) => t && t.id),
    putTask: (t) => write(path.join(dir, 'tasks', `${safe(norm(t.id))}.json`), { ...t, id: norm(t.id) }),
    dropTask: (id) => rm(path.join(dir, 'tasks', `${safe(norm(id))}.json`)),
    changed: (id, by) => { const n = nextSeq(dir); write(path.join(dir, 'changedby', safe(norm(id))), by || 'main'); write(path.join(dir, 'changed', safe(norm(id))), String(n)); return n; },
    changedBy: (id) => { const b = read(path.join(dir, 'changedby', safe(norm(id)))); return b ? String(b) : 'main'; },
    uptodate: (id) => { const n = nextSeq(dir); write(path.join(dir, 'uptodate', safe(norm(id))), String(n)); return n; },
    changedIds: () => list(path.join(dir, 'changed')),
    changedSeq: (id) => seqOf('changed', id),
    uptodateSeq: (id) => seqOf('uptodate', id),
    commits: () => list(path.join(dir, 'commits')).map((f) => read(path.join(dir, 'commits', f))).filter((c) => c && c.sha),
    putCommit: (c) => write(path.join(dir, 'commits', `${safe(c.sha)}.json`), c),
    pending: (tid) => read(path.join(dir, 'pending', `${safe(tid)}.json`)),
    putPending: (tid, v) => write(path.join(dir, 'pending', `${safe(tid)}.json`), v),
    dropPending: (tid) => rm(path.join(dir, 'pending', `${safe(tid)}.json`)),
    stop: () => read(path.join(dir, 'stop.json'), {}) || {},
    putStop: (v) => write(path.join(dir, 'stop.json'), v),
    told: () => { const t = read(path.join(dir, 'told.json'), {}); return t && Array.isArray(t.said) ? t.said : []; },
    tell: (keys) => { if (!keys.length) return; const t = read(path.join(dir, 'told.json'), {}); const said = t && Array.isArray(t.said) ? t.said : []; write(path.join(dir, 'told.json'), { said: [...new Set([...said, ...keys])].slice(-500) }); },
  };
}

/** ORCHESTRA_HOOK_DEBUG=1: one JSON line per event — what it was and what was decided, never what a tool carried. */
function debugLog(h, ev, decision) {
  if (process.env.ORCHESTRA_HOOK_DEBUG !== '1' && config().debug !== true) return;
  if (!h.session_id) return;
  try {
    const dir = sessionDir(h.session_id);
    if (!fs.existsSync(dir)) return; // a session that never used Orchestra leaves nothing behind
    const seq = Number(read(path.join(dir, 'seq'))) || 0;
    fs.appendFileSync(path.join(dir, 'log.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), seq, event: ev, tool_name: h.tool_name || null, agent_id: h.agent_id || null, tool_use_id: h.tool_use_id || null, stop_hook_active: ev === 'Stop' ? !!h.stop_hook_active : undefined, decision: decision || 'none' })}\n`);
  } catch { /* never fails the hook */ }
}

// ── git ───────────────────────────────────────────────────────────────────────────────────────────────────────────
function gitRaw(dir, args) {
  try { return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, maxBuffer: 32 * 1024 * 1024 }); } catch { return null; }
}
function git(dir, args) { const r = gitRaw(dir, args); return r == null ? null : r.trim(); }
const where = (dir) => {
  const toplevel = dir && fs.existsSync(dir) ? git(dir, ['rev-parse', '--show-toplevel']) : null;
  return { toplevel: toplevel ? fs.realpathSync(toplevel) : null, branch: toplevel ? git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']) : null };
};
function remoteOf(toplevel) {
  const origin = git(toplevel, ['remote', 'get-url', 'origin']);
  if (origin) return origin;
  const first = (git(toplevel, ['remote']) || '').split('\n').filter(Boolean)[0];
  return first ? git(toplevel, ['remote', 'get-url', first]) : null;
}
/**
 * A cheap fingerprint of a working tree: HEAD, `git status --porcelain=v1 -z`, and the size and mtime of every path
 * it lists (a file already modified and modified again changes no status line, but changes its mtime).
 */
function fingerprint(toplevel) {
  const status = gitRaw(toplevel, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=dirty']);
  if (status == null) return null;
  const head = git(toplevel, ['rev-parse', '-q', '--verify', 'HEAD']) || '';
  const h = crypto.createHash('sha1').update(head).update('\0').update(status);
  const entries = status.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.length < 4) continue;
    const p = e.slice(3);
    if (e[0] === 'R' || e[0] === 'C') i += 1; // the rename's origin comes next
    try { const s = fs.lstatSync(path.join(toplevel, p)); h.update(`\0${p}\0${s.size}\0${s.mtimeMs}`); } catch { h.update(`\0${p}\0-`); }
  }
  return h.digest('hex');
}

// ── Which repositories are Orchestra's (remembered across sessions) ─────────────────────────────────────────────────
const reposFile = () => path.join(baseDir(), 'repos.json');
/** A remote as one comparable string: git@github.com:acme/web.git, https://github.com/acme/web → github.com/acme/web. */
function normRemote(u) {
  if (!u) return null;
  const s = String(u).trim().replace(/\/+$/, '').replace(/\.git$/i, '')
    .replace(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?/i, '')
    .replace(/^[^@/\s]+@([^:/\s]+):/, '$1/');
  return s ? s.toLowerCase() : null;
}
const realOr = (p) => { try { return fs.realpathSync(String(p).replace(/^~(?=\/|$)/, os.homedir())); } catch { return String(p); } };
/** Is this entry (a { toplevel, remote } record, or a path or remote the person wrote) the repository r? */
function sameRepo(e, r) {
  if (!e || !r) return false;
  if (typeof e === 'string') {
    if (e.startsWith('/') || e.startsWith('~')) return realOr(e) === r.toplevel;
    return !!r.remote && normRemote(e) === r.remote;
  }
  return (!!e.toplevel && e.toplevel === r.toplevel) || (!!e.remote && !!r.remote && normRemote(e.remote) === r.remote);
}
const repoOf = (toplevel) => ({ toplevel, remote: normRemote(remoteOf(toplevel)) });
function repoStore() {
  const s = read(reposFile(), {});
  return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
}
/**
 * 'orchestra' (a task was taken there or a commit linked, any session; or alwaysOn), 'not' (the person said it is not
 * Orchestra's: config notOrchestra or repos.json notOrchestra — that wins), or 'other'. null outside git.
 */
function repoKind(toplevel) {
  if (!toplevel) return null;
  const r = repoOf(toplevel);
  const store = repoStore();
  const cfg = config();
  const not = [...(Array.isArray(cfg.notOrchestra) ? cfg.notOrchestra : []), ...(Array.isArray(store.notOrchestra) ? store.notOrchestra : [])];
  if (not.some((e) => sameRepo(e, r))) return 'not';
  if (cfg.alwaysOn === true || process.env.ORCHESTRA_ALWAYS_ON === '1') return 'orchestra';
  return (Array.isArray(store.orchestra) ? store.orchestra : []).some((e) => sameRepo(e, r)) ? 'orchestra' : 'other';
}
/** A repository becomes Orchestra's (unless the person said it is not). → true when it was not yet. */
function markOrchestra(toplevel) {
  if (!toplevel || repoKind(toplevel) !== 'other') return false;
  const r = repoOf(toplevel);
  const store = repoStore();
  const list = Array.isArray(store.orchestra) ? store.orchestra : [];
  write(reposFile(), { ...store, orchestra: [...list, { toplevel: r.toplevel, ...(r.remote ? { remote: r.remote } : {}), at: new Date().toISOString() }].slice(-500) });
  return true;
}
/** trabajo_commit refusals no retry changes: the commit is handled, not pending (PYT-418, add-on 0.1.4). */
const UNLINKABLE = ['BAD_COMMIT'];
const UNLINKABLE_NOTE = 'Orchestra: this Orchestra can\'t link that commit yet; leave it in a comment.';
/** A commit still to link: not linked, and not one this Orchestra refused for good. */
const unlinked = (c) => !c.linked && !c.unlinkable;
const NOT_LINKED_NOTE = 'Orchestra: this repo isn\'t linked to any Orchestra task. If this work is for the person\'s company, take its task with trabajo_focus and link the commit; if not, nothing to do.';

// ── A shell command, read as far as needed: its pieces, and which are `git commit` / `git push` ─────────────────────
/** Split on unquoted ;, &&, ||, |, & and newlines. Quotes and $( … ) kept inside a piece. */
function pieces(cmd) {
  const out = [];
  let cur = '';
  let q = null;
  let depth = 0;
  const s = String(cmd || '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { cur += c; if (c === '\\' && q === '"') { cur += s[++i] || ''; continue; } if (c === q) q = null; continue; }
    if (c === '\\') { cur += c + (s[++i] || ''); continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === '$' && s[i + 1] === '(') { depth += 1; cur += '$('; i += 1; continue; }
    if (c === ')' && depth > 0) { depth -= 1; cur += c; continue; }
    if (depth === 0 && (c === ';' || c === '\n' || c === '|' || c === '&')) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      if ((c === '&' || c === '|') && s[i + 1] === c) i += 1;
      continue;
    }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
/** Words of a piece, quotes taken off (enough to find git's subcommand and -C). */
function words(piece) {
  const out = [];
  let cur = '';
  let q = null;
  let has = false;
  for (let i = 0; i < piece.length; i++) {
    const c = piece[i];
    if (q) { if (c === q) q = null; else cur += c; continue; }
    if (c === '"' || c === "'") { q = c; has = true; continue; }
    if (/\s/.test(c)) { if (cur || has) out.push(cur); cur = ''; has = false; continue; }
    cur += c;
  }
  if (cur || has) out.push(cur);
  return out;
}
/**
 * The git commands of a shell command, each with the directory it runs in (cd and -C followed) and its subcommand:
 * [{ sub: 'commit' | 'push' | …, dir, text }]. Pure but for nothing: `cwd` is where the command starts.
 */
function gitCommands(cmd, cwd) {
  const out = [];
  let dir = cwd;
  for (const p of pieces(cmd)) {
    let w = words(p);
    while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) w = w.slice(1); // VAR=x git …
    while (w.length && ['sudo', 'command', 'env', 'time', 'exec', 'nohup'].includes(w[0])) w = w.slice(1);
    if (w[0] === 'cd' && w[1]) { dir = path.resolve(dir, w[1].replace(/^~(?=\/|$)/, os.homedir())); continue; }
    if (!w.length || path.basename(w[0]) !== 'git') continue;
    let d = dir;
    let i = 1;
    while (i < w.length && w[i].startsWith('-')) {
      if (w[i] === '-C' && w[i + 1] !== undefined) { d = path.resolve(d, w[i + 1]); i += 2; continue; }
      if (w[i] === '-c' || w[i] === '--git-dir' || w[i] === '--work-tree' || w[i] === '--namespace') { i += 2; continue; }
      i += 1;
    }
    if (w[i]) out.push({ sub: w[i], dir: d, text: p });
  }
  return out;
}

// ── What a tool answered (an MCP tool's text blocks, or an object) ─────────────────────────────────────────────────
function answerOf(r) {
  if (r == null) return {};
  if (typeof r === 'string') { try { return answerOf(JSON.parse(r)); } catch { return {}; } }
  if (Array.isArray(r)) {
    for (const b of r) { const a = answerOf(b && b.type === 'text' ? b.text : b); if (Object.keys(a).length) return a; }
    return {};
  }
  if (typeof r === 'object') {
    if (r.structuredContent && typeof r.structuredContent === 'object') return r.structuredContent;
    if (Array.isArray(r.content)) return answerOf(r.content);
    if (r.type === 'text' && typeof r.text === 'string') return answerOf(r.text);
    return r;
  }
  return {};
}
const toolOf = (name) => { const m = /^mcp__.+__(trabajo_[a-z_]+|overview)$/.exec(String(name || '')); return m ? m[1] : null; };

/** Every directory a shell command may work in: where it starts, each `cd`, each `git -C`. */
function placesOf(cmd, cwd) {
  const out = new Set(cwd ? [cwd] : []);
  let dir = cwd;
  for (const p of pieces(cmd)) {
    let w = words(p);
    while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) w = w.slice(1);
    if (w[0] === 'cd' && w[1]) { dir = path.resolve(dir || '/', w[1].replace(/^~(?=\/|$)/, os.homedir())); out.add(dir); continue; }
    if (w[0] === 'pushd' && w[1]) { out.add(path.resolve(dir || '/', w[1].replace(/^~(?=\/|$)/, os.homedir()))); continue; }
  }
  for (const g of gitCommands(cmd, cwd || '/')) out.add(g.dir);
  return [...out];
}

// ── Which task a commit is for (strict: a commit always has one) ──────────────────────────────────────────────────
function taskFor(st, { text, toplevel, branch, agentId }) {
  const tasks = st.tasks();
  const trailer = TRAILER_RE.exec(String(text || ''));
  if (trailer) return { task: norm(trailer[1]), how: 'trailer' };
  const bound = tasks.filter((t) => t.toplevel && t.toplevel === toplevel && (t.branch || null) === (branch || null));
  if (bound.length === 1) return { task: bound[0].id, how: 'bound' };
  if (agentId) {
    const mine = tasks.filter((t) => t.agentId === agentId);
    if (mine.length === 1) return { task: mine[0].id, how: 'agent' };
  }
  if (!bound.length && tasks.length === 1) return { task: tasks[0].id, how: 'only' };
  return { task: null, tasks, bound };
}

/**
 * Which task a change is work on (lenient: none rather than a wrong one). Only inside a repository: the task bound
 * there (repo + branch), else the only task this same agent took — the main conversation's own, or a subagent's own.
 * A subagent changing another repo never makes the main conversation's task stale.
 */
function workTaskFor(st, { toplevel, branch, agentId }) {
  if (!toplevel || repoKind(toplevel) !== 'orchestra') return null;
  const tasks = st.tasks();
  const me = agentId || null;
  const mine = tasks.filter((t) => (t.agentId || null) === me);
  const bound = tasks.filter((t) => t.toplevel && t.toplevel === toplevel && (t.branch || null) === (branch || null));
  if (bound.length === 1) return bound[0].id;
  if (bound.length > 1) { const b = bound.filter((t) => mine.includes(t)); return b.length === 1 ? b[0].id : null; }
  return mine.length === 1 ? mine[0].id : null;
}

const out = (o) => { process.stdout.write(JSON.stringify(o)); };
/** What this event tells the assistant (additionalContext, never shown to the person as a problem): gathered, one output. */
const told = { event: null, lines: [] };
const context = (event, text) => { told.event = told.event || event; told.lines.push(text); };
function flush() {
  if (!told.lines.length) return;
  out({ hookSpecificOutput: { hookEventName: told.event, additionalContext: told.lines.join('\n') } });
  told.lines = [];
}

// ── The events ────────────────────────────────────────────────────────────────────────────────────────────────────
function sessionStart() {
  context('SessionStart', `Orchestra add-on v${PLUGIN_VERSION} active: in a repo linked to Orchestra, take the task you're working on with trabajo_focus before you commit; commits go to it; leave it up to date before you finish.`);
}

/**
 * What the versions an Orchestra answer carries call for (orchestraVersion, pluginLatest): Orchestra changed since the
 * session's first answer → reconnect, once per new version; a newer add-on than this one → offer it, once a session.
 */
function versionLines(st, a) {
  const v = typeof a.orchestraVersion === 'string' && a.orchestraVersion ? a.orchestraVersion.slice(0, 60) : null;
  const latest = typeof a.pluginLatest === 'string' && a.pluginLatest ? a.pluginLatest.slice(0, 30) : null;
  if (!v && !latest) return [];
  const file = path.join(st.dir, 'versions.json');
  const got = read(file, {});
  const s = got && typeof got === 'object' ? got : {};
  const said = Array.isArray(s.said) ? s.said : [];
  const lines = [];
  let changed = false;
  if (v && !s.first) { s.first = v; changed = true; }
  else if (v && v !== s.first && !said.includes(v)) {
    s.said = [...said, v]; changed = true;
    lines.push('Orchestra was updated; new tools may exist. Ask the person to run /mcp and reconnect Orchestra (or start a new session).');
  }
  if (latest && !s.addon && newer(latest, PLUGIN_VERSION)) {
    s.addon = latest; changed = true;
    lines.push(`A newer Orchestra add-on (v${latest.replace(/^v/i, '')}) exists. Offer the person to update it; with their yes run: claude plugin marketplace update orchestra && claude plugin update orchestra@orchestra, then they restart Claude Code.`);
  }
  if (changed) write(file, s);
  return lines;
}

/** A commit that names its task itself: a trailer «Orchestra-Task: WB-4», or a subject «WB-4: …» naming a task held. */
const SUBJECT_RE = /(?:^|\s)(?:-m|--message)(?:=|\s+)["']?([A-Za-z][A-Za-z0-9]{1,5}-\d{1,6}):/;
function explicitTask(st, text) {
  const t = TRAILER_RE.exec(String(text || ''));
  if (t) return norm(t[1]);
  const s = SUBJECT_RE.exec(String(text || ''));
  return s && st.tasks().some((x) => x.id === norm(s[1])) ? norm(s[1]) : null;
}

/** → the decision, for the debug log */
function preToolUse(h, st) {
  if (h.tool_name !== 'Bash') return 'not-bash';
  const cmd = h.tool_input && h.tool_input.command;
  const cwd = h.cwd || process.cwd();
  const active = st.isActive();
  const commits = gitCommands(cmd, cwd).filter((g) => g.sub === 'commit');
  const plan = [];
  const notes = [];
  for (const g of commits) {
    const w = where(g.dir);
    if (!w.toplevel) continue; // not a repository: git itself will say so
    const kind = repoKind(w.toplevel);
    if (kind === 'not') continue; // the person said it is not Orchestra's
    const head = git(w.toplevel, ['rev-parse', 'HEAD']);
    if (kind === 'other') {
      // Never blocked. A trailer says it is a task's work all the same; else, in a session using Orchestra, one line after.
      const explicit = explicitTask(st, g.text);
      if (explicit) plan.push({ dir: g.dir, toplevel: w.toplevel, branch: w.branch, head, task: explicit, mark: true });
      else if (active) notes.push({ toplevel: w.toplevel, head });
      continue;
    }
    const r = taskFor(st, { text: g.text, toplevel: w.toplevel, branch: w.branch, agentId: h.agent_id || null });
    if (!r.task) {
      const held = r.tasks.map((t) => `${t.id}${t.toplevel ? ` (taken in ${t.toplevel}${t.branch ? ` on ${t.branch}` : ''})` : ''}`);
      const reason = !r.tasks.length
        ? `Orchestra: no task for this commit (${w.toplevel} is linked to Orchestra). Take the task you are working on with trabajo_focus (id) — or create it with trabajo_create focus: true — then commit again.`
        : `Orchestra: which task is this commit for? You hold ${held.join(', ')}, and none is bound to ${w.toplevel}${w.branch ? ` on ${w.branch}` : ''}. Take it with trabajo_focus from this worktree, or add a trailer to the message: git commit -m "…" -m "Orchestra-Task: ${r.tasks[0].id}".`;
      out({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
      return 'deny-commit';
    }
    plan.push({ dir: g.dir, toplevel: w.toplevel, branch: w.branch, head, task: r.task });
  }
  // The Orchestra working trees it may touch, before: a change is decided by effect, not by reading the command.
  const prints = {};
  for (const d of placesOf(cmd, cwd).slice(0, 6)) {
    const w = where(d);
    if (!w.toplevel || prints[w.toplevel] || repoKind(w.toplevel) !== 'orchestra') continue;
    const fp = fingerprint(w.toplevel);
    if (fp) prints[w.toplevel] = { fp, branch: w.branch };
  }
  if (h.tool_use_id && (plan.length || notes.length || Object.keys(prints).length)) st.putPending(h.tool_use_id, { commits: plan, prints, notes });
  if (plan.length) return `commit-planned ${plan.map((p) => p.task).join(',')}`;
  if (notes.length) return `commit-unlinked-repo ${notes.length}`;
  return `printed ${Object.keys(prints).length}`;
}

/** The commits a command made (from where HEAD was before it), each recorded with its task. → [commit] */
function captureCommits(h, st, plan) {
  const made = [];
  const seen = new Set();
  for (const p of plan) {
    const range = p.head ? [`${p.head}..HEAD`] : ['-n', '1', 'HEAD'];
    const shas = (git(p.toplevel, ['rev-list', '--max-count=20', ...range]) || '').split('\n').filter((x) => /^[0-9a-f]{40}$/.test(x));
    const remote = remoteOf(p.toplevel);
    for (const sha of shas.reverse()) {
      if (seen.has(sha)) continue;
      seen.add(sha);
      const c = { sha, repo: remote || path.basename(p.toplevel), subject: (git(p.toplevel, ['log', '-1', '--format=%s', sha]) || '').slice(0, 300), task: p.task, toplevel: p.toplevel, branch: p.branch, agentId: h.agent_id || null, at: Date.now(), linked: false };
      st.putCommit(c);
      st.changed(p.task, h.agent_id || null);
      if (p.mark) markOrchestra(p.toplevel);
      made.push(c);
    }
  }
  // The main conversation is told right away (the link call after its command): it knows them already.
  if (!h.agent_id) st.tell(made.map((c) => c.sha));
  return made;
}

/** The trabajo_commit calls that link these commits, one per task. */
function linkCalls(commits, { subjects = true } = {}) {
  const byTask = new Map();
  for (const c of commits) byTask.set(c.task, [...(byTask.get(c.task) || []), { repo: c.repo, sha: c.sha, ...(subjects ? { subject: c.subject } : {}) }]);
  return [...byTask].map(([id, cs]) => `trabajo_commit ${JSON.stringify({ id, commits: cs })}`);
}

function postBash(h, st, event) {
  const pend = h.tool_use_id ? st.pending(h.tool_use_id) : null;
  if (h.tool_use_id) st.dropPending(h.tool_use_id);
  const plan = Array.isArray(pend) ? pend : (pend && Array.isArray(pend.commits) ? pend.commits : []);
  const prints = (pend && !Array.isArray(pend) && pend.prints) || {};
  const notes = (pend && !Array.isArray(pend) && Array.isArray(pend.notes) && pend.notes) || [];
  const lines = [];
  const decided = [];
  const made = captureCommits(h, st, plan);
  if (made.length) {
    lines.push(`Orchestra: you made ${made.length === 1 ? 'a commit' : `${made.length} commits`}. Link ${made.length === 1 ? 'it' : 'them'} now — call exactly:\n${linkCalls(made).join('\n')}`);
    decided.push(`commits ${made.map((c) => `${c.sha.slice(0, 8)}>${c.task}`).join(',')}`);
  } else {
    // Work only by effect: a working tree that is not as it was before the command.
    const touched = [];
    for (const [toplevel, before] of Object.entries(prints)) {
      if (fingerprint(toplevel) === before.fp) continue;
      const id = workTaskFor(st, { toplevel, branch: git(toplevel, ['rev-parse', '--abbrev-ref', 'HEAD']) || before.branch, agentId: h.agent_id || null });
      if (id && !touched.includes(id)) { st.changed(id, h.agent_id || null); touched.push(id); }
      if (!id) touched.push(`(unbound ${path.basename(toplevel)})`);
    }
    decided.push(touched.length ? `changed ${touched.join(',')}` : (Object.keys(prints).length ? 'no-change' : 'no-repo'));
  }
  // A commit in a repository not linked to Orchestra: one line, once per repository this session — never again there.
  for (const n of notes) {
    const head = git(n.toplevel, ['rev-parse', 'HEAD']);
    if (!head || head === n.head) continue;
    const mark = path.join(st.dir, 'noted', safe(crypto.createHash('sha1').update(n.toplevel).digest('hex')));
    if (fs.existsSync(mark)) continue;
    write(mark, n.toplevel);
    lines.push(NOT_LINKED_NOTE);
    decided.push(`noted ${path.basename(n.toplevel)}`);
  }
  // Pushed with commits still unlinked: said again.
  const cmd = h.tool_input && h.tool_input.command;
  if (!made.length && gitCommands(cmd, h.cwd || process.cwd()).some((g) => g.sub === 'push')) {
    const open = st.commits().filter(unlinked);
    if (open.length) lines.push(`Orchestra: these commits are not linked to their task yet — call:\n${linkCalls(open).join('\n')}`);
  }
  if (lines.length) context(event, lines.join('\n'));
  return decided.join(' ');
}

function postEdit(h, st) {
  const file = h.tool_input && (h.tool_input.file_path || h.tool_input.notebook_path);
  const dir = file ? path.dirname(path.resolve(h.cwd || process.cwd(), file)) : (h.cwd || process.cwd());
  const w = where(dir);
  if (!w.toplevel) return 'no-repo';
  if (repoKind(w.toplevel) !== 'orchestra') return 'not-orchestra-repo';
  const id = workTaskFor(st, { toplevel: w.toplevel, branch: w.branch, agentId: h.agent_id || null });
  if (!id) return 'unbound';
  st.changed(id, h.agent_id || null);
  return `changed ${id}`;
}

function postOrchestra(h, st, tool) {
  if (tool === 'overview') return 'seen'; // only its versions (another server may have an `overview` too)
  st.activate();
  const input = h.tool_input || {};
  const a = answerOf(h.tool_response);
  const here = () => { const w = where(h.cwd || process.cwd()); return { cwd: h.cwd || null, toplevel: w.toplevel, branch: w.branch, agentId: h.agent_id || null, company: input.company || null }; };
  if (tool === 'trabajo_focus') {
    if (input.release) {
      if (Array.isArray(a.released)) for (const r of a.released) if (r && r.id) st.dropTask(r.id);
      if (!input.id && a.released) for (const t of st.tasks()) st.dropTask(t.id);
      return 'released';
    }
    if (input.id && a.focused && a.focused.id) { const t = here(); st.putTask({ id: a.focused.id, ...t, at: Date.now() }); markOrchestra(t.toplevel); return `took ${norm(a.focused.id)}`; }
    // Read: the server's list is the truth — the ones it no longer holds are dropped, new ones held (unbound).
    if (!input.id && Array.isArray(a.currentTasks)) {
      const ids = new Set(a.currentTasks.filter((t) => t && t.id && !t.closed).map((t) => norm(t.id)));
      for (const t of st.tasks()) if (!ids.has(t.id)) st.dropTask(t.id);
      const have = new Set(st.tasks().map((t) => t.id));
      for (const id of ids) if (!have.has(id)) st.putTask({ id, cwd: null, toplevel: null, branch: null, agentId: null, company: input.company || null, at: Date.now() });
      return `read ${ids.size}`;
    }
    return 'focus-unread';
  }
  if (tool === 'trabajo_create') {
    const id = (a.focused && a.focused.id) || (a.item && a.item.id);
    if (input.focus && a.focus === true && id) { const t = here(); st.putTask({ id, ...t, at: Date.now() }); markOrchestra(t.toplevel); return `took ${norm(id)}`; }
    return 'created';
  }
  if (tool === 'trabajo_update') {
    const id = norm(input.id);
    const brings = ['now', 'next', 'status', 'result', 'comment'].some((k) => input[k] !== undefined);
    if (ID_RE.test(id) && brings && a.updated !== false && !a.error) {
      st.uptodate(id);
      if (['done', 'canceled', 'in_review'].includes(String(input.status || '').toLowerCase())) st.dropTask(id);
      return `uptodate ${id}`;
    }
    return 'update-ignored';
  }
  if (tool === 'trabajo_comment') {
    const id = norm(input.id);
    if (ID_RE.test(id) && a.commented !== false && !a.error) { st.uptodate(id); return `uptodate ${id}`; }
    return 'comment-ignored';
  }
  if (tool === 'trabajo_commit') {
    if (input.remove) return 'link-ignored';
    const asked = Array.isArray(input.commits) && input.commits.length ? input.commits : [{ sha: input.sha, url: input.url, repo: input.repo }];
    const results = Array.isArray(a.results) ? a.results : null;
    // A refusal that no retry changes (this Orchestra does not take that commit: BAD_COMMIT — production, 2026-12-11:
    // «Only hiOrchestra's repos are tracked here» for a company's own repo): those commits are handled, never asked
    // again (the Stop kept saying «AP-14 needs 1 commit linked»). Said once, in a line. Any other refusal
    // (NO_CURRENT_TASK, AMBIGUOUS_TASK, a failure) leaves them pending: doing it right links them.
    const whole = !results && (a.code || (a.linked === false && !a.already));
    if (whole && !UNLINKABLE.includes(String(a.code || ''))) return 'link-ignored';
    let linked = 0;
    let unlinkable = 0;
    for (const [n, c] of asked.entries()) {
      const r = results ? results[n] : whole ? a : null;
      const never = !!r && r.linked === false && !r.already && UNLINKABLE.includes(String(r.code || ''));
      if (r && r.linked === false && !r.already && !never) continue;
      const sha = String(c.sha || (/([0-9a-f]{7,40})\/?$/i.exec(String(c.url || '')) || [])[1] || '').toLowerCase();
      if (sha.length < 7) continue;
      for (const k of st.commits()) {
        if (k.linked || k.unlinkable || !k.sha.startsWith(sha)) continue;
        if (never) { st.putCommit({ ...k, unlinkable: String(r.code) }); unlinkable += 1; continue; }
        st.putCommit({ ...k, linked: true, linkedTo: norm(a.id || input.id || k.task) }); markOrchestra(k.toplevel); linked += 1;
      }
    }
    if (unlinkable) context('PostToolUse', UNLINKABLE_NOTE);
    return unlinkable ? `linked ${linked} unlinkable ${unlinkable}` : `linked ${linked}`;
  }
  return 'seen';
}

/** What is pending in the session: commits not linked, tasks with changes after their last update. */
function pendingOf(st) {
  const open = st.commits().filter(unlinked);
  const stale = st.changedIds().filter((id) => st.changedSeq(id) > st.uptodateSeq(id)).sort();
  return { open, stale, key: (id) => `${id}@${st.uptodateSeq(id)}` };
}
const plural = (n, one, many) => (n === 1 ? one : many);

/**
 * The pending things the main conversation has not been told yet, as one short line (and the exact link calls, for the
 * assistant only) — once per pending state. On a tool of the main conversation: what subagents left (their commits not
 * linked, tasks they changed). At the person's next prompt: all of it. Never to a subagent.
 */
function nudge(h, st, { all }) {
  if (h.agent_id || !st.isActive()) return null;
  const p = pendingOf(st);
  const said = new Set(st.told());
  const commits = p.open.filter((c) => (all || c.agentId) && !said.has(c.sha));
  const stale = p.stale.filter((id) => (all || st.changedBy(id) !== 'main') && !said.has(p.key(id)));
  if (!commits.length && !stale.length) return null;
  st.tell([...commits.map((c) => c.sha), ...stale.map(p.key)]);
  const byTask = new Map();
  for (const c of commits) byTask.set(c.task, (byTask.get(c.task) || 0) + 1);
  const parts = [
    ...[...byTask].map(([id, n]) => `link ${n} new ${plural(n, 'commit', 'commits')} to ${id}`),
    ...stale.map((id) => `bring ${id} up to date (trabajo_update now/next, or close it)`),
  ];
  const lines = [`Orchestra: ${parts.join('; ')}.`];
  if (commits.length) lines.push(...linkCalls(commits, { subjects: false }));
  context(h.hook_event_name || 'PostToolUse', lines.join('\n'));
  return `nudged ${[...byTask.keys(), ...stale].join(',')}`;
}

/**
 * The last safety net, at a stop: what is still pending, in ONE short line without JSON or commit subjects, once per
 * pending state — as additionalContext (the conversation goes on; the person sees «Stop hook says», not a problem).
 */
function stop(h, st) {
  if (!st.isActive()) return 'inactive';
  if (h.agent_id) return 'subagent'; // the main conversation reconciles
  const { open, stale, key } = pendingOf(st);
  if (!open.length && !stale.length) { st.putStop({}); return 'clean'; }
  if (h.stop_hook_active) return 'pending-but-continuing'; // already continuing because of a stop hook: never again
  // Each pending thing — a commit unlinked, a task since its last update — is said once; only a new one is said again.
  const items = [...open.map((c) => c.sha), ...stale.map(key)];
  const said = Array.isArray(st.stop().said) ? st.stop().said : [];
  if (items.every((i) => said.includes(i))) return 'pending-already-said';
  st.putStop({ said: items });
  const byTask = new Map();
  for (const c of open) byTask.set(c.task, (byTask.get(c.task) || 0) + 1);
  const ids = [...new Set([...stale, ...byTask.keys()])].sort();
  const what = ids.map((id) => {
    const n = byTask.get(id) || 0;
    const needs = [...(stale.includes(id) ? ['its update'] : []), ...(n ? [`${n} ${plural(n, 'commit', 'commits')} linked`] : [])];
    return `${id} needs ${needs.join(' and ')}`;
  });
  out({ hookSpecificOutput: { hookEventName: 'Stop', additionalContext: `Orchestra: ${what.join('; ')}.` } });
  return `remind ${[...stale, ...open.map((c) => c.sha.slice(0, 8))].join(',')}`;
}

// ── Main ──────────────────────────────────────────────────────────────────────────────────────────────────────────
function handle(ev, h) {
  if (ev === 'SessionStart') { sessionStart(); return 'said'; }
  if (!h.session_id) return 'no-session';
  const st = State(h.session_id);
  if (ev === 'PreToolUse') return preToolUse(h, st);
  if (ev === 'UserPromptSubmit') return nudge({ ...h, hook_event_name: 'UserPromptSubmit' }, st, { all: true }) || 'nothing-pending';
  if (ev === 'PostToolUse' || ev === 'PostToolUseFailure') {
    const decision = postTool(ev, h, st);
    const n = nudge({ ...h, hook_event_name: ev }, st, { all: false });
    return n ? `${decision} ${n}` : decision;
  }
  if (ev === 'Stop') return stop(h, st);
  return 'ignored';
}

function postTool(ev, h, st) {
  const tool = toolOf(h.tool_name);
  if (tool) {
    if (ev !== 'PostToolUse') return 'orchestra-failed';
    const decision = postOrchestra(h, st, tool);
    const lines = versionLines(st, answerOf(h.tool_response));
    if (lines.length) { context('PostToolUse', lines.join('\n')); return `${decision} versions`; }
    return decision;
  }
  if (h.tool_name === 'Bash') return postBash(h, st, ev);
  if (EDIT_TOOLS.includes(h.tool_name)) return ev === 'PostToolUse' ? postEdit(h, st) : 'edit-failed';
  return 'ignored';
}

function main(event, raw) {
  let h = {};
  try { h = JSON.parse(raw || '{}') || {}; } catch { return; }
  const ev = event || h.hook_event_name;
  const decision = handle(ev, h);
  flush();
  debugLog(h, ev, decision);
}

if (require.main === module) {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { raw += d; });
  process.stdin.on('end', () => {
    try { main(process.argv[2], raw); } catch (e) { process.stderr.write(`orchestra hook: ${e.message}\n`); }
    process.exit(0); // never fails the assistant's own call
  });
}

module.exports = { pieces, words, gitCommands, placesOf, answerOf, toolOf, taskFor, workTaskFor, fingerprint, newer, normRemote, PLUGIN_VERSION, main };
