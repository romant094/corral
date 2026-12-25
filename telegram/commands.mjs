// Telegram → agents: what a message or a button press in the group does.
import { escapeHtml, topicLink } from "./telegram.mjs";
import { rememberChat, rememberMessage, makeRegistry, orphans } from "./config.mjs";
import { renderStatus, renderAgent, clearable } from "./dashboard.mjs";
import { parseChoices, dialogHead } from "./dialog.mjs";
import { dialogKey } from "./agents.mjs";
import { projectOf } from "./herdr.mjs";
import { handleFile, deliverFile, fileOf, repliedTo, replyContext, MAX_BYTES } from "./files.mjs";
import { voiceOf, makeTranscriber } from "./voice.mjs";
import { findSession, recentSessions, liveSessionIds, SESSION_ID, SESSIONS_DIR, LIVE_DIR } from "./sessions.mjs";

// The bot's "≡" menu. Telegram has no per-topic menu, so each command says where it works.
export const COMMANDS = [
  { command: "new", description: "Start an agent in a workspace" },
  { command: "resume", description: "Go on with a Claude session (root topic)" },
  { command: "status", description: "All agents, or this agent in its topic" },
  { command: "stop", description: "Stop the current turn (Esc)" },
  { command: "claude", description: "Claude's own commands as buttons: /compact, /model…" },
  { command: "restart", description: "Restart the agent on its session" },
  { command: "close", description: "End the agent, close or delete its topic" },
  { command: "clear", description: "Delete the topics of ended agents" },
  { command: "help", description: "What the bot can do here" },
];

// The group's command keyboard: Telegram shows the "≡ Menu" button only in private chats,
// so a persistent reply keyboard is the group's one-tap menu. A button sends its text.
// A change to the buttons bumps the version: the bridge posts the new keyboard once.
export const KEYBOARD_VERSION = 3;
export const KEYBOARD = {
  keyboard: [
    [{ text: "/new" }, { text: "/resume" }, { text: "/status" }, { text: "/clear" }, { text: "/help" }],
    [{ text: "/claude" }, { text: "/stop" }, { text: "/restart" }, { text: "/close" }],
  ],
  is_persistent: true,
  resize_keyboard: true,
};
export const KEYBOARD_NOTE = "⌨️ Commands are on the keyboard: the keyboard icon in the message field opens it. /help brings it back.";

const ROOT_ONLY = new Set(["new", "resume", "clear"]);
const AGENT_ONLY = new Set(["claude", "stop", "restart", "close"]);

// /claude: Claude Code's commands as buttons. Only commands that finish on their own: one that opens
// a panel in the terminal (/context, /cost, /model) gives Telegram no answer and leaves the agent in it.
// A press types the command in the agent.
export const CLAUDE_COMMANDS = [["/compact", "🗜 Compact"]];

const HELP_ROOT = [
  "<b>Root topic</b>",
  "/new — start Claude in a workspace",
  "/resume — go on with a recent Claude session; /resume &lt;id&gt; — with that session",
  "/status — all agents and their status",
  "/clear — delete the topics of ended agents",
  "Agent commands (/claude /stop /restart /close) work in an agent's topic.",
].join("\n");

const HELP_AGENT = [
  "<b>Agent topic</b>",
  "Text — a prompt for the agent. While it waits at a dialog: 1…9, y, n, enter, esc, or the buttons.",
  "Photo or file — saved and passed to the agent with your caption.",
  "Voice message or video note — transcribed on this Mac and sent as text.",
  "/status — this agent: status, model, context, cost",
  "/claude — buttons: compact the context; context and cost of this agent",
  "/stop — stop the current turn (Esc)",
  "/restart — start Claude again on this session, in this topic",
  "/close — end the agent, close or delete this topic",
  "Other commands (/compact, /model…) go to Claude as typed.",
].join("\n");

