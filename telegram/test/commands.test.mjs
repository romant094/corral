import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeSync } from "../agents.mjs";
import { makeCommands, routeText, parseCommand, COMMANDS, placeOf, spaceFor, sessionLabel } from "../commands.mjs";
import { world, term, settings } from "./helpers.mjs";

const tick = () => new Promise(r => setTimeout(r, 5));

async function setup({ terminals = [term("t1")], screen = "", projects = [], transcribe = async () => "fix the bug", sessionsDir = "/nonexistent", live = [] } = {}) {
  const w = world({ terminals: [], screen });
  const sync = makeSync({ ...w, throttleMs: 0, blockedDelayMs: 0, replyRetryMs: 0, sessionRetryMs: 0 });
  const dashboard = { refresh: () => { w.refreshed = (w.refreshed ?? 0) + 1; } };
  const inbox = await mkdtemp(join(tmpdir(), "inbox-"));
  const commands = makeCommands({ ...w, sync, dashboard, inbox, noticeMs: 10, projects: async () => projects, transcribe, sessionsDir, now: () => Date.parse("2026-12-13T12:00:00Z"), liveSessions: async () => new Set(live) });
  for (const c of w.herd.apply({ terminals })) await sync.handle(c);
  w.api.calls.length = 0;
  const topic = w.state.agents.t1?.topic_id;
  const msg = (text, extra = {}) => ({ message: {
    message_id: 1, chat: { id: settings.chat_id, type: "supergroup" }, from: { id: 7 },
    ...(extra.thread !== null ? { is_topic_message: true, message_thread_id: extra.thread ?? topic } : {}),
    text, ...extra.more,
  } });
  const press = (data, from = 7) => commands.handle({ callback_query: { id: "q", data, from: { id: from }, message: { message_id: 9, chat: { id: settings.chat_id } } } });
  return { ...w, sync, commands, msg, press, topic, inbox };
}

test("routeText: keys only while blocked, refusal for other text then", () => {
  assert.deepEqual(routeText("idle", "fix the bug"), { send: "fix the bug" });
  assert.deepEqual(routeText("idle", "1"), { send: "1" });
  assert.deepEqual(routeText("blocked", " Y "), { keys: ["y"] });
  assert.deepEqual(routeText("blocked", "2"), { keys: ["2"] });
  assert.deepEqual(routeText("blocked", "esc"), { keys: ["esc"] });
  assert.ok(routeText("blocked", "do something else").refuse);
});

test("parseCommand handles @bot and args", () => {
  assert.deepEqual(parseCommand("/new@Corral_bot gmail"), { name: "new", bot: "corral_bot", args: "gmail" });
  assert.deepEqual(parseCommand("/Status"), { name: "status", bot: null, args: "" });
  assert.equal(parseCommand("hello"), null);
});

test("the menu has the nine commands", () => {
  assert.deepEqual(COMMANDS.map(c => c.command), ["new", "resume", "status", "stop", "claude", "restart", "close", "clear", "help"]);
});

test("text in an agent topic goes to the agent as one argv element", async () => {
  const s = await setup();
  await s.commands.handle(s.msg("refactor $(rm -rf ~)"));
  assert.deepEqual(s.hc.calls.at(-1), ["send", "t1", "refactor $(rm -rf ~)"]);
});

test("a reply says which message it answers; the topic's first message does not count", async () => {
  const s = await setup();
  const answered = { message_id: 5, from: { id: 99, is_bot: true }, text: "Pick one:\n1. Buttons" };
  await s.commands.handle(s.msg("the first", { more: { reply_to_message: answered } }));
  assert.deepEqual(s.hc.calls.at(-1), ["send", "t1", '[In reply to your earlier message: "Pick one: 1. Buttons"]\nthe first']);
  await s.commands.handle(s.msg("just this", { more: { reply_to_message: { message_id: s.topic, forum_topic_created: { name: "x" } } } }));
  assert.deepEqual(s.hc.calls.at(-1), ["send", "t1", "just this"]);
  await s.commands.handle(s.msg("this part", { more: { reply_to_message: answered, quote: { text: "1. Buttons" } } }));
  assert.deepEqual(s.hc.calls.at(-1), ["send", "t1", '[In reply to this part of your earlier message: "1. Buttons"]\nthis part']);
});

