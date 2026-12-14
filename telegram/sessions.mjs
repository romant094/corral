// Claude Code's saved sessions, for /resume: ~/.claude/projects/<folder with / as ->/<session id>.jsonl.
// The folder comes from the `cwd` of the file's lines, not from the directory name: its "-" loses information.
// Sub-agent files (<session id>/subagents/…) are not sessions and are not looked at.
import { readdir, stat, open, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const SESSIONS_DIR = join(homedir(), ".claude", "projects");
// Each running Claude Code writes ~/.claude/sessions/<pid>.json with its sessionId, also outside Herdr.
export const LIVE_DIR = join(homedir(), ".claude", "sessions");

const pidAlive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === "EPERM"; }
};

// The ids of the sessions a running Claude Code holds now. A file whose process is gone is stale.
export async function liveSessionIds(dir = LIVE_DIR, alive = pidAlive) {
  let names;
  try { names = await readdir(dir); } catch { return new Set(); }
  const ids = new Set();
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue;
    try {
      const j = JSON.parse(await readFile(join(dir, n), "utf8"));
      if (j.sessionId && alive(Number(j.pid ?? n.split(".")[0]))) ids.add(j.sessionId);
    } catch { /* half written or gone */ }
  }
  return ids;
}
export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The first and the last bytes of a file are enough: the folder and the first prompt are at the
// start, the newest title near the end. A large session is not read whole.
const EDGE = 128 * 1024;

async function edges(file) {
  const fh = await open(file, "r");
  try {
    const { size } = await fh.stat();
    const read = async (pos, len) => {
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, pos);
      return buf.subarray(0, bytesRead).toString("utf8");
    };
    if (size <= 2 * EDGE) return { head: await read(0, size), tail: "" };
    return { head: await read(0, EDGE), tail: await read(size - EDGE, EDGE) };
  } finally {
    await fh.close();
  }
}

const lines = (text) => text.split("\n").flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });

// A person's prompt, not a command wrapper or a note Claude Code adds (isMeta, "<command-…>", "Caveat:").
function promptOf(line) {
  if (line.type !== "user" || line.isMeta) return null;
  const c = line.message?.content;
  const text = typeof c === "string" ? c : Array.isArray(c) ? c.find(p => p?.type === "text")?.text : null;
  if (!text || /^\s*</.test(text) || /^Caveat:/.test(text)) return null;
  return text.replace(/\s+/g, " ").trim();
}

// { id, cwd, title, at } of one session file, or null when it holds no folder.
export async function readSession(file, id) {
  const { head, tail } = await edges(file);
  const all = [...lines(head), ...lines(tail)];
  const cwd = all.find(l => typeof l.cwd === "string" && l.cwd)?.cwd;
  if (!cwd) return null;
  const titles = all.filter(l => l.type === "custom-title" || l.type === "ai-title");
  const custom = titles.filter(l => l.customTitle).at(-1)?.customTitle;
  const ai = titles.filter(l => l.aiTitle).at(-1)?.aiTitle;
  const title = custom ?? ai ?? all.map(promptOf).find(Boolean) ?? "";
  const at = (await stat(file)).mtimeMs;
  return { id, cwd, title, at };
}

// The session with this id, or null.
export async function findSession(id, dir = SESSIONS_DIR) {
  if (!SESSION_ID.test(id)) return null;
  let projects;
  try { projects = await readdir(dir); } catch { return null; }
  for (const p of projects) {
    const file = join(dir, p, `${id}.jsonl`);
    try {
      await stat(file);
    } catch { continue; }
    return readSession(file, id);
  }
  return null;
}

// The newest sessions, by the time their file last changed. `skip`: ids left out (the running ones).
export async function recentSessions(limit = 10, dir = SESSIONS_DIR, skip = new Set()) {
  let projects;
  try { projects = await readdir(dir); } catch { return []; }
  const files = [];
  for (const p of projects) {
    let names;
    try { names = await readdir(join(dir, p)); } catch { continue; }
    for (const n of names) {
      const id = n.replace(/\.jsonl$/, "");
      if (id === n || !SESSION_ID.test(id) || skip.has(id)) continue;
      const file = join(dir, p, n);
      try { files.push({ file, id, at: (await stat(file)).mtimeMs }); } catch { /* gone meanwhile */ }
    }
  }
  files.sort((a, b) => b.at - a.at);
  const out = [];
  for (const f of files) {
    if (out.length >= limit) break;
    const s = await readSession(f.file, f.id).catch(() => null);
    if (s) out.push(s);
  }
  return out;
}
