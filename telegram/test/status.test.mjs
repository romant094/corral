import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toolLabel, applyLine, newTurn, readTurn } from "../transcript.mjs";
import { makeStatus, lineText, clock } from "../status.mjs";
import { makeSync } from "../agents.mjs";
import { world, term, status } from "./helpers.mjs";

const pause = (ms = 5) => new Promise(r => setTimeout(r, ms));
const J = (o) => JSON.stringify(o);
const prompt = (text) => J({ type: "user", isSidechain: false, message: { role: "user", content: text } });
const tool = (name, input, extra = {}) => J({ type: "assistant", isSidechain: false, ...extra, message: { role: "assistant", content: [{ type: "tool_use", id: "x", name, input }] } });
const ended = (pending) => J({ type: "system", subtype: "turn_duration", isSidechain: false, durationMs: 5000, pendingBackgroundAgentCount: pending, userType: "external" });
const step = ({ steps, label }) => ({ steps, label });
const result = () => J({ type: "user", isSidechain: false, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "ok" }] } });

// ---------------------------------------------------------------- the turn in the transcript

test("toolLabel: what each kind of tool call shows", () => {
  const cwd = "/p/corral";
  const L = (name, input) => toolLabel({ name, input }, cwd, "/Users/me");
  assert.equal(L("Bash", { command: "npm test", description: "Run the tests" }), "Bash: Run the tests");
  assert.equal(L("Bash", { command: "node --test\n  telegram/test/" }), "Bash: node --test telegram/test/");
  assert.equal(L("Read", { file_path: "/p/corral/telegram/agents.mjs" }), "Read telegram/agents.mjs");
  assert.equal(L("Edit", { file_path: "/Users/me/notes.md" }), "Edit ~/notes.md");
  assert.equal(L("Write", { file_path: "/etc/hosts" }), "Write /etc/hosts");
  assert.equal(L("Grep", { pattern: "scheduleRename" }), 'Grep "scheduleRename"');
  assert.equal(L("Agent", { description: "Find the tests", prompt: "…" }), "Agent: Find the tests");
  assert.equal(L("WebFetch", { url: "https://core.telegram.org/bots/api#x" }), "WebFetch core.telegram.org");
  assert.equal(L("WebSearch", { query: "bot api reactions" }), "WebSearch: bot api reactions");
  assert.equal(L("mcp__claude_ai_Miro__board_get", {}), "board_get");
  assert.equal(L("TodoWrite", {}), "TodoWrite");
  assert.equal(L("Bash", { command: "x".repeat(300) }).length, 86);
});

test("applyLine: a prompt starts the turn again; each tool call is a step; sidechains and tool results do not count", () => {
  const turn = newTurn();
  for (const line of [
    tool("Read", { file_path: "/p/a.js" }),
    prompt("fix the test"),
    tool("Read", { file_path: "/p/a.js" }),
    result(),
    tool("Grep", { pattern: "x" }, { isSidechain: true }),
    J({ type: "assistant", isSidechain: false, message: { content: [{ type: "text", text: "Now the edit." }] } }),
    tool("Edit", { file_path: "/p/a.js" }),
    J({ type: "user", isMeta: true, message: { content: "caveat" } }),
    "not json",
  ]) applyLine(turn, line, "/p");
  assert.deepEqual(step(turn), { steps: 2, label: "Edit a.js" });
});

test("applyLine: a turn that ends with background agents running counts as ended until the next prompt", () => {
  const turn = newTurn();
  applyLine(turn, prompt("go"), "/p");
  applyLine(turn, ended(0), "/p");
  assert.deepEqual([turn.ends, turn.over], [0, false], "an end with no background agent is the status's to tell");
  applyLine(turn, ended(1), "/p");
  assert.deepEqual([turn.ends, turn.over], [1, true]);
  applyLine(turn, J({ type: "system", subtype: "turn_duration", isSidechain: true, pendingBackgroundAgentCount: 1 }), "/p");
  assert.equal(turn.ends, 1);
  applyLine(turn, prompt("Статус?"), "/p");
  assert.deepEqual([turn.ends, turn.over], [1, false]);
});