test("a reply to a rich message carries the quoted part, or the message's text", async () => {
  const s = await setup();
  const rich = { message_id: 6, from: { id: 99, is_bot: true }, rich_message: { blocks: [
    { type: "heading", size: 2, text: "Post" },
    { type: "paragraph", text: ["I asked ", { type: "bold", text: "twice" }, "."] },
    { type: "list", items: [{ label: "1.", blocks: [{ type: "paragraph", text: "Buttons" }] }] },
    { type: "details", summary: "More", blocks: [{ type: "table", cells: [[{ text: "a" }, { text: "b" }]] }] },
  ] } };
  // Telegram leaves `text` empty for a quote from a rich message.
  const quote = { text: "", position: 5, is_manual: true, rich_texts: [["I asked ", { type: "bold", text: "twice" }], "Buttons"] };
  await s.commands.handle(s.msg("drop this", { more: { reply_to_message: rich, quote } }));
  assert.deepEqual(s.hc.calls.at(-1), ["send", "t1", '[In reply to this part of your earlier message: "I asked twice Buttons"]\ndrop this']);
  await s.commands.handle(s.msg("all of it", { more: { reply_to_message: rich } }));
  assert.deepEqual(s.hc.calls.at(-1), ["send", "t1", '[In reply to your earlier message: "Post I asked twice. 1. Buttons More a | b"]\nall of it']);
  // A quoted part goes whole; only a whole message is cut.
  const long = "x".repeat(900);
  await s.commands.handle(s.msg("long", { more: { reply_to_message: rich, quote: { text: "", rich_texts: [long] } } }));
  assert.ok(s.hc.calls.at(-1)[2].includes(`"${long}"`));
});

test("messages from other users or chats change nothing", async () => {
  const s = await setup();
  const m = s.msg("hi");
  m.message.from.id = 99;
  await s.commands.handle(m);
  const other = s.msg("hi");
  other.message.chat.id = -5;
  await s.commands.handle(other);
  assert.equal(s.hc.calls.filter(c => c[0] === "send").length, 0);
  assert.equal(s.api.of("sendMessage").length, 0);
  assert.ok(s.logs.some(l => /ignored a message from user 99/.test(l)));
});

