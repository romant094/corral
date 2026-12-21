// The agent's last reply, from its Claude Code transcript. The Corral statusline
// hook saves each session's statusline JSON under ~/.cache/corral/sessions/<pid>.json;
// it names the transcript.
import { open, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const sessionsDir = (env = process.env) => join(env.HOME || homedir(), ".cache", "corral", "sessions");

// Transcripts grow to megabytes; the last reply is near the end.
async function readTail(file, bytes = 2 * 1024 * 1024) {
  const fh = await open(file, "r");
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const text = buf.toString("utf8");
    return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    await fh.close();
  }
}

// The text that closes the last turn: the main-thread assistant lines after the
// last tool call or user line. A transcript that ends in a tool call or a tool
// result is mid-turn (the reply is not written yet): null, so a text Claude wrote
// between tool calls is never posted as the reply.
export function lastReplyFrom(jsonl) {
  const lines = jsonl.split("\n");
  const parts = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"assistant"') && !lines[i].includes('"user"')) continue;
    let d;
    try { d = JSON.parse(lines[i]); } catch { continue; }
    if ((d.type !== "assistant" && d.type !== "user") || d.isSidechain || d.isMeta) continue;
    if (d.type === "user") break;
    const content = d.message?.content;
    if (Array.isArray(content) && content.some(b => b?.type === "tool_use")) break;
    const text = Array.isArray(content)
      ? content.filter(b => b?.type === "text" && b.text?.trim()).map(b => b.text.trim()).join("\n\n")
      : typeof content === "string" ? content.trim() : "";
    if (text) parts.unshift(text);
  }
  return parts.length ? parts.join("\n\n") : null;
}

// The statusline JSON the Corral cards read: model, context, cost, session name.
export async function session(pid, dir = sessionsDir()) {
  if (!pid) return null;
  try {
    return JSON.parse(await readFile(join(dir, `${pid}.json`), "utf8"));
  } catch {
    return null;
  }
}