test("readTurn reads only what the transcript gained, and starts again for a new transcript", async () => {
  const dir = await mkdtemp(join(tmpdir(), "turn-"));
  const file = join(dir, "t.jsonl");
  await writeFile(join(dir, "1.json"), J({ transcript_path: file }));
  await writeFile(file, [prompt("old"), tool("Read", { file_path: "/p/old" }), prompt("go"), tool("Read", { file_path: "/p/a" }), ""].join("\n"));
  const track = {};
  assert.deepEqual(step(await readTurn(track, 1, "/p", { dir })), { steps: 1, label: "Read a" });
  // A line written in two pieces counts once, when it is whole.
  const next = tool("Bash", { description: "Run тесты" });
  await appendFile(file, next.slice(0, 20));
  assert.deepEqual(step(await readTurn(track, 1, "/p", { dir })), { steps: 1, label: "Read a" });
  await appendFile(file, next.slice(20) + "\n");
  assert.deepEqual(step(await readTurn(track, 1, "/p", { dir })), { steps: 2, label: "Bash: Run тесты" });
  // /clear in Claude: a new transcript, a new turn.
  const other = join(dir, "u.jsonl");
  await writeFile(other, [prompt("new"), ""].join("\n"));
  await writeFile(join(dir, "1.json"), J({ transcript_path: other }));
  assert.deepEqual(step(await readTurn(track, 1, "/p", { dir })), { steps: 0, label: null });
});

test("readTurn starts from the transcript's tail: an old turn far above does not count", async () => {
  const dir = await mkdtemp(join(tmpdir(), "turn-"));
  const file = join(dir, "t.jsonl");
  await writeFile(join(dir, "1.json"), J({ transcript_path: file }));
  const old = Array.from({ length: 50 }, () => tool("Read", { file_path: "/p/old" }));
  await writeFile(file, [...old, tool("Edit", { file_path: "/p/new" }), ""].join("\n"));
  const turn = await readTurn({}, 1, "/p", { dir, tailBytes: 200 });
  assert.equal(turn.label, "Edit new");
  assert.ok(turn.steps < 5);
});

// ---------------------------------------------------------------- the line's text

test("clock and lineText", () => {
  assert.equal(clock(0), "0:00");
  assert.equal(clock(83_400), "1:23");
  assert.equal(clock(3_725_000), "1:02:05");
  assert.equal(lineText({ ms: 5000, steps: 0, label: null }), "<b>⚡ Working</b> · 0:05\n🤔 Thinking");
  assert.equal(lineText({ ms: 42000, steps: 6, label: "Edit <a>.js" }), "<b>⚡ Working</b> · 0:42 · step 6\n🔧 Edit &lt;a&gt;.js");
  assert.equal(lineText({ outcome: "done", ms: 83000, steps: 9, label: "x" }), "✅ Done · 1:23 · 9 steps");
  assert.equal(lineText({ outcome: "done", ms: 3000, steps: 1 }), "✅ Done · 0:03 · 1 step");
  assert.equal(lineText({ outcome: "blocked", ms: 3000, steps: 0 }), "❓ Waiting · 0:03");
  assert.equal(lineText({ outcome: "idle", ms: 30000, steps: 4 }), "⏹ Stopped · 0:30 · 4 steps");
  assert.equal(lineText({ outcome: "ended", ms: 30000, steps: 4 }), "🏁 Ended · 0:30 · 4 steps");
});

// ---------------------------------------------------------------- the line's life

function line(opts = {}) {
  const calls = [];
  let t = 1_000_000;
  let turn = { steps: 0, label: null, ends: 0, over: false };
  const ends = [];
  const api = {
    call: async (method, params) => { calls.push({ method, params }); return true; },
    raw: async (method, params) => { calls.push({ method, params, raw: true }); if (opts.rawError) throw opts.rawError; return true; },
  };
  const posts = [];
  const s = makeStatus({
    api, chat_id: -1001, log: () => {}, now: () => t, tickMs: 60_000_000, timeMs: 30000, settleMs: 5,
    post: async (agent, text) => { posts.push({ address: agent.address, text }); return { message_id: 700 + posts.length }; },
    read: async () => ({ ...turn }),
    onEnd: async (a) => { ends.push(a.address); },
  });
  return {
    s, calls, posts, ends,
    edits: () => calls.filter(c => c.method === "editMessageText").map(c => c.params.text),
    at: (ms) => { t = 1_000_000 + ms; },
    set: (steps, label) => { turn = { ...turn, steps, label }; },
    end: () => { turn = { ...turn, ends: turn.ends + 1, over: true }; },
    prompt: () => { turn = { ...turn, steps: 0, label: null, over: false }; },
  };
}
const agent = { address: "t1", pid: 1, cwd: "/p", since: 0 };