test("/stop sends esc; /status in a topic shows that agent only", async () => {
  const s = await setup();
  await s.commands.handle(s.msg("/stop"));
  assert.deepEqual(s.hc.calls.at(-1), ["keys", "t1", "esc"]);
  await s.commands.handle(s.msg("/status"));
  const text = s.api.of("sendMessage").at(-1).params.text;
  assert.match(text, /^<b>\[t1\] new session<\/b>\n☕ idle · /);
  assert.ok(!/Agents \(/.test(text));
});

test("commands in the wrong topic say where they work", async () => {
  const s = await setup();
  await s.commands.handle(s.msg("/new"));
  assert.match(s.api.of("sendMessage").at(-1).params.text, /root topic/);
  await s.commands.handle(s.msg("/stop", { thread: null }));
  assert.match(s.api.of("sendMessage").at(-1).params.text, /agent's topic/);
});

test("/new lists spaces; a press starts Claude there", async () => {
  const s = await setup();
  await s.commands.handle(s.msg("/new", { thread: null }));
  const kb = s.api.of("sendMessage").at(-1).params.reply_markup.inline_keyboard;
  assert.deepEqual(kb.map(r => r[0].text), ["gmail", "notes"]);
  await s.press(kb[0][0].callback_data);
  // Into the tab where gmail's agent works, to its right.
  assert.deepEqual(s.hc.calls.at(-1), ["startClaude", { id: "spA", name: "gmail", folder: "/p/gmail" }, "tbA2", ["claude"]]);
  await s.press(kb[1][0].callback_data);
  // A space without tabs: a tab of its own.
  assert.deepEqual(s.hc.calls.at(-1), ["startClaude", { id: "spB", name: "notes", folder: "/p/notes" }, null, ["claude"]]);
  assert.match(s.api.of("createForumTopic").at(-1).params.name, /^\[notes\] starting$/);
  await s.press(kb[1][0].callback_data);
  assert.equal(s.api.of("answerCallbackQuery").at(-1).params.text, "This button has expired.");
});

test("/new: the root message links to the agent's new topic", async () => {
  const s = await setup();
  await s.commands.handle(s.msg("/new", { thread: null }));
  const kb = s.api.of("sendMessage").at(-1).params.reply_markup.inline_keyboard;
  await s.press(kb[1][0].callback_data);
  const id = s.api.of("sendMessage").at(-1).params.message_thread_id;   // "Started in …" in the new topic
  assert.notEqual(id, s.topic);
  const last = s.api.of("editMessageText").at(-1).params;
  assert.equal(last.text, `Started Claude in <b>notes</b>. <a href="https://t.me/c/1/${id}">Open its topic →</a>`);
  assert.deepEqual(last.link_preview_options, { is_disabled: true });
});

test("/new: no topic, no link", async () => {
  const s = await setup();
  const call = s.api.call;
  s.api.call = async (m, p) => { if (m === "createForumTopic") throw new Error("createForumTopic: 400"); return call(m, p); };
  await s.commands.handle(s.msg("/new", { thread: null }));
  const kb = s.api.of("sendMessage").at(-1).params.reply_markup.inline_keyboard;
  await s.press(kb[1][0].callback_data);
  assert.equal(s.api.of("editMessageText").at(-1).params.text, "Started Claude in <b>notes</b>.");
});

test("/new lists saved projects whose space is closed; a press opens a space there", async () => {
  const s = await setup({ projects: [{ name: "gmail", folder: "/p/gmail" }, { name: "old", folder: "/p/old" }] });
  await s.commands.handle(s.msg("/new", { thread: null }));
  const kb = s.api.of("sendMessage").at(-1).params.reply_markup.inline_keyboard;
  // An open space once, as a space; a closed one after the open ones.
  assert.deepEqual(kb.map(r => r[0].text), ["gmail", "notes", "old · not open"]);
  await s.press(kb[2][0].callback_data);
  // No space id: Herdr.app opens a new space for the terminal.
  assert.deepEqual(s.hc.calls.at(-1), ["startClaude", { id: null, name: "old", folder: "/p/old" }, null, ["claude"]]);
  assert.match(s.api.of("createForumTopic").at(-1).params.name, /^\[old\] starting$/);
});

test("/new: a project whose space opened after the list goes into that space", async () => {
  const s = await setup({ projects: [{ name: "old", folder: "/p/old" }] });
  await s.commands.handle(s.msg("/new", { thread: null }));
  const kb = s.api.of("sendMessage").at(-1).params.reply_markup.inline_keyboard;
  const spaces = s.hc.spaces;
  s.hc.spaces = async () => [...await spaces(), { id: "spO", name: "old", folder: "/p/old", tabs: [{ id: "tbO1", root: {} }] }];
  await s.press(kb[2][0].callback_data);
  assert.deepEqual(s.hc.calls.at(-1), ["startClaude", { id: "spO", name: "old", folder: "/p/old" }, "tbO1", ["claude"]]);
});

test("option button sends the digit once; stale press does nothing", async () => {
  const s = await setup({ terminals: [term("t1", "working")], screen: "❯ 1. Yes\n  2. No\n" });
  for (const c of s.herd.apply({ method: "event", params: { type: "status", terminal: "t1", data: { status: { app: "claude-code", state: "blocked" } } } })) await s.sync.handle(c);
  await tick();
  const kb = s.api.of("sendMessage").at(-1).params.reply_markup.inline_keyboard;
  await s.press(kb[1][0].callback_data);
  assert.deepEqual(s.hc.calls.filter(c => c[0] === "keys").at(-1), ["keys", "t1", "2"]);
  assert.equal(s.api.of("editMessageReplyMarkup").at(-1).params.reply_markup.inline_keyboard[0][0].text, "✅ 2 · No");
  await s.press(kb[0][0].callback_data);
  assert.equal(s.api.of("answerCallbackQuery").at(-1).params.text, "This question is no longer open.");
  assert.equal(s.hc.calls.filter(c => c[0] === "keys").length, 1);
});

test("text answers a blocked agent with keys", async () => {
  const s = await setup({ terminals: [term("t1", "blocked")] });
  await s.commands.handle(s.msg("1"));
  assert.deepEqual(s.hc.calls.at(-1), ["keys", "t1", "1"]);
  await s.commands.handle(s.msg("please wait"));
  assert.match(s.api.of("sendMessage").at(-1).params.text, /waiting at a dialog/);
});

test("/close asks; only the latest question acts; cancel keeps the agent", async () => {
  const s = await setup();
  await s.commands.handle(s.msg("/close"));
  const first = s.api.of("sendMessage").at(-1).params.reply_markup.inline_keyboard;
  await s.commands.handle(s.msg("/close"));
  const second = s.api.of("sendMessage").at(-1).params.reply_markup.inline_keyboard;
  await s.press(first[0][0].callback_data);
  assert.equal(s.hc.calls.filter(c => c[0] === "kill").length, 0);
  await s.press(second[2][0].callback_data);
  assert.equal(s.hc.calls.filter(c => c[0] === "kill").length, 0);
  await s.commands.handle(s.msg("/close"));
  const third = s.api.of("sendMessage").at(-1).params.reply_markup.inline_keyboard;
  await s.press(third[1][0].callback_data);
  assert.deepEqual(s.hc.calls.slice(-2).map(c => c[0]), ["kill", "rm"]);
});

test("a button press from another user is refused", async () => {
  const s = await setup();
  await s.commands.handle(s.msg("/close"));
  const kb = s.api.of("sendMessage").at(-1).params.reply_markup.inline_keyboard;
  await s.press(kb[1][0].callback_data, 99);
  assert.equal(s.hc.calls.filter(c => c[0] === "kill").length, 0);
  assert.equal(s.api.of("answerCallbackQuery").at(-1).params.text, "Not allowed.");
});

test("/clear deletes only ended topics, after the confirm press", async () => {
  const s = await setup();
  s.state.ended.push({ topic_id: 40, title: "🏁 a", ended_at: "" }, { topic_id: 41, title: "🏁 b", ended_at: "" });
  await s.commands.handle(s.msg("/clear", { thread: null }));
  const kb = s.api.of("sendMessage").at(-1).params.reply_markup.inline_keyboard;
  assert.match(s.api.of("sendMessage").at(-1).params.text, /Delete 2 topics/);
  assert.equal(s.api.of("deleteForumTopic").length, 0);
  await s.press(kb[0][0].callback_data);
  assert.deepEqual(s.api.of("deleteForumTopic").map(c => c.params.message_thread_id), [40, 41]);
  assert.deepEqual(s.state.ended, []);
  assert.ok(!s.api.of("deleteForumTopic").some(c => c.params.message_thread_id === s.topic));
});

test("/clear also deletes topics the bridge made but the state lost", async () => {
  const s = await setup();
  s.state.ended.push({ topic_id: 40, title: "🏁 a", ended_at: "" });
  for (const id of [s.topic, 40, 50, 51]) s.registry.add(id);
  await s.commands.handle(s.msg("/clear", { thread: null }));
  const ask = s.api.of("sendMessage").at(-1).params;
  assert.equal(ask.text, "Delete 1 topic of ended agents and 2 topics with no agent?");
  await s.press(ask.reply_markup.inline_keyboard[0][0].callback_data);
  assert.deepEqual(s.api.of("deleteForumTopic").map(c => c.params.message_thread_id), [40, 50, 51]);
  assert.deepEqual(s.registry.ids(), [s.topic]);
});

test("Delete topic button deletes an ended topic only", async () => {
  const s = await setup();
  s.state.ended.push({ topic_id: 40, title: "🏁 a", ended_at: "" });
  const id = s.buttons.register({ type: "deltopic", topic_id: 40 });
  await s.press(id);
  assert.equal(s.api.of("deleteForumTopic").length, 1);
  await s.press(id);
  assert.equal(s.api.of("answerCallbackQuery").at(-1).params.text, "Nothing to delete.");
});

test("a photo goes to the agent with its caption", async () => {
  const s = await setup();
  await s.commands.handle(s.msg(undefined, { more: { caption: "look at this", photo: [{ file_id: "a", file_size: 10 }, { file_id: "b", file_size: 20 }] } }));
  const put = s.hc.calls.find(c => c[0] === "put");
  assert.ok(put[2].startsWith(join(s.inbox, "t1")));
  assert.match(put[2], /-photo\.jpg$/);
  assert.deepEqual(s.hc.calls.at(-1), ["send", "t1", "look at this /core/files/t1/x"]);
});

test("a file over 20 MB is refused", async () => {
  const s = await setup();
  await s.commands.handle(s.msg(undefined, { more: { document: { file_id: "a", file_name: "big.zip", file_size: 21 * 1024 * 1024 } } }));
  assert.match(s.api.of("sendMessage").at(-1).params.text, /20 MB/);
  assert.equal(s.hc.calls.filter(c => c[0] === "put").length, 0);
});

test("groups and topics the bot sees are remembered for the wizard", async () => {
  const s = await setup();
  await s.commands.handle({ my_chat_member: { chat: { id: -2002, type: "supergroup", title: "Other", is_forum: true } } });
  await s.commands.handle({ message: { message_id: 3, chat: { id: -2002, type: "supergroup", title: "Other", is_forum: true }, from: { id: 99 },
    is_topic_message: true, message_thread_id: 12, forum_topic_created: { name: "Corral" } } });
  assert.ok(s.state.chats.some(c => c.id === -2002 && c.forum));
  assert.deepEqual(s.state.topics[-2002], [{ id: 12, name: "Corral" }]);
});

test("messages in a closed topic are removed, with a notice that goes too", async () => {
  const s = await setup();
  s.state.ended.push({ topic_id: 40, title: "", ended_at: "" });
  await s.commands.handle(s.msg("still there?", { thread: 40 }));
  assert.deepEqual(s.api.of("deleteMessage").map(c => c.params.message_id), [1]);
  assert.match(s.api.of("sendMessage").at(-1).params.text, /Agent has ended/);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(s.api.of("deleteMessage").length, 2);
  assert.equal(s.hc.calls.length, 0);
});

test("a delivered message gets 👀; a refused or failed one does not", async () => {
  const s = await setup();
  const seen = () => s.api.of("setMessageReaction").map(c => c.params);
  await s.commands.handle(s.msg("fix the bug"));
  assert.deepEqual(seen(), [{ chat_id: settings.chat_id, message_id: 1, reaction: [{ type: "emoji", emoji: "👀" }] }]);
  await s.commands.handle(s.msg(undefined, { more: { caption: "this", photo: [{ file_id: "a", file_size: 10 }] } }));
  assert.equal(seen().length, 2);
  await s.commands.handle(s.msg(undefined, { more: { document: { file_id: "a", file_name: "big.zip", file_size: 21 * 1024 * 1024 } } }));
  s.hc.send = async () => { throw new Error("hc: no such terminal"); };
  await s.commands.handle(s.msg("again"));
  assert.equal(seen().length, 2);
  assert.match(s.api.of("sendMessage").at(-1).params.text, /Not delivered/);
});

test("keys for a dialog get 👀 too; a reaction Telegram refuses is only logged", async () => {
  const s = await setup({ terminals: [term("t1", "blocked")] });
  const call = s.api.call;
  s.api.call = async (m, p) => {
    if (m === "setMessageReaction") { s.api.calls.push({ method: m, params: p }); throw new Error("setMessageReaction: 400 REACTION_INVALID"); }
    return call(m, p);
  };
  await s.commands.handle(s.msg("1"));
  assert.deepEqual(s.hc.calls.at(-1), ["keys", "t1", "1"]);
  assert.equal(s.api.of("setMessageReaction").length, 1);
  assert.equal(s.api.of("sendMessage").filter(c => /Not delivered/.test(c.params.text)).length, 0);
  assert.ok(s.logs.some(l => /reaction/.test(l)));
});

test("the bot's own service messages (a topic made, renamed, closed) are dropped without a log line", async () => {
  const s = await setup();
  const m = s.msg(undefined, { more: { forum_topic_edited: { name: "x" } } });
  m.message.from = { id: 8781743022, is_bot: true };
  await s.commands.handle(m);
  assert.deepEqual(s.logs.filter(l => /ignored/.test(l)), []);
  assert.equal(s.api.calls.length, 0);
});

test("a voice message goes to the agent as text, and its text is posted in the topic", async () => {
  const heard = [];
  const s = await setup({ transcribe: async (bytes, name, seconds) => { heard.push([name, seconds]); return "fix the <b> bug"; } });
  await s.commands.handle(s.msg(undefined, { more: { voice: { file_id: "v", file_size: 100, duration: 4 } } }));
  assert.deepEqual(heard, [["voice.ogg", 4]]);
  assert.deepEqual(s.hc.calls.at(-1), ["send", "t1", "fix the <b> bug"]);
  assert.equal(s.api.of("sendMessage").at(-1).params.text, "🎙 <i>fix the &lt;b&gt; bug</i>");
  assert.equal(s.api.of("setMessageReaction").length, 1);
});

test("a video note is transcribed too; while blocked a spoken key presses it", async () => {
  const s = await setup({ terminals: [term("t1", "blocked")], transcribe: async () => "2" });
  await s.commands.handle(s.msg(undefined, { more: { video_note: { file_id: "v", file_size: 100, duration: 2 } } }));
  assert.deepEqual(s.hc.calls.at(-1), ["keys", "t1", "2"]);
});

test("a voice message with no speech or a failed transcription is not delivered", async () => {
  const s = await setup({ transcribe: async () => "" });
  await s.commands.handle(s.msg(undefined, { more: { voice: { file_id: "v", file_size: 100 } } }));
  assert.match(s.api.of("sendMessage").at(-1).params.text, /No speech/);
  const f = await setup({ transcribe: async () => { throw new Error("whisper-cli is not installed"); } });
  await f.commands.handle(f.msg(undefined, { more: { voice: { file_id: "v", file_size: 100 } } }));
  assert.match(f.api.of("sendMessage").at(-1).params.text, /Not delivered: whisper-cli is not installed/);
  assert.equal(s.hc.calls.length + f.hc.calls.length, 0);
});

// ---------------------------------------------------------------- /restart, /resume

const SID = "11111111-2222-3333-4444-555555555555";
const SID2 = "66666666-7777-8888-9999-000000000000";

// A ~/.claude/projects folder with sessions: [{ id, cwd, prompt, title?, at }].
async function sessionsDir(list) {
  const dir = await mkdtemp(join(tmpdir(), "sessions-"));
  for (const x of list) {
    const p = join(dir, x.cwd.replace(/\//g, "-"));
    await mkdir(p, { recursive: true });
    const lines = [
      { type: "user", isMeta: true, cwd: x.cwd, sessionId: x.id, message: { content: "<command-name>/clear</command-name>" } },
      { type: "user", cwd: x.cwd, sessionId: x.id, message: { content: x.prompt } },
      ...(x.title ? [{ type: "ai-title", aiTitle: x.title, sessionId: x.id }] : []),
    ];
    const file = join(p, `${x.id}.jsonl`);
    await writeFile(file, lines.map(l => JSON.stringify(l)).join("\n") + "\n");
    const { utimes } = await import("node:fs/promises");
    await utimes(file, x.at / 1000, x.at / 1000);
    // A sub-agent's file is not a session.
    await mkdir(join(p, x.id, "subagents"), { recursive: true });
    await writeFile(join(p, x.id, "subagents", "agent-1.jsonl"), JSON.stringify({ cwd: "/elsewhere" }) + "\n");
  }
  return dir;
}

test("placeOf finds the space and the tab of a terminal; spaceFor the space of a folder", () => {
  const spaces = [
    { id: "spA", name: "gmail", folder: "/p/gmail", tabs: [{ id: "tb1", root: { children: [{ content: { terminal: "t1" } }] } }] },
    { id: "spB", name: "p", folder: "/p", tabs: [] },
  ];
  assert.deepEqual(placeOf(spaces, "t1"), { space: { id: "spA", name: "gmail", folder: "/p/gmail" }, tab: "tb1" });
  assert.equal(placeOf(spaces, "t2"), null);
  // The nearest folder above wins; Claude still starts in the session's own folder.
  assert.deepEqual(spaceFor(spaces, "/p/gmail/src", () => true), { space: { id: "spA", name: "gmail", folder: "/p/gmail/src" }, tab: "tb1" });
  assert.deepEqual(spaceFor(spaces, "/p/gmailx", () => false).space.id, "spB");
  assert.deepEqual(spaceFor(spaces, "/q/new", () => false), { space: { id: null, name: "new", folder: "/q/new" }, tab: null });
});

test("sessionLabel: project · title · age", () => {
  const now = Date.parse("2026-12-13T12:00:00Z");
  assert.equal(sessionLabel({ cwd: "/p/gmail", title: "Fix login", at: now - 5 * 60000 }, now), "gmail · Fix login · 5m");
  assert.equal(sessionLabel({ cwd: "/p/gmail", title: "x".repeat(50), at: now - 3 * 3600000 }, now), `gmail · ${"x".repeat(35)}… · 3h`);
  assert.equal(sessionLabel({ cwd: "/p/a", title: "", at: now - 2 * 86400000 }, now), "a · 2d");
});

test("/restart asks; Restart starts claude --resume beside the old terminal, which then ends; the topic stays", async () => {
  const s = await setup();
  s.state.agents.t1.session_id = SID;
  await s.commands.handle(s.msg("/restart"));
  const kb = s.api.of("sendMessage").at(-1).params.reply_markup.inline_keyboard[0];
  assert.deepEqual(kb.map(b => b.text), ["Restart", "Cancel"]);
  await s.press(kb[0].callback_data);
  const start = s.hc.calls.find(c => c[0] === "startClaude");
  assert.deepEqual(start, ["startClaude", { id: "spA", name: "gmail", folder: "/p/t1" }, "tbA2", ["claude", "--resume", SID]]);
  const i = s.hc.calls.indexOf(start);
  assert.deepEqual(s.hc.calls.slice(i + 1).map(c => c.slice(0, 2)), [["kill", "t1"], ["rm", "t1"]]);
  const next = start.length && Object.keys(s.state.agents).find(a => a !== "t1");
  assert.equal(s.state.agents[next].topic_id, s.topic);
  assert.equal(s.state.agents.t1, undefined);
  assert.ok(s.api.of("sendMessage").some(c => c.params.message_thread_id === s.topic && /^Restarted in <code>\/p\/t1<\/code>/.test(c.params.text)));
  assert.equal(s.api.of("editMessageText").at(-1).params.text, "Restarted on the same session.");
  // The old terminal ending closes nothing.
  for (const c of s.herd.apply({ terminals: [] })) await s.sync.handle(c);
  assert.equal(s.api.of("closeForumTopic").length, 0);
});

test("/restart with no session id starts a new session and keeps the topic", async () => {
  const s = await setup();
  await s.commands.handle(s.msg("/restart"));
  await s.press(s.api.of("sendMessage").at(-1).params.reply_markup.inline_keyboard[0][0].callback_data);
  assert.deepEqual(s.hc.calls.find(c => c[0] === "startClaude")[3], ["claude"]);
  assert.match(s.api.of("editMessageText").at(-1).params.text, /new session/);
  assert.equal(Object.values(s.state.agents)[0].topic_id, s.topic);
});

test("/restart: Cancel, a replaced question, and the root topic", async () => {
  const s = await setup();
  await s.commands.handle(s.msg("/restart"));
  const first = s.api.of("sendMessage").at(-1).params.reply_markup.inline_keyboard[0];
  await s.commands.handle(s.msg("/restart"));
  const second = s.api.of("sendMessage").at(-1).params.reply_markup.inline_keyboard[0];
  await s.press(first[0].callback_data);
  assert.equal(s.api.of("answerCallbackQuery").at(-1).params.text, "This question is no longer open.");
  await s.press(second[1].callback_data);
  assert.equal(s.api.of("editMessageText").at(-1).params.text, "Not restarted.");
  assert.equal(s.hc.calls.filter(c => c[0] === "startClaude").length, 0);
  await s.commands.handle(s.msg("/restart", { thread: null }));
  assert.match(s.api.of("sendMessage").at(-1).params.text, /agent's topic/);
});

test("/resume <id> starts claude --resume in the session's folder, in its open space", async () => {
  const dir = await sessionsDir([{ id: SID, cwd: "/p/gmail", prompt: "fix the login", at: Date.now() }]);
  const s = await setup({ sessionsDir: dir });
  await s.commands.handle(s.msg(`/resume ${SID}`, { thread: null }));
  assert.deepEqual(s.hc.calls.at(-1), ["startClaude", { id: "spA", name: "gmail", folder: "/p/gmail" }, "tbA2", ["claude", "--resume", SID]]);
  assert.match(s.api.of("editMessageText").at(-1).params.text, /Open its topic →/);
});

test("/resume: not an id, no such session, a session that runs, and an agent's topic", async () => {
  const dir = await sessionsDir([{ id: SID, cwd: "/p/gmail", prompt: "x", at: Date.now() }]);
  const s = await setup({ sessionsDir: dir });
  await s.commands.handle(s.msg("/resume abc", { thread: null }));
  assert.match(s.api.of("sendMessage").at(-1).params.text, /is not a session id/);
  await s.commands.handle(s.msg(`/resume ${SID2}`, { thread: null }));
  assert.match(s.api.of("sendMessage").at(-1).params.text, /No session/);
  s.state.agents.t1.session_id = SID;
  await s.commands.handle(s.msg(`/resume ${SID}`, { thread: null }));
  assert.match(s.api.of("sendMessage").at(-1).params.text, new RegExp(`runs already. <a href="https://t.me/c/1/${s.topic}">`));
  assert.equal(s.hc.calls.filter(c => c[0] === "startClaude").length, 0);
  await s.commands.handle(s.msg(`/resume ${SID}`));
  assert.match(s.api.of("sendMessage").at(-1).params.text, /root topic/);
});

test("/resume alone lists the recent sessions, newest first; a press goes on with one", async () => {
  const now = Date.parse("2026-12-13T12:00:00Z");
  const dir = await sessionsDir([
    { id: SID, cwd: "/p/gmail", prompt: "fix the login", at: now - 3600000 },
    { id: SID2, cwd: "/p/notes", prompt: "first prompt", title: "Notes sync", at: now - 60000 },
  ]);
  const s = await setup({ sessionsDir: dir });
  await s.commands.handle(s.msg("/resume", { thread: null }));
  const kb = s.api.of("sendMessage").at(-1).params.reply_markup.inline_keyboard;
  assert.deepEqual(kb.map(r => r[0].text), ["notes · Notes sync · 1m", "gmail · fix the login · 1h"]);
  await s.press(kb[1][0].callback_data);
  assert.deepEqual(s.hc.calls.at(-1), ["startClaude", { id: "spA", name: "gmail", folder: "/p/gmail" }, "tbA2", ["claude", "--resume", SID]]);
});

test("Restart session in an ended topic goes on with the session in its last folder", async () => {
  const s = await setup();
  s.state.agents.t1.session_id = SID;
  s.state.agents.t1.cwd = "/p/notes";
  for (const c of s.herd.apply({ terminals: [] })) await s.sync.handle(c);
  const kb = s.api.of("sendMessage").at(-1).params.reply_markup.inline_keyboard[0];
  assert.deepEqual(kb.map(b => b.text), ["Restart session", "Delete topic"]);
  assert.equal(s.state.ended[0].cwd, "/p/notes");
  await s.press(kb[0].callback_data);
  assert.deepEqual(s.hc.calls.at(-1), ["startClaude", { id: "spB", name: "notes", folder: "/p/notes" }, null, ["claude", "--resume", SID]]);
});

test("an ended topic with no session id has no Restart session button", async () => {
  const s = await setup();
  for (const c of s.herd.apply({ terminals: [] })) await s.sync.handle(c);
  assert.deepEqual(s.api.of("sendMessage").at(-1).params.reply_markup.inline_keyboard[0].map(b => b.text), ["Delete topic"]);
});

test("/restart with no session id: a topic the new terminal asks for meanwhile is the handed-over one", async () => {
  const s = await setup();
  // Herdr reports the new terminal before the run returns: its topic is being made while /restart hands the old one over.
  const start = s.hc.startClaude;
  s.hc.startClaude = async (...a) => {
    const r = await start(...a);
    for (const c of s.herd.apply({ terminals: [term("t1"), term(r.address)] })) s.sync.handle(c);
    return r;
  };
  await s.commands.handle(s.msg("/restart"));
  await s.press(s.api.of("sendMessage").at(-1).params.reply_markup.inline_keyboard[0][0].callback_data);
  await tick(); await tick();
  assert.equal(s.api.of("createForumTopic").length, 0);
  assert.deepEqual(Object.values(s.state.agents).map(a => a.topic_id), [s.topic]);
});

test("/claude: Compact types /compact in the agent; Context & cost answers in the topic", async () => {
  const s = await setup();
  await s.commands.handle(s.msg("/claude"));
  const kb = s.api.of("sendMessage").at(-1).params.reply_markup.inline_keyboard;
  assert.deepEqual(kb.flat().map(b => b.text), ["🗜 Compact", "🧠 Context & cost"]);
  await s.press(kb[0][0].callback_data);
  assert.deepEqual(s.hc.calls.at(-1), ["send", "t1", "/compact"]);
  assert.equal(s.api.of("answerCallbackQuery").at(-1).params.text, "Sent /compact");
  // The buttons stay; the card is the bridge's own answer, nothing is typed in the agent.
  const sends = s.hc.calls.filter(c => c[0] === "send").length;
  await s.commands.handle({ callback_query: { id: "q", data: kb[0][1].callback_data, from: { id: 7 }, message: { message_id: 9, message_thread_id: s.topic, chat: { id: -1001 } } } });
  assert.equal(s.hc.calls.filter(c => c[0] === "send").length, sends);
  const card = s.api.of("sendMessage").at(-1).params;
  assert.equal(card.message_thread_id, s.topic);
  assert.match(card.text, /^<b>/);
});

test("/claude: in the root topic a hint; a press while the agent waits at a dialog is refused", async () => {
  const s = await setup({ terminals: [term("t1", "blocked")] });
  await s.commands.handle(s.msg("/claude", { thread: null }));
  assert.match(s.api.of("sendMessage").at(-1).params.text, /agent's topic/);
  await s.commands.handle(s.msg("/claude"));
  await s.press(s.api.of("sendMessage").at(-1).params.reply_markup.inline_keyboard[0][0].callback_data);
  assert.equal(s.hc.calls.filter(c => c[0] === "send").length, 0);
  assert.match(s.api.of("answerCallbackQuery").at(-1).params.text, /waiting at a dialog/);
});

test("/resume lists only the sessions no Claude Code runs; a running one by id is refused", async () => {
  const now = Date.parse("2026-12-13T12:00:00Z");
  const dir = await sessionsDir([
    { id: SID, cwd: "/p/gmail", prompt: "fix the login", at: now - 3600000 },
    { id: SID2, cwd: "/p/notes", prompt: "open elsewhere", at: now - 60000 },
  ]);
  const s = await setup({ sessionsDir: dir, live: [SID2] });
  await s.commands.handle(s.msg("/resume", { thread: null }));
  assert.deepEqual(s.api.of("sendMessage").at(-1).params.reply_markup.inline_keyboard.map(r => r[0].text), ["gmail · fix the login · 1h"]);
  await s.commands.handle(s.msg(`/resume ${SID2}`, { thread: null }));
  assert.equal(s.api.of("sendMessage").at(-1).params.text, "This session runs already in a terminal on this Mac.");
  assert.equal(s.hc.calls.filter(c => c[0] === "startClaude").length, 0);
});

const dialog = (cmd) => `${"\u2500".repeat(60)}\n \u2502 ${cmd}\n Do you want to proceed?\n \u276f 1. Yes\n   2. No\n`;

test("a press answers its own dialog only, and the next dialog comes with new buttons", async () => {
  const s = await setup({ terminals: [term("t1", "working")] });
  let screen = dialog("ls one");
  s.hc.read = async () => screen;
  for (const c of s.herd.apply({ method: "event", params: { type: "status", terminal: "t1", data: { status: { app: "claude-code", state: "blocked" } } } })) await s.sync.handle(c);
  await tick();
  const asked = () => s.api.of("sendMessage").filter(c => /Waiting for you/.test(c.params.text));
  const yes = (i) => asked()[i].params.reply_markup.inline_keyboard[0][0].callback_data;
  const keys = () => s.hc.calls.filter(c => c[0] === "keys");
  // Another command with the same options took its place: Yes was not said to that one.
  screen = dialog("rm two");
  await s.press(yes(0));
  assert.equal(keys().length, 0);
  assert.equal(s.api.of("answerCallbackQuery").at(-1).params.text, "The dialog has changed.");
  await tick();
  assert.match(asked().at(-1).params.text, /rm two/);
  const n = asked().length;
  s.hc.keys = async (...a) => { s.hc.calls.push(["keys", ...a]); screen = dialog("cat three"); };
  await s.press(yes(n - 1));
  await tick();
  assert.equal(keys().length, 1);
  assert.equal(asked().length, n + 1);
  assert.match(asked().at(-1).params.text, /cat three/);
  // Typed answers go on to the next one too.
  s.hc.keys = async (...a) => { s.hc.calls.push(["keys", ...a]); screen = dialog("head four"); };
  await s.commands.handle(s.msg("1"));
  await tick();
  assert.match(asked().at(-1).params.text, /head four/);
});