// The tab /new puts Claude into, to the right of what is there: the space's
// tab with Claude agents in it, else its first tab. Null: a tab of its own.
const terminals = (node) => node?.content?.terminal ? [node.content.terminal] : (node?.children ?? []).flatMap(terminals);
export function tabFor(space, isAgent) {
  const tabs = space.tabs ?? [];
  return (tabs.find(t => terminals(t.root).some(isAgent)) ?? tabs[0])?.id ?? null;
}

// The space and the tab that hold a terminal (/restart starts the new one beside it), or null.
export function placeOf(spaces, address) {
  for (const s of spaces) {
    const tab = (s.tabs ?? []).find(t => terminals(t.root).includes(address));
    if (tab) return { space: { id: s.id, name: s.name, folder: s.folder }, tab: tab.id };
  }
  return null;
}

// Where a session goes on (/resume, Restart session): the open space of its folder, or of the
// nearest folder above it, to the right of its agents; else a space of its own, which Herdr.app opens.
export function spaceFor(spaces, folder, isAgent) {
  const within = (s) => s.folder && (folder === s.folder || folder.startsWith(s.folder.replace(/\/$/, "") + "/"));
  const open = spaces.filter(within).sort((a, b) => b.folder.length - a.folder.length)[0];
  if (open) return { space: { id: open.id, name: open.name, folder }, tab: tabFor(open, isAgent) };
  return { space: { id: null, name: folder.split("/").filter(Boolean).pop() ?? folder, folder }, tab: null };
}

// A session as a button: project · title · when.
export function sessionLabel(s, now = Date.now()) {
  const project = s.cwd.split("/").filter(Boolean).pop() ?? s.cwd;
  const min = Math.max(0, Math.round((now - s.at) / 60000));
  const when = min < 60 ? `${min}m` : min < 1440 ? `${Math.round(min / 60)}h` : `${Math.round(min / 1440)}d`;
  const title = s.title.length > 36 ? `${s.title.slice(0, 35)}…` : s.title;
  return [project, title, when].filter(Boolean).join(" · ");
}

const SHORT_KEYS = new Map([
  ["y", "y"], ["n", "n"], ["enter", "enter"], ["esc", "esc"],
  ...["1", "2", "3", "4", "5", "6", "7", "8", "9"].map(d => [d, d]),
]);

// What plain text in an agent's topic does, as data so it can be tested alone.
export function routeText(agentState, text) {
  const key = SHORT_KEYS.get(text.trim().toLowerCase());
  if (agentState === "blocked") {
    return key ? { keys: [key] } : { refuse: "⚠️ The agent is waiting at a dialog. Answer with a button, 1…9, y, n, enter or esc." };
  }
  return { send: text };
}

export function parseCommand(text) {
  const m = /^\/([a-z_]+)(?:@(\S+))?(?:\s+([\s\S]*))?$/i.exec(text?.trim() ?? "");
  return m ? { name: m[1].toLowerCase(), bot: m[2]?.toLowerCase() ?? null, args: (m[3] ?? "").trim() } : null;
}

const OURS = new Set(COMMANDS.map(c => c.command));

// Telegram keeps updates for 24 h. Text written while the bridge was down must
// not answer whatever dialog is open now.
export const STALE_SECONDS = 120;