test("a turn gets one silent line; it changes for a new step, and for the clock only every 30 s", async () => {
  const l = line();
  await l.s.begin(agent);
  assert.deepEqual(l.posts, [{ address: "t1", text: "<b>⚡ Working</b> · 0:00\n🤔 Thinking" }]);
  l.at(5000);
  await l.s.tick("t1");
  assert.deepEqual(l.edits(), []);
  l.set(1, "Read a");
  await l.s.tick("t1");
  assert.deepEqual(l.edits(), ["<b>⚡ Working</b> · 0:05 · step 1\n🔧 Read a"]);
  l.at(20000);
  await l.s.tick("t1");
  assert.equal(l.edits().length, 1);
  l.at(35000);
  await l.s.tick("t1");
  assert.equal(l.edits().at(-1), "<b>⚡ Working</b> · 0:35 · step 1\n🔧 Read a");
  assert.ok(l.calls.filter(c => c.method === "editMessageText" && !c.raw).length === 0, "ticks never retry");
});

test("finish says how the turn ended, with the last count", async () => {
  const l = line();
  await l.s.begin(agent);
  l.set(3, "Edit a");
  l.at(83000);
  await l.s.finish("t1", "done");
  assert.equal(l.edits().at(-1), "✅ Done · 1:23 · 3 steps");
  await l.s.tick("t1");
  await l.s.finish("t1", "done");
  assert.equal(l.edits().length, 1);
});

test("a state that leaves working and comes back at once keeps the same line", async () => {
  const l = line();
  await l.s.begin(agent);
  l.s.leave("t1", "done");
  await l.s.begin(agent);
  await pause(20);
  assert.equal(l.posts.length, 1);
  assert.deepEqual(l.edits(), []);
  l.s.leave("t1", "idle");
  await pause(20);
  assert.equal(l.edits().at(-1), "⏹ Stopped · 0:00");
  await l.s.begin(agent);
  assert.equal(l.posts.length, 2);
});

test("a 429 on a tick pauses the ticks; the final edit still goes", async () => {
  const err = Object.assign(new Error("editMessageText: 429 Too Many Requests"), { code: 429, retryAfter: 20 });
  const l = line({ rawError: err });
  await l.s.begin(agent);
  l.set(1, "Read a");
  l.at(5000);
  await l.s.tick("t1");
  l.set(2, "Read b");
  l.at(10000);
  await l.s.tick("t1");
  assert.equal(l.calls.filter(c => c.raw).length, 1);
  await l.s.finish("t1", "done");
  assert.equal(l.calls.filter(c => !c.raw && c.method === "editMessageText").length, 1);
});

test("a turn that ends while the status stays working: the line says Done, onEnd runs, the next prompt gets a new line", async () => {
  const l = line();
  await l.s.begin(agent);
  l.set(2, "Bash: x");
  l.at(60000);
  l.end();
  await l.s.tick("t1");
  assert.deepEqual(l.edits(), ["✅ Done · 1:00 · 2 steps"]);
  assert.deepEqual(l.ends, ["t1"]);
  l.at(600000);
  await l.s.tick("t1");
  assert.equal(l.posts.length, 1, "no line between turns");
  l.prompt();
  l.set(1, "Read a");
  await l.s.tick("t1");
  assert.equal(l.posts.length, 2);
  assert.equal(l.posts[1].text, "<b>⚡ Working</b> · 0:00 · step 1\n🔧 Read a");
  l.at(630000);
  l.end();
  await l.s.tick("t1");
  assert.equal(l.edits().at(-1), "✅ Done · 0:30 · 1 step");
  assert.deepEqual(l.ends, ["t1", "t1"]);
  // The status says done at last: nothing is left to edit.
  await l.s.finish("t1", "done");
  assert.equal(l.edits().length, 2);
});

test("turns that ended before the line began are not its own", async () => {
  const l = line();
  l.end();
  l.prompt();
  await l.s.begin(agent);
  await l.s.tick("t1");
  assert.deepEqual(l.ends, []);
  assert.deepEqual(l.edits(), []);
});

test("drop forgets the line without an edit", async () => {
  const l = line();
  await l.s.begin(agent);
  l.s.drop("t1");
  await l.s.finish("t1", "ended");
  assert.deepEqual(l.edits(), []);
});

test("the turn's clock starts when the status turned working", async () => {
  const l = line();
  await l.s.begin({ ...agent, since: 1_000_000 - 42000 });
  assert.match(l.posts[0].text, / 0:42/);
});