export async function lastReply(pid, dir = sessionsDir()) {
  if (!pid) return null;
  try {
    const session = JSON.parse(await readFile(join(dir, `${pid}.json`), "utf8"));
    if (!session.transcript_path) return null;
    return lastReplyFrom(await readTail(session.transcript_path));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- the current turn, for the status line

// `ends` counts the turns that ended while background agents still ran, and `over` says the
// last of them has no prompt after it yet: Claude's status stays working until those agents
// finish, so only the transcript tells that the turn is over.
// `said`: the last prompts a person typed, as { at, text }, so the topic shows them too.
export const newTurn = () => ({ steps: 0, label: null, ends: 0, over: false, said: [] });
const SAID_KEEP = 20;

const short = (s, n = 80) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// A path as the agent's folder sees it: relative inside it, ~ for home, else whole.
function shortPath(p, cwd, home) {
  const path = String(p ?? "");
  const base = String(cwd ?? "").replace(/\/+$/, "");
  if (base && path.startsWith(`${base}/`)) return path.slice(base.length + 1);
  if (home && path.startsWith(`${home}/`)) return `~${path.slice(home.length)}`;
  return path;
}

// One line about a tool call: what a person wants to see of it on a phone.
export function toolLabel(block, cwd, home = process.env.HOME) {
  const i = block?.input ?? {};
  const name = String(block?.name ?? "tool");
  switch (name) {
    case "Bash": return `Bash: ${short(i.description || i.command)}`;
    case "Read": case "Edit": case "Write": case "MultiEdit": return `${name} ${short(shortPath(i.file_path, cwd, home))}`;
    case "NotebookEdit": return `${name} ${short(shortPath(i.notebook_path, cwd, home))}`;
    case "Grep": case "Glob": return `${name} "${short(i.pattern, 60)}"`;
    case "Agent": case "Task": return `Agent: ${short(i.description || i.subagent_type)}`;
    case "WebSearch": return `WebSearch: ${short(i.query)}`;
    case "WebFetch": {
      try { return `WebFetch ${new URL(i.url).host}`; } catch { return "WebFetch"; }
    }
    case "Skill": return `Skill: ${short(i.skill)}`;
  }
  // mcp__<server>__<tool>: the tool's own name says enough.
  if (name.startsWith("mcp__")) return name.split("__").slice(2).join("__") || name;
  return name;
}

// A prompt opens a turn: a main-thread user line that is not a tool result or a meta note.
function isPrompt(d) {
  if (d.type !== "user" || d.isMeta) return false;
  const content = d.message?.content;
  return !(Array.isArray(content) && content.some(b => b?.type === "tool_result"));
}

// The end of a main-thread turn with background agents still running.
const endsInBackground = (d) => d.type === "system" && d.subtype === "turn_duration" && Number(d.pendingBackgroundAgentCount) > 0;

// A prompt a person typed (in the terminal or, through hc, from Telegram); not a
// background agent's note, a slash command or a shell line.
const typed = (d) => d.origin?.kind === "human" && d.promptSource === "typed";

// Claude wraps a pasted block (a long Telegram message the bridge typed, say) in
// <pasted_content id="…"> tags: without them the text is the one that was sent.
const unwrapPastes = (s) => s.replace(/<\/?pasted_content\b[^>]*>/g, "");

const promptText = (content) => unwrapPastes(Array.isArray(content)
  ? content.filter(b => b?.type === "text" && typeof b.text === "string").map(b => b.text).join("\n")
  : String(content ?? "")).trim();

// One transcript line into the turn so far: a prompt starts it again, a tool call is a step.
export function applyLine(turn, line, cwd) {
  if (!line.includes('"user"') && !line.includes('"assistant"') && !line.includes('"turn_duration"')) return turn;
  let d;
  try { d = JSON.parse(line); } catch { return turn; }
  if (d.isSidechain) return turn;
  if (endsInBackground(d)) { turn.ends = (turn.ends ?? 0) + 1; turn.over = true; return turn; }
  if (isPrompt(d)) {
    Object.assign(turn, { steps: 0, label: null, over: false });
    const text = typed(d) && promptText(d.message?.content);
    if (text) turn.said = [...(turn.said ?? []), { at: String(d.timestamp ?? ""), text }].slice(-SAID_KEEP);
    return turn;
  }
  if (d.type !== "assistant" || !Array.isArray(d.message?.content)) return turn;
  for (const b of d.message.content) {
    if (b?.type !== "tool_use") continue;
    turn.steps++;
    turn.label = toolLabel(b, cwd);
  }
  return turn;
}

// The current turn of the agent's session. The status line asks every few seconds, so each
// call reads only what the transcript gained since the last one; `track` keeps the place.
// The first call starts at the tail: the turn's prompt is near the end.
export async function readTurn(track, pid, cwd, { dir = sessionsDir(), tailBytes = 512 * 1024 } = {}) {
  const path = (await session(pid, dir))?.transcript_path;
  if (!path) return track.turn ?? newTurn();
  // A new transcript (/clear, /resume in Claude): a new turn.
  if (track.path !== path) Object.assign(track, { path, offset: null, rest: Buffer.alloc(0), turn: newTurn() });
  let fh;
  try { fh = await open(path, "r"); } catch { return track.turn; }
  try {
    const { size } = await fh.stat();
    let start = track.offset ?? Math.max(0, size - tailBytes);
    let skip = track.offset === null && start > 0; // the first line of a tail is cut
    if (size < start) { start = 0; skip = false; track.rest = Buffer.alloc(0); track.turn = newTurn(); }
    if (size > start) {
      const buf = Buffer.alloc(size - start);
      await fh.read(buf, 0, buf.length, start);
      let data = Buffer.concat([track.rest, buf]);
      if (skip) { const nl = data.indexOf(10); data = nl < 0 ? Buffer.alloc(0) : data.subarray(nl + 1); }
      // A line still being written waits for its end; bytes, not text, so a letter is never cut in two.
      const end = data.lastIndexOf(10) + 1;
      track.rest = Buffer.from(data.subarray(end));
      for (const line of data.subarray(0, end).toString("utf8").split("\n")) if (line) applyLine(track.turn, line, cwd);
    }
    track.offset = size;
    return track.turn;
  } finally {
    await fh.close();
  }
}