export function makeCommands({
  api, hc: hc0, settings, state, save, herd, sync, buttons, dashboard, inbox, log, registry = makeRegistry(),
  bot = null, nowSec = () => Date.now() / 1000, session = async () => null, noticeMs = 5000,
  projects = async () => [], transcribe = makeTranscriber(), sessionsDir = SESSIONS_DIR, now = () => Date.now(),
  liveSessions = () => liveSessionIds(LIVE_DIR),
}) {
  // Every prompt typed here comes from Telegram: the agent's topic must not show it twice.
  // The rest of hc is hc0's own, read at each call.
  const hc = Object.create(hc0, { send: { value: async (t, text) => { sync?.fromTelegram?.(t, text); return hc0.send(t, text); } } });
  const chat_id = settings.chat_id;
  const owners = new Set(settings.owner_ids);
  const closeAsks = new Map(); // address → number of the latest /close question
  let closeIds = 0;
  const restartAsks = new Map(); // address → number of the latest /restart question
  let restartIds = 0;

  // The message goes; a short notice says why and goes after noticeMs.
  async function dropInEnded(msg) {
    await api.call("deleteMessage", { chat_id, message_id: msg.message_id }).catch(err => log(`delete message: ${err.message}`));
    const notice = await api.call("sendMessage", {
      chat_id, message_thread_id: msg.message_thread_id, text: "Agent has ended. Messages here are not kept.", disable_notification: true,
    }).catch(err => log(`notice: ${err.message}`));
    if (notice?.message_id) {
      setTimeout(() => api.call("deleteMessage", { chat_id, message_id: notice.message_id }).catch(() => {}), noticeMs);
    }
  }

  const reply = (msg, text, extra = {}) =>
    api.call("sendMessage", {
      chat_id, text, parse_mode: "HTML", link_preview_options: { is_disabled: true },
      ...(msg.is_topic_message ? { message_thread_id: msg.message_thread_id } : {}),
      reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true },
      ...extra,
    });

  // 👀 on the owner's message: the agent has it. A chat that does not allow the reaction only logs.
  const seen = (msg) => api.call("setMessageReaction", {
    chat_id, message_id: msg.message_id, reaction: [{ type: "emoji", emoji: "👀" }],
  }).catch(err => log(`reaction: ${err.message}`));

  // A voice message or video note as text. The text goes into the topic as a reply to it,
  // so the owner sees what the agent got. Null: refused, with the reason posted.
  async function transcript(msg) {
    const voice = voiceOf(msg);
    if (voice.size > MAX_BYTES) { await reply(msg, "⚠️ Files over 20 MB cannot be received by a bot."); return null; }
    api.call("sendChatAction", { chat_id, message_thread_id: msg.message_thread_id, action: "typing" }).catch(() => {});
    const { bytes } = await api.download(voice.id);
    const text = await transcribe(bytes, voice.name, voice.seconds);
    if (!text) { await reply(msg, "⚠️ No speech was recognised."); return null; }
    const shown = text.length > 3500 ? `${text.slice(0, 3500)}…` : text;
    await reply(msg, `🎙 <i>${escapeHtml(shown)}</i>`, { disable_notification: true });
    return text;
  }

  const where = (cmd) => ROOT_ONLY.has(cmd) ? "Use /" + cmd + " in the root topic." : "Use /" + cmd + " in an agent's topic.";

  // Remembers groups and topics for the settings wizard; true when state changed.
  function remember(msg) {
    return rememberMessage(state, msg);
  }

  async function onRootCommand(msg, cmd) {
    if (cmd.name === "new") {
      const spaces = (await hc.spaces()).filter(s => s.folder);
      // Corral's saved projects whose space is closed: a press opens a space there.
      const open = new Set(spaces.map(s => s.folder));
      const closed = (await projects()).filter(p => !open.has(p.folder));
      if (!spaces.length && !closed.length) return reply(msg, "No workspaces in Herdr.");
      const rows = [
        ...spaces.map(s => [{ text: s.name || s.folder, callback_data: buttons.register({
          type: "new", space: { id: s.id, name: s.name, folder: s.folder }, tab: tabFor(s, (t) => !!herd.get(t)),
        }) }]),
        ...closed.map(p => [{ text: `${p.name} · not open`, callback_data: buttons.register({
          type: "new", space: { id: null, name: p.name, folder: p.folder }, tab: null,
        }) }]),
      ];
      return reply(msg, "Start Claude in which workspace?", { reply_markup: { inline_keyboard: rows } });
    }
    if (cmd.name === "clear") return askClear(msg);
    if (cmd.name === "resume") return onResume(msg, cmd.args);
  }

  // /resume <id>: that session goes on in its folder. /resume alone: the recent sessions as buttons.
  async function onResume(msg, id) {
    if (!id) {
      // Only sessions no Claude Code runs now: a running one goes on where it is.
      const list = await recentSessions(10, sessionsDir, await running());
      if (!list.length) return reply(msg, "No closed Claude sessions found on this Mac.");
      const rows = list.map(s => [{ text: sessionLabel(s, now()), callback_data: buttons.register({ type: "resume", id: s.id }) }]);
      return reply(msg, "Go on with which session?", { reply_markup: { inline_keyboard: rows } });
    }
    if (!SESSION_ID.test(id)) return reply(msg, `⚠️ <code>${escapeHtml(id)}</code> is not a session id.`);
    const busy = await runningAnswer(id);
    if (busy) return reply(msg, busy);
    const s = await findSession(id, sessionsDir);
    if (!s) return reply(msg, `⚠️ No session <code>${escapeHtml(id)}</code> on this Mac.`);
    const sent = await reply(msg, `Starting session <code>${id}</code>…`);
    return startSession({ message: sent }, s.cwd, id);
  }

  // The topic of a live agent on this session, or null.
  function runningTopic(id) {
    const address = Object.keys(state.agents).find(a => state.agents[a].session_id === id && herd.live(a));
    return address ? state.agents[address].topic_id : null;
  }

  // The ids of running sessions: Claude Code's own list, and the live agents the bridge knows.
  async function running() {
    const ids = await liveSessions().catch(() => new Set());
    for (const a of Object.keys(state.agents)) if (state.agents[a].session_id && herd.live(a)) ids.add(state.agents[a].session_id);
    return ids;
  }

  // What /resume says for a session that runs now, or null when it does not run.
  async function runningAnswer(id) {
    const topic = runningTopic(id);
    if (topic) return `This session runs already. <a href="${topicLink(chat_id, topic)}">Open its topic →</a>`;
    if ((await running()).has(id)) return "This session runs already in a terminal on this Mac.";
    return null;
  }

  // claude --resume <id> in the session's folder; the session keeps its topic (resume() finds it by the id).
  async function startSession(q, folder, id) {
    const spaces = await hc.spaces().catch(() => []);
    const { space, tab } = spaceFor(spaces, folder, (t) => !!herd.get(t));
    return startIn(q, space, tab, ["claude", "--resume", id]);
  }

  // Starts Claude and edits q's message: starting, started, then a link to its topic.
  async function startIn(q, space, tab, argv = ["claude"]) {
    const name = escapeHtml(space.name || space.folder);
    await edit(q, `Starting Claude in <b>${name}</b>…`);
    let started;
    try {
      started = await hc.startClaude(space, tab, argv);
    } catch (err) {
      return edit(q, `⚠️ Claude did not start in <b>${name}</b>: ${escapeHtml(err.message)}`);
    }
    await edit(q, `Started Claude in <b>${name}</b>.`);
    // Its topic now, before Claude reports anything: a first question lands there.
    // The root message then links to it, so one tap goes there.
    let topicId;
    try {
      topicId = await sync.starting(herd.live(started.address) ?? {
        address: started.address, cwd: space.folder, title: "",
        project: projectOf(`${space.name} / `, space.folder),
      });
    } catch (err) {
      return log(`topic for ${started.address}: ${err.message}`);
    }
    if (topicId) await edit(q, `Started Claude in <b>${name}</b>. <a href="${topicLink(chat_id, topicId)}">Open its topic →</a>`);
  }

  // The confirm press deletes exactly the topics the question counted: those of ended
  // agents, and those the bridge made but no longer knows (the state was cleared).
  async function askClear(msg) {
    const topics = clearable(state, registry, settings);
    if (!topics.length) return reply(msg, "Nothing to clear.");
    const plural = (k) => `${k} topic${k === 1 ? "" : "s"}`;
    const ended = state.ended.length, lost = topics.length - ended;
    const what = [ended && `${plural(ended)} of ended agents`, lost && `${plural(lost)} with no agent`].filter(Boolean).join(" and ");
    return reply(msg, `Delete ${what}?`, {
      reply_markup: { inline_keyboard: [[
        { text: "Delete all", callback_data: buttons.register({ type: "clear", topics }) },
        { text: "Cancel", callback_data: buttons.register({ type: "cancel" }) },
      ]] },
    });
  }

  async function onAgentCommand(msg, cmd, agent) {
    if (cmd.name === "claude") {
      const btn = ([text, label]) => ({ text: label, callback_data: buttons.register({ type: "cc", address: agent.address, text }) });
      // Context and cost come from the statusline, as /status here: the answer is in Telegram.
      const row = [...CLAUDE_COMMANDS.map(btn), { text: "🧠 Context & cost", callback_data: buttons.register({ type: "card", address: agent.address }) }];
      return reply(msg, "Claude: a press acts on this agent.", { reply_markup: { inline_keyboard: [row] }, disable_notification: true });
    }
    if (cmd.name === "restart") {
      const rq = ++restartIds;
      const ask = (go) => buttons.register({ type: "restart", address: agent.address, go, rq });
      restartAsks.set(agent.address, rq);
      return reply(msg, `Restart <b>${escapeHtml(await sync.nameOf(agent))}</b> on its session?`, {
        reply_markup: { inline_keyboard: [[
          { text: "Restart", callback_data: ask(true) },
          { text: "Cancel", callback_data: ask(false) },
        ]] },
      });
    }
    if (cmd.name === "stop") {
      await hc.keys(agent.address, "esc");
      return reply(msg, "⏹ sent esc");
    }
    if (cmd.name === "close") {
      const cq = ++closeIds;
      const ask = (mode) => buttons.register({ type: "close", address: agent.address, mode, cq });
      const ids = { close: ask("close"), delete: ask("delete"), cancel: ask("cancel") };
      closeAsks.set(agent.address, cq);
      return reply(msg, `End <b>${escapeHtml(await sync.nameOf(agent))}</b>?`, {
        reply_markup: { inline_keyboard: [
          [{ text: "End & close topic", callback_data: ids.close }],
          [{ text: "End & delete topic", callback_data: ids.delete }],
          [{ text: "Cancel", callback_data: ids.cancel }],
        ] },
      });
    }
  }

  async function onMessage(msg) {
    if (remember(msg)) save();
    if (msg.chat?.id !== chat_id) return;
    // The bot's own service messages (a topic made, renamed, closed) come back as updates:
    // not a person's message, so no "ignored" line either.
    if (msg.from?.is_bot) return;
    if (!owners.has(msg.from?.id)) {
      log(`ignored a message from user ${msg.from?.id ?? "?"}`);
      return;
    }
    const thread = msg.is_topic_message ? msg.message_thread_id : null;
    const isRoot = thread === settings.root_topic_id;
    const address = thread ? sync.addressOf(thread) : null;
    const agent = address ? herd.get(address) : null;
    const endedTopic = thread && state.ended.some(e => e.topic_id === thread);
    let cmd = msg.text ? parseCommand(msg.text) : null;
    // /stop@other_bot is for another bot in the group.
    if (cmd?.bot && bot && cmd.bot !== bot.toLowerCase()) return;
    // In an agent's topic, a slash command that is not ours is Claude's own
    // (/compact, /model, /cost…): it goes to the agent as text.
    if (cmd && agent && !OURS.has(cmd.name)) cmd = null;

    // A closed topic still takes messages from admins (the owner is one), and
    // Telegram cannot stop that: the bridge removes them instead.
    if (endedTopic) return dropInEnded(msg);

    if (cmd) {
      if (cmd.name === "status") {
        if (agent) return reply(msg, await renderAgent(agent, await sync.nameOf(agent), session));
        return reply(msg, renderStatus(herd.list(), state, chat_id));
      }
      if (cmd.name === "help") return reply(msg, agent ? HELP_AGENT : HELP_ROOT, { reply_markup: KEYBOARD });
      // /init is the setup command (Corral's settings pair the group with it); here the group is connected already.
      if (cmd.name === "init" || cmd.name === "start") return reply(msg, "Already set up: this group is connected to Corral. /help lists the commands.");
      if (ROOT_ONLY.has(cmd.name)) return isRoot ? onRootCommand(msg, cmd) : reply(msg, where(cmd.name));
      if (AGENT_ONLY.has(cmd.name)) {
        if (agent) return onAgentCommand(msg, cmd, agent);
        return reply(msg, address ? "Claude is still starting." : where(cmd.name));
      }
      return reply(msg, "Unknown command. /help lists them.");
    }

    if (!agent) {
      if (address) return reply(msg, "Claude is still starting. Answer its question with the buttons above.");
      return; // root or another topic: plain talk is left alone
    }

    if (nowSec() - (msg.date ?? nowSec()) > STALE_SECONDS) {
      return reply(msg, "⚠️ Sent while the bridge was offline, so not delivered. Send it again if it still applies.");
    }

    try {
      // A reply to another message says so first. A file in that message goes along, so a
      // photo refused at a dialog reaches the agent when a later message answers it.
      const answered = agent.state === "blocked" ? null : repliedTo(msg);
      const answeredFile = answered && fileOf(answered);
      const quote = answered && replyContext(msg, answeredFile && answeredFile.size <= MAX_BYTES
        ? await deliverFile({ file: answeredFile, agent, api, hc, inbox }) : null);
      if (msg.photo || msg.document) {
        const answer = await handleFile({ msg, agent, api, hc, inbox, quote });
        return await (answer ? reply(msg, answer) : seen(msg));
      }
      const text = msg.voice || msg.video_note ? await transcript(msg) : msg.text;
      if (!text) return;
      const route = routeText(agent.state, text);
      if (route.refuse) return reply(msg, route.refuse);
      if (route.keys) { await hc.keys(agent.address, ...route.keys); sync.answered(agent.address); }
      else await hc.send(agent.address, quote ? `${quote}\n${route.send}` : route.send);
      return seen(msg);
    } catch (err) {
      log(`deliver to ${agent.address}: ${err.message}`);
      return reply(msg, `⚠️ Not delivered: ${escapeHtml(err.message)}`);
    }
  }

  const answer = (q, text) => api.call("answerCallbackQuery", { callback_query_id: q.id, ...(text ? { text } : {}) });
  const edit = (q, text) => api.call("editMessageText", {
    chat_id, message_id: q.message.message_id, text, parse_mode: "HTML", reply_markup: { inline_keyboard: [] },
    link_preview_options: { is_disabled: true },
  }).catch(err => log(`edit: ${err.message}`));

  async function deleteTopic(topicId) {
    try {
      await api.call("deleteForumTopic", { chat_id, message_thread_id: topicId });
    } catch (err) {
      // Already gone by hand: drop it from the list all the same.
      if (!/thread not found|TOPIC_ID_INVALID/i.test(err.message)) throw err;
    }
    state.ended = state.ended.filter(e => e.topic_id !== topicId);
    registry.drop(topicId);
    save();
  }

  // /restart: Claude starts again on the same session to the right of the old terminal, in its tab;
  // then the old one ends. The new one first, so the space does not close with its last pane.
  async function restart(q, address) {
    const agent = herd.get(address);
    const known = state.agents[address];
    const sid = known?.session_id ?? null;
    const spaces = await hc.spaces().catch(() => []);
    const place = placeOf(spaces, address) ?? spaceFor(spaces, agent.cwd, (t) => !!herd.get(t));
    const argv = sid ? ["claude", "--resume", sid] : ["claude"];
    const started = await hc.startClaude({ ...place.space, folder: agent.cwd || place.space.folder }, place.tab, argv);
    await sync.handOver(address, started.address, agent.cwd || null);
    await hc.kill(address).catch(err => log(`kill ${address}: ${err.message}`));
    await hc.rm(address).catch(err => log(`rm ${address}: ${err.message}`));
    return edit(q, sid ? "Restarted on the same session." : "Restarted. No session id was known: this is a new session.");
  }

  async function onCallback(q) {
    if (q.message?.chat?.id !== chat_id || !owners.has(q.from?.id)) {
      log(`ignored a button press from user ${q.from?.id ?? "?"}`);
      return answer(q, "Not allowed.");
    }
    const entry = q.data === "clearask" ? { type: "clearask" } : buttons.get(q.data);
    if (!entry) return answer(q, "This button has expired.");

    switch (entry.type) {
      case "opt": {
        const open = sync.questions.get(entry.address);
        // A question before Claude starts has no blocked status: a live terminal is enough.
        const waiting = open?.pending ? !!herd.live(entry.address) : herd.get(entry.address)?.state === "blocked";
        if (!open || open.qid !== entry.qid || !waiting) {
          return answer(q, "This question is no longer open.");
        }
        // Claude can go from one dialog to the next without leaving blocked:
        // the key goes only to the dialog the button was made for.
        try {
          // Two permission prompts have the same options: what they ask is compared too.
          const screen = await hc.read(entry.address);
          if (dialogKey(parseChoices(screen)) !== open.labels || dialogHead(screen) !== open.head) {
            sync.answered(entry.address);
            return answer(q, "The dialog has changed.");
          }
          await hc.keys(entry.address, ...entry.keys);
        } catch (err) {
          log(`option ${entry.address}: ${err.message}`);
          return answer(q, `Not delivered: ${err.message}`.slice(0, 190));
        }
        sync.questions.delete(entry.address);
        sync.answered(entry.address);
        await answer(q);
        return api.call("editMessageReplyMarkup", {
          chat_id, message_id: q.message.message_id,
          reply_markup: { inline_keyboard: [[{ text: `✅ ${entry.n} · ${entry.label}`.slice(0, 64), callback_data: "noop" }]] },
        }).catch(err => log(`edit buttons: ${err.message}`));
      }
      case "close": {
        if (closeAsks.get(entry.address) !== entry.cq || !herd.get(entry.address)) {
          await answer(q, "This question is no longer open.");
          return edit(q, "Not closed.");
        }
        closeAsks.delete(entry.address);
        if (entry.mode === "cancel") { await answer(q); return edit(q, "Not closed."); }
        await answer(q);
        await edit(q, entry.mode === "delete" ? "Ending, the topic will be deleted…" : "Ending…");
        try {
          return await sync.endAgent(entry.address, entry.mode);
        } catch (err) {
          log(`end ${entry.address}: ${err.message}`);
          return edit(q, `⚠️ Could not end the agent: ${escapeHtml(err.message)}`);
        }
      }
      case "cc": {
        // A Claude command from /claude or a note's button: typed in the agent as if sent as text.
        const agent = herd.get(entry.address);
        if (!agent) return answer(q, "The agent has ended.");
        if (agent.state === "blocked") return answer(q, "The agent is waiting at a dialog. Answer it first.");
        try {
          await hc.send(entry.address, entry.text);
        } catch (err) {
          log(`send ${entry.text} to ${entry.address}: ${err.message}`);
          return answer(q, `Not delivered: ${err.message}`.slice(0, 190));
        }
        return answer(q, `Sent ${entry.text}`);
      }
      case "card": {
        const agent = herd.get(entry.address);
        if (!agent) return answer(q, "The agent has ended.");
        await answer(q);
        return api.call("sendMessage", {
          chat_id, message_thread_id: q.message.message_thread_id, text: await renderAgent(agent, await sync.nameOf(agent), session),
          parse_mode: "HTML", link_preview_options: { is_disabled: true }, disable_notification: true,
        }).catch(err => log(`card ${entry.address}: ${err.message}`));
      }
      case "deltopic": {
        if (!state.ended.some(e => e.topic_id === entry.topic_id)) return answer(q, "Nothing to delete.");
        await answer(q);
        return deleteTopic(entry.topic_id);
      }
      case "clearask": {
        await answer(q);
        return askClear({ ...q.message, message_id: q.message.message_id });
      }
      case "clear": {
        buttons.drop(q.data);
        // Only what is still clearable: a topic its agent took back since the question stays.
        const now = new Set([...state.ended.map(e => e.topic_id), ...orphans(state, registry, settings)]);
        const list = entry.topics.filter(id => now.has(id));
        await answer(q);
        let n = 0;
        for (const id of list) {
          try { await deleteTopic(id); n++; } catch (err) { log(`delete topic ${id}: ${err.message}`); }
        }
        dashboard.refresh();
        return edit(q, `Deleted ${n} topic${n === 1 ? "" : "s"}.`);
      }
      case "cancel": {
        await answer(q);
        return edit(q, "Cancelled.");
      }
      case "new": {
        buttons.drop(q.data);
        await answer(q);
        let { space, tab } = entry;
        // A closed project's space may have opened since the list: Claude goes there, not into a second space.
        if (!space.id) {
          const now = (await hc.spaces().catch(() => [])).find(s => s.folder === space.folder);
          if (now) {
            space = { id: now.id, name: now.name, folder: now.folder };
            tab = tabFor(now, (t) => !!herd.get(t));
          }
        }
        return startIn(q, space, tab);
      }
      case "resume": {
        buttons.drop(q.data);
        await answer(q);
        const busy = await runningAnswer(entry.id);
        if (busy) return edit(q, busy);
        const s = await findSession(entry.id, sessionsDir);
        if (!s) return edit(q, `⚠️ No session <code>${escapeHtml(entry.id)}</code> on this Mac.`);
        return startSession(q, s.cwd, entry.id);
      }
      case "resumetopic": {
        const e = state.ended.find(x => x.topic_id === entry.topic_id);
        if (!e?.session_id) return answer(q, "Nothing to restart.");
        await answer(q);
        // The folder: the ended entry's, else the one the session file names.
        const folder = e.cwd ?? (await findSession(e.session_id, sessionsDir))?.cwd;
        if (!folder) return sync.send(e.topic_id, "⚠️ The folder of this session is not known.").catch(err => log(`post ${e.topic_id}: ${err.message}`));
        const spaces = await hc.spaces().catch(() => []);
        const { space, tab } = spaceFor(spaces, folder, (t) => !!herd.get(t));
        try {
          await hc.startClaude(space, tab, ["claude", "--resume", e.session_id]);
        } catch (err) {
          // The topic is closed: an error goes as the button's answer.
          return log(`restart session ${e.session_id}: ${err.message}`);
        }
        return api.call("editMessageReplyMarkup", { chat_id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } })
          .catch(err => log(`edit buttons: ${err.message}`));
      }
      case "restart": {
        if (restartAsks.get(entry.address) !== entry.rq || !herd.get(entry.address)) {
          await answer(q, "This question is no longer open.");
          return edit(q, "Not restarted.");
        }
        restartAsks.delete(entry.address);
        await answer(q);
        if (!entry.go) return edit(q, "Not restarted.");
        await edit(q, "Restarting…");
        try {
          return await restart(q, entry.address);
        } catch (err) {
          log(`restart ${entry.address}: ${err.message}`);
          return edit(q, `⚠️ Could not restart: ${escapeHtml(err.message)}`);
        }
      }
      default:
        return answer(q);
    }
  }

  async function handle(update) {
    if (update.my_chat_member) {
      if (rememberChat(state, update.my_chat_member.chat)) save();
      return;
    }
    if (update.callback_query) {
      if (update.callback_query.data === "noop") return answer(update.callback_query);
      return onCallback(update.callback_query);
    }
    if (update.message) return onMessage(update.message);
  }

  return { handle };
}