// ---------------------------------------------------------------- in the bridge

function bridge(opts = {}) {
  const w = world(opts);
  let turn = { steps: 0, label: null };
  const sync = makeSync({
    ...w, throttleMs: 0, blockedDelayMs: 0, replyRetryMs: 0, sessionRetryMs: 0,
    activity: async () => ({ ...turn }), statusTickMs: 60_000_000, settleMs: 5, ...opts.sync,
  });
  const feed = async (msg) => { for (const c of w.herd.apply(msg)) await sync.handle(c); await pause(); };
  const lines = () => w.api.calls.filter(c => (c.method === "sendMessage" && /Working/.test(c.params.text)) || c.method === "editMessageText");
  return { ...w, sync, feed, lines, set: (steps, label) => { turn = { steps, label }; } };
}

test("working posts the line in the topic, without sound; done turns it into the summary before the reply", async () => {
  const b = bridge({ reply: "All tests pass." });
  await b.feed({ terminals: [term("t1")] });
  await b.feed(status("t1", "working"));
  const post = b.api.of("sendMessage").find(c => /Working/.test(c.params.text)).params;
  assert.equal(post.message_thread_id, 101);
  assert.equal(post.disable_notification, true);
  b.set(2, "Edit a");
  await b.feed(status("t1", "done"));
  const order = b.api.calls.map(c => c.method).filter(m => m === "editMessageText" || m === "sendRichMessage");
  assert.deepEqual(order, ["editMessageText", "sendRichMessage"]);
  assert.match(b.api.of("editMessageText")[0].params.text, /^✅ Done · \d:\d\d · 2 steps$/);
});

test("blocked: the line says Waiting before the question; working again gets a new line", async () => {
  const b = bridge({ screen: " Proceed?\n ❯ 1. Yes\n   2. No\n" });
  await b.feed({ terminals: [term("t1", "working")] });
  await b.feed(status("t1", "blocked"));
  await pause();
  const order = b.api.calls.map(c => c.method === "sendMessage" ? c.params.text.slice(0, 12) : c.method).filter(m => /Working|Waiting/.test(m) || m === "editMessageText");
  assert.deepEqual(order, ["<b>⚡ Working", "editMessageText", "<b>❓ Waiting"]);
  assert.match(b.api.of("editMessageText")[0].params.text, /^❓ Waiting/);
  await b.feed(status("t1", "working"));
  assert.equal(b.api.of("sendMessage").filter(c => /Working/.test(c.params.text)).length, 2);
});

test("an ended agent's line says Ended; a deleted topic's line is left alone", async () => {
  const b = bridge();
  await b.feed({ terminals: [term("t1", "working"), term("t2", "working")] });
  await b.sync.endAgent("t2", "delete");
  await b.feed({ method: "event", params: { type: "finished", terminal: "t1", data: {} } });
  await b.feed({ method: "event", params: { type: "finished", terminal: "t2", data: {} } });
  const edits = b.api.of("editMessageText").map(c => c.params.text);
  assert.equal(edits.length, 1);
  assert.match(edits[0], /^🏁 Ended/);
});

test("without an activity reader there is no line", async () => {
  const b = bridge({ sync: { activity: null } });
  await b.feed({ terminals: [term("t1")] });
  await b.feed(status("t1", "working"));
  assert.deepEqual(b.lines(), []);
});

test("a reply while background agents keep the status working goes at the turn's end; the late done adds no screen", async () => {
  let reply = "M8 в работе.";
  let turn = { steps: 0, label: null, ends: 0, over: false };
  const w = world({ screen: "✻ Waiting for 1 background agent to finish\n" });
  const sync = makeSync({
    ...w, lastReply: async () => reply, throttleMs: 0, blockedDelayMs: 0, replyRetryMs: 0, sessionRetryMs: 0,
    activity: async () => ({ ...turn }), statusTickMs: 5, settleMs: 5,
  });
  const feed = async (msg) => { for (const c of w.herd.apply(msg)) await sync.handle(c); await pause(); };
  await feed({ terminals: [term("t1")] });
  await feed(status("t1", "working"));
  turn = { steps: 1, label: "Bash: x", ends: 1, over: true };
  await pause(40);
  assert.deepEqual(w.api.of("sendRichMessage").map(c => c.params.rich_message.markdown), ["M8 в работе."]);
  assert.match(w.api.of("editMessageText")[0].params.text, /^✅ Done/);
  // The background agent finishes with no turn after it: the reply went already, no screen.
  await feed(status("t1", "done"));
  assert.equal(w.api.of("sendRichMessage").length, 1);
  assert.equal(w.api.of("sendMessage").filter(c => /<pre>/.test(c.params.text)).length, 0);
});

// ---------------------------------------------------------------- prompts typed at the desk

const typedPrompt = (text, at) => J({ type: "user", isSidechain: false, origin: { kind: "human" }, promptSource: "typed", timestamp: at, message: { role: "user", content: text } });

test("applyLine keeps the prompts a person typed; notes from agents and shell lines are not among them", () => {
  const turn = newTurn();
  applyLine(turn, typedPrompt("Статус?", "2026-12-18T21:28:52.057Z"), "/p");
  applyLine(turn, prompt("<task-notification>done</task-notification>"), "/p");
  applyLine(turn, J({ type: "user", isSidechain: false, origin: { kind: "human" }, promptSource: "typed", timestamp: "2026-12-18T21:30:00.000Z",
    message: { content: [{ type: "text", text: "look [Image #1]" }, { type: "image", source: {} }] } }), "/p");
  assert.deepEqual(turn.said, [{ at: "2026-12-18T21:28:52.057Z", text: "Статус?" }, { at: "2026-12-18T21:30:00.000Z", text: "look [Image #1]" }]);
});

test("applyLine takes off the tags Claude puts around a pasted block: the text is the one sent", () => {
  const turn = newTurn();
  applyLine(turn, typedPrompt('\n\n<pasted_content id="c2a1">\nline one\nline two\n</pasted_content id="c2a1">\n', "2026-12-21T10:00:00.000Z"), "/p");
  assert.deepEqual(turn.said, [{ at: "2026-12-21T10:00:00.000Z", text: "line one\nline two" }]);
});

function desk() {
  const T0 = Date.parse("2026-12-18T21:28:00Z");
  let t = T0;
  let turn = { steps: 0, label: null, ends: 0, over: false, said: [] };
  const w = world();
  const sync = makeSync({
    ...w, now: () => t, throttleMs: 0, blockedDelayMs: 0, replyRetryMs: 0, sessionRetryMs: 0,
    activity: async () => ({ ...turn }), statusTickMs: 60_000_000, settleMs: 5,
  });
  const feed = async (msg) => { for (const c of w.herd.apply(msg)) await sync.handle(c); await pause(); };
  const mirrored = () => w.api.of("sendMessage").filter(c => c.params.text.startsWith("🖥 ")).map(c => c.params);
  return { ...w, sync, feed, mirrored, at: (s) => { t = T0 + s * 1000; }, say: (text, s) => { turn = { ...turn, said: [...turn.said, { at: new Date(T0 + s * 1000).toISOString(), text }] }; } };
}

test("a prompt typed in the terminal goes to the topic, without sound, before the Working line", async () => {
  const d = desk();
  d.say("an old prompt", -3600);
  await d.feed({ terminals: [term("t1")] });
  d.say("Статус <b>?", 1);
  d.at(2);
  await d.feed(status("t1", "working"));
  assert.deepEqual(d.mirrored().map(p => [p.text, p.disable_notification, p.message_thread_id]), [["🖥 Статус &lt;b&gt;?", true, 101]]);
  const texts = d.api.of("sendMessage").map(c => c.params.text);
  assert.ok(texts.findIndex(x => x.startsWith("🖥")) < texts.findIndex(x => /Working/.test(x)));
  // The status goes and comes back: the same prompt is not posted again.
  await d.feed(status("t1", "done"));
  await d.feed(status("t1", "working"));
  assert.equal(d.mirrored().length, 1);
});

test("a prompt sent from Telegram is not posted back; a file path shown as an image still matches", async () => {
  const d = desk();
  await d.feed({ terminals: [term("t1")] });
  d.sync.fromTelegram("t1", "Статус?");
  d.sync.fromTelegram("t1", "see this /inbox/t1/photo.jpg");
  d.sync.fromTelegram("t1", "/compact");
  d.say("Статус?", 1);
  d.say("see this [Image #1]", 2);
  d.say("typed at the desk", 3);
  d.at(4);
  await d.feed(status("t1", "working"));
  assert.deepEqual(d.mirrored().map(p => p.text), ["🖥 typed at the desk"]);
});
