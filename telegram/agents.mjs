// Agents → Telegram: one forum topic per agent, named "[project] session title",
// its status as the topic icon, the last reply on done, the screen and option
// buttons when it waits, and the close/delete path when it ends.
import { escapeHtml, splitText } from "./telegram.mjs";
import { richParts, splitParts, markdownToHtml, HTML_PART_CHARS, copyables, copyMessages } from "./format.mjs";
import { tailScreen, parseChoices, dialogHead } from "./dialog.mjs";
import { makeRegistry } from "./config.mjs";
import { makeStatus } from "./status.mjs";
import { filesIn, sendFiles } from "./outbox.mjs";

export const EMOJI = { starting: "🎬", working: "⚡", blocked: "❓", done: "✅", idle: "☕", ended: "🏁" };

// Topic icons come from Telegram's own set (getForumTopicIconStickers); an
// emoji in the name shows on some clients only. The first emoji of each list is
// in the set every group can use without Premium; the others stand in if
// Telegram changes it.
const ICON_CHOICES = {
  starting: ["🎬", "👀"],
  working: ["⚡", "🔥"],
  blocked: ["❓", "⁉", "❗"],
  done: ["✅", "🏆"],
  idle: ["☕", "💬"],
  ended: ["🏁", "🏆"],
};
const bare = (e) => String(e ?? "").replace(/️/g, "");

export function pickIcons(stickers) {
  const byEmoji = new Map((stickers ?? []).map(s => [bare(s.emoji), s.custom_emoji_id]));
  return Object.fromEntries(Object.entries(ICON_CHOICES).map(([state, list]) => [state, list.map(e => byEmoji.get(bare(e))).find(Boolean) ?? null]));
}

export async function loadIcons(api, log = () => {}) {
  try {
    const stickers = await api.call("getForumTopicIconStickers", {});
    const icons = pickIcons(stickers);
    const byId = new Map((stickers ?? []).map(s => [s.custom_emoji_id, s.emoji]));
    log(`topic icons: ${Object.entries(icons).map(([k, id]) => `${k} ${id ? byId.get(id) : "none"}`).join(", ")}`);
    return icons;
  } catch (err) {
    log(`topic icons: ${err.message}`);
    return pickIcons([]);
  }
}

export const topicName = (project, title) => `[${project}] ${title || "new session"}`.slice(0, 128);

// Telegram's ways of saying the topic is gone (deleted by hand in the group).
const TOPIC_GONE = /thread not found|TOPIC_ID_INVALID|TOPIC_DELETED/i;
const TOPIC_CLOSED = /TOPIC_CLOSED/i;
const NOT_MODIFIED = /not.modified/i; // "message is not modified", "TOPIC_NOT_MODIFIED"
const MESSAGE_GONE = /message to edit not found|MESSAGE_ID_INVALID/i;

// The pinned message of an agent's topic: its folder, its model and its Claude session id, which one tap copies.
export const pinText = (cwd, sid, model = null) => [
  `Started in <code>${escapeHtml(cwd ?? "")}</code>`,
  ...(model ? [`Model: ${escapeHtml(model)}`] : []),
  `Session: ${sid ? `<code>${escapeHtml(sid)}</code>` : "not known yet"}`,
].join("\n");

// The model as the statusline shows it: "Opus 5.5 (medium)". Null when Claude has not reported it.
export function modelOf(info) {
  const name = info?.model?.display_name;
  if (!name) return null;
  const effort = info?.effort?.level;
  return typeof effort === "string" && effort ? `${name} (${effort})` : name;
}

// Context use that gets a message in the topic, in per cent. Each level is told once; after
// /compact or /clear the use drops and the levels above it can be told again.
export const CONTEXT_LEVELS = [50, 75, 90];
export function contextLevel(pct, levels = CONTEXT_LEVELS) {
  return levels.filter(l => pct >= l).at(-1) ?? 0;
}
const ktokens = (n) => n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);

// Claude Code (2.1.336 and later) gives used_percentage of the auto-compact window, not of
// context_window_size, and does not give that window: it is worked out from the per cent, to 10k.
// Null when the per cent is of the whole window (auto-compact off, an older Claude Code).
export function compactWindow(ctx) {
  const { used_percentage: pct, total_input_tokens: used, context_window_size: size } = ctx ?? {};
  if (!pct || !used || !size || Math.abs(used * 100 / size - pct) <= 1) return null;
  return Math.round(used * 100 / pct / 10000) * 10000;
}

// The tokens behind the per cent, for the context note and /status; "" when Claude gives none.
export function contextUsed(ctx) {
  if (!ctx?.total_input_tokens) return "";
  const used = ktokens(ctx.total_input_tokens);
  const size = ctx.context_window_size ? ktokens(ctx.context_window_size) : null;
  const compact = compactWindow(ctx);
  if (compact) return `${used} of ~${ktokens(compact)} before auto-compact, ${size} in total`;
  return size ? `${used} of ${size} tokens` : `${used} tokens`;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// What a dialog asks, to tell one dialog from the next while the agent waits.
export const dialogKey = (options) => (options ?? []).map(o => `${o.n}.${o.label}`).join("|");

// The Claude session a command line resumes: `claude --resume <id>`, `-r <id>` or `--resume=<id>`.
export function resumedSession(argv) {
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i++) {
    const a = String(list[i]);
    if (a.startsWith("--resume=")) return a.slice(9) || null;
    if ((a === "--resume" || a === "-r") && list[i + 1] && !String(list[i + 1]).startsWith("-")) return String(list[i + 1]);
  }
  return null;
}

export function makeSync({
  api, hc, settings, state, save, log, buttons, herd, icons = {}, registry = makeRegistry(),
  lastReply, session = async () => null, formatting = async () => settings, throttleMs = 10000, blockedDelayMs = 1500, dialogCheckMs = 5000, now = () => Date.now(),
  replyTries = 6, replyRetryMs = 500, startCheckMs = 5000, startGiveUpMs = 300000, sessionTries = 4, sessionRetryMs = 500,
  activity = null, statusTickMs = 5000, settleMs = 5000, outboxDeny = [], filesOf = filesIn,
}) {
  const chat_id = settings.chat_id;
  const posted = new Map();    // address → the last reply posted, to tell a new one
  const renames = new Map();   // address → { timer, at }
  const creating = new Map();  // address → Promise of the new topic
  const watches = new Map(); // address → timer of the look at a blocked agent's screen
  const questions = new Map(); // address → { qid, message_id, labels, pending } of the latest question
  const ending = new Map();    // address → "close" | "delete", set by /close
  const moved = new Set();     // addresses whose session went on in another terminal, with its topic
  const early = new Set();     // addresses whose reply went while the status stayed working (background agents)
  const typedHere = new Map(); // address → [{ key, at }] prompts the bridge typed, which the topic has already
  const sentFiles = new Map(); // address → Set of files sent (path, mtime, size): an unchanged file goes once
  let qids = 0;

  const send = (topicId, text, extra = {}) =>
    api.call("sendMessage", { chat_id, message_thread_id: topicId, text, parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...extra });

  // The status line of each turn (status.mjs), read from the transcript by `activity`. Without
  // a reader there is none. It goes without sound: the reply and the questions are what notify.
  const status = activity ? makeStatus({
    api, chat_id, log, now, tickMs: statusTickMs, settleMs,
    read: async (agent, track) => { const turn = await activity(agent, track); await mirror(agent, turn); return turn; },
    post: (agent, text) => inTopic(agent, (id) => send(id, text, { disable_notification: true })),
    onEnd: (agent) => postEarly(agent),
  }) : { begin() {}, leave() {}, async finish() {}, drop() {} };

  // ---------------------------------------------------------------- prompts typed at the desk

  // The topic shows the whole talk: a prompt typed in the terminal goes there too, without sound.
  // A prompt the bridge typed for a Telegram message is in the topic already: fromTelegram notes it.
  const SAID_WAIT_MS = 120000;
  const keyOf = (text) => String(text ?? "").replace(/\s+/g, " ").trim();
  // Claude shows a pasted image path as [Image #1]: without paths and images, the words still match.
  const looseKeyOf = (text) => keyOf(String(text ?? "").replace(/\[Image #\d+\]/g, " ").replace(/(^|\s)\/\S+/g, " "));

  function fromTelegram(address, text) {
    // A slash command is no prompt in the transcript.
    if (String(text ?? "").trim().startsWith("/")) return;
    const list = (typedHere.get(address) ?? []).filter(e => now() - e.at < SAID_WAIT_MS);
    list.push({ key: keyOf(text), loose: looseKeyOf(text), at: now() });
    typedHere.set(address, list);
  }

  function wasFromTelegram(address, text) {
    const list = (typedHere.get(address) ?? []).filter(e => now() - e.at < SAID_WAIT_MS);
    typedHere.set(address, list);
    let i = list.findIndex(e => e.key === keyOf(text));
    if (i < 0) i = list.findIndex(e => e.loose === looseKeyOf(text));
    if (i < 0) return false;
    list.splice(i, 1);
    return true;
  }

  // `said_at` keeps the place in the topic's entry: a restart does not post a prompt twice. A topic
  // that has no place yet starts a minute back, so the prompt that woke the agent is not lost.
  async function mirror(agent, turn) {
    const said = turn?.said ?? [];
    const known = state.agents[agent.address];
    if (!said.length || !known) return;
    if (!known.said_at) { known.said_at = new Date(now() - 60000).toISOString(); save(); }
    for (const p of said) {
      if (!(p.at > known.said_at)) continue;
      known.said_at = p.at;
      save();
      if (wasFromTelegram(agent.address, p.text)) continue;
      try {
        await inTopic(agent, async (id) => {
          for (const c of splitText(p.text, 3900)) await send(id, `🖥 ${escapeHtml(c)}`, { disable_notification: true });
        });
      } catch (err) {
        log(`prompt ${agent.address}: ${err.message}`);
      }
    }
  }

  // The card's title: the terminal title Claude sets, else the session name the statusline saw.
  async function nameOf(agent) {
    const title = agent.title || (await session(agent.pid))?.session_name || "";
    return topicName(agent.project, title);
  }

  // The Claude session in a terminal: the id its command line resumes, else the one its
  // statusline reports. The statusline comes a moment after Claude starts, so it is asked a few times.
  async function sessionIdOf(agent, tries = sessionTries) {
    for (let i = 0; i < tries; i++) {
      const fg = (await hc.get?.(agent.address).catch(() => null))?.foreground;
      const sid = resumedSession(fg?.argv) ?? (await session(fg?.pid ?? agent.pid))?.session_id;
      if (sid) return sid;
      if (i < tries - 1) await sleep(sessionRetryMs);
    }
    return null;
  }

  async function create(agent, name, iconState, session_id) {
    const icon = icons[iconState];
    const topic = await api.call("createForumTopic", { chat_id, name, ...(icon ? { icon_custom_emoji_id: icon } : {}) });
    registry.add(topic.message_thread_id);
    const entry = { topic_id: topic.message_thread_id, title: topic.name, icon: icon ?? null, icon_ok: !!icon, state: iconState, session_id: session_id ?? null, cwd: agent.cwd ?? null };
    state.agents[agent.address] = entry;
    save();
    await postPin(entry);
    return topic.message_thread_id;
  }

  // The topic's first message, pinned without a sound: the folder and the session id.
  async function postPin(entry) {
    const text = pinText(entry.cwd, entry.session_id, entry.model);
    const msg = await send(entry.topic_id, text, { disable_notification: true });
    Object.assign(entry, { pin_message_id: msg?.message_id ?? null, pin_text: text });
    save();
    if (entry.pin_message_id) {
      await api.call("pinChatMessage", { chat_id, message_id: entry.pin_message_id, disable_notification: true })
        .catch(err => log(`pin in ${entry.topic_id}: ${err.message}`));
    }
  }

  // The pinned message follows the session id and the folder: one message, edited. A topic
  // from before the pin, or a pinned message deleted by hand, gets a new one.
  async function updatePin(entry) {
    if (!entry) return;
    if (!entry.pin_message_id) return postPin(entry);
    const text = pinText(entry.cwd, entry.session_id, entry.model);
    if (entry.pin_text === text) return;
    try {
      await api.call("editMessageText", { chat_id, message_id: entry.pin_message_id, text, parse_mode: "HTML" });
    } catch (err) {
      if (MESSAGE_GONE.test(err.message)) { entry.pin_message_id = null; return postPin(entry); }
      if (!NOT_MODIFIED.test(err.message)) throw err;
    }
    entry.pin_text = text;
    save();
  }
  // A message in the topic when the context fills past a level; the top level notifies with sound.
  async function contextCheck(address, info) {
    const known = state.agents[address];
    const ctx = info?.context_window;
    if (!known || ctx?.used_percentage == null) return;
    const pct = Number(ctx.used_percentage);
    const level = contextLevel(pct);
    const told = known.ctx_level ?? 0;
    if (level === told) return;
    known.ctx_level = level;
    save();
    if (level < told) return; // /compact or /clear: quiet, and the levels above can be told again
    const used = contextUsed(ctx);
    const hint = level >= CONTEXT_LEVELS.at(-1) ? "Send /compact now, or start a new session." : "Send /compact to make room.";
    await send(known.topic_id, `🧠 Context is ${Math.round(pct)}% full${used && ` (${used})`}. ${hint}`, {
      disable_notification: level < CONTEXT_LEVELS.at(-1),
      reply_markup: { inline_keyboard: [[{ text: "🗜 Compact", callback_data: buttons.register({ type: "cc", address, text: "/compact" }) }]] },
    })
      .catch(err => log(`context note ${known.topic_id}: ${err.message}`));
  }

  const refreshPin = (address) => updatePin(state.agents[address]).catch(err => log(`pin of ${address}: ${err.message}`));

  // A session that goes on in another terminal (a restart, Restore, `claude --resume`) keeps its
  // topic: an ended one opens again, and a live one moves over from the terminal it leaves.
  // Null when the session has no topic, or its topic is gone.
  async function resume(agent, session_id) {
    if (!session_id) return null;
    const from = Object.keys(state.agents).find(a => a !== agent.address && state.agents[a].session_id === session_id);
    if (from) {
      const known = state.agents[from];
      delete state.agents[from];
      // Still an agent there (Restart: the new pane comes before the old one closes): its ended event is the topic's no more.
      if (herd.get(from)) moved.add(from);
      state.agents[agent.address] = { ...known, state: agent.state, cwd: agent.cwd ?? known.cwd ?? null };
      save();
      log(`${agent.address} took over topic ${known.topic_id} from ${from}`);
      scheduleRename(agent.address);
      await refreshPin(agent.address);
      return known.topic_id;
    }
    const i = state.ended.findLastIndex(e => e.session_id === session_id);
    if (i < 0) return null;
    const e = state.ended[i];
    state.ended.splice(i, 1);
    save();
    try {
      await api.call("reopenForumTopic", { chat_id, message_thread_id: e.topic_id });
    } catch (err) {
      if (TOPIC_GONE.test(err.message)) { registry.drop(e.topic_id); return null; }
      if (!NOT_MODIFIED.test(err.message)) log(`reopen topic ${e.topic_id}: ${err.message}`);
    }
    // The icon was 🏁: set as not taken, so the next rename sends the agent's own.
    state.agents[agent.address] = {
      topic_id: e.topic_id, title: e.title, icon: icons.ended ?? null, icon_ok: false, state: agent.state, session_id, cwd: agent.cwd ?? null,
      pin_message_id: e.pin_message_id ?? null, pin_text: e.pin_text ?? null, model: e.model ?? null,
    };
    save();
    await send(e.topic_id, `Resumed in <code>${escapeHtml(agent.cwd)}</code>`).catch(err => log(`post ${e.topic_id}: ${err.message}`));
    await refreshPin(agent.address);
    log(`${agent.address} resumed topic ${e.topic_id}`);
    scheduleRename(agent.address);
    return e.topic_id;
  }

  // The agent's topic, made on first need: its session's topic when it has one, else a new one.
  // A topic deleted by hand is made again.
  async function topicOf(agent, name, iconState = agent.state) {
    const known = state.agents[agent.address];
    if (known) return known.topic_id;
    if (!creating.has(agent.address)) {
      const make = async () => {
        const session_id = await sessionIdOf(agent);
        // The wait for the id is long: /restart may have handed this terminal a topic meanwhile.
        if (state.agents[agent.address]) return state.agents[agent.address].topic_id;
        return (await resume(agent, session_id)) ?? create(agent, name ?? await nameOf(agent), iconState, session_id);
      };
      creating.set(agent.address, make().finally(() => creating.delete(agent.address)));
    }
    return creating.get(agent.address);
  }

  // Runs fn(topicId). A topic closed by hand is reopened; a topic deleted by
  // hand is made again, but only while the agent lives and the topic is still
  // its own: a call that raced /close must not bring a deleted topic back.
  async function inTopic(agent, fn) {
    const id = await topicOf(agent);
    try {
      return await fn(id);
    } catch (err) {
      if (TOPIC_CLOSED.test(err.message)) {
        await api.call("reopenForumTopic", { chat_id, message_thread_id: id });
        return fn(id);
      }
      if (!TOPIC_GONE.test(err.message)) throw err;
      if (!herd.live(agent.address) || state.agents[agent.address]?.topic_id !== id) throw err;
      log(`topic of ${agent.address} is gone, making a new one`);
      registry.drop(id);
      delete state.agents[agent.address];
      return fn(await topicOf(agent));
    }
  }

  // Renames wait out the throttle and keep the last state: a flapping status
  // makes one edit, not ten ("topic edited" lines land in the topic).
  function scheduleRename(address) {
    const r = renames.get(address) ?? { timer: null, at: 0 };
    renames.set(address, r);
    if (r.timer) return;
    r.timer = setTimeout(() => {
      r.timer = null;
      r.at = now();
      rename(address).catch(err => log(`rename ${address}: ${err.message}`));
    }, Math.max(0, r.at + throttleMs - now()));
  }

  async function bounceIcon(topicId, icon) {
    const other = Object.values(icons).find(i => i && i !== icon);
    if (!other) return;
    await api.call("editForumTopic", { chat_id, message_thread_id: topicId, icon_custom_emoji_id: other });
    await api.call("editForumTopic", { chat_id, message_thread_id: topicId, icon_custom_emoji_id: icon });
  }

  async function rename(address) {
    const agent = herd.get(address);
    const known = state.agents[address];
    if (!agent || !known) return;
    const name = await nameOf(agent);
    const icon = icons[agent.state] ?? null;
    known.state = agent.state;
    const info = await session(agent.pid);
    const sid = info?.session_id;
    if (sid && known.session_id !== sid) { known.session_id = sid; save(); }
    if (agent.cwd && known.cwd !== agent.cwd) { known.cwd = agent.cwd; save(); }
    const model = modelOf(info);
    if (model && known.model !== model) { known.model = model; save(); }
    // A new id, folder or model edits the pinned message; a topic from before the pin gets one.
    await refreshPin(address);
    await contextCheck(address, info);
    // Only what changed goes: Telegram answers "not modified" to an edit whose
    // name is the same, and then keeps the old icon. An icon counts as set only
    // after Telegram took it (icon_ok); older state is checked once.
    const newName = known.title !== name;
    const newIcon = !!icon && (known.icon !== icon || !known.icon_ok);
    if (!newName && !newIcon) return;
    try {
      await inTopic(agent, (id) => api.call("editForumTopic", {
        chat_id, message_thread_id: id, ...(newName ? { name } : {}), ...(newIcon ? { icon_custom_emoji_id: icon } : {}),
      }));
    } catch (err) {
      if (!NOT_MODIFIED.test(err.message)) throw err;
      // Telegram can hold an icon its clients never got (an edit it answered
      // "not modified"). Another icon and back makes a real change they see.
      if (newIcon && !known.icon_ok) await bounceIcon(known.topic_id, icon);
    }
    known.title = name;
    known.icon = icon;
    known.icon_ok = !!icon;
    save();
    // The log stays in English: the session title (any language) is in the topic, not here.
    log(`${address} ${agent.state}, topic ${known.topic_id}${newName ? ", renamed" : ""}`);
  }

  // Claude Code can report done before the reply reaches the transcript. A
  // reply equal to the one posted last time is the previous turn's: wait and
  // read again, then give up and post the screen.
  async function freshReply(agent) {
    for (let i = 0; i < replyTries; i++) {
      const reply = await lastReply(agent.pid);
      if (reply && reply !== posted.get(agent.address)) {
        posted.set(agent.address, reply);
        return reply;
      }
      await sleep(replyRetryMs);
    }
    return null;
  }

  // Claude writes Markdown, and a rich message (Bot API 10.x) renders it: headings, bold, code, lists, tables.
  // format.mjs folds a long reply into <details> sections. If Telegram refuses one, it goes as plain text.
  const sendRich = (topicId, markdown) => api.call("sendRichMessage", {
    chat_id, message_thread_id: topicId, rich_message: { markdown, skip_entity_detection: false },
  });

  async function postDone(agent) {
    const reply = await freshReply(agent);
    // Done for a moment mid-turn has no reply and leaves the line to settle; a real end sums it up first.
    if (reply || herd.get(agent.address)?.state === "done") await status.finish(agent.address, "done");
    // The background agents finished with no turn after the last reply: that reply went already.
    const sentEarly = early.delete(agent.address);
    if (!reply && sentEarly) return;
    await sendReply(agent, reply);
  }

  // A turn that ended while the status stays working (background agents still run): Claude's
  // status says done only once they finish, so the transcript's end of the turn posts the reply.
  async function postEarly(agent) {
    const reply = await freshReply(agent);
    if (!reply) return;
    early.add(agent.address);
    await sendReply(agent, reply, false);
  }

  // `screen`: with no reply, a done agent's screen goes instead. The files the reply names follow it.
  async function sendReply(agent, reply, screen = true) {
    await sendText(agent, reply, screen);
    if (reply) await attach(agent, reply);
  }

  // Each file on this machine whose absolute path the reply names: pictures as photos, the rest as documents.
  // A file that fails is told in the log; the reply has gone already.
  async function attach(agent, reply) {
    if (!sentFiles.has(agent.address)) sentFiles.set(agent.address, new Set());
    try {
      const { files, big } = await filesOf(reply, { seen: sentFiles.get(agent.address), deny: outboxDeny });
      if (!files.length && !big.length) return;
      await inTopic(agent, async (id) => {
        if (files.length) await sendFiles({ upload: api.upload, chat_id, topicId: id, files, log });
        if (big.length) await send(id, `📎 Not sent, over 50 MB: ${big.map(escapeHtml).join(", ")}`, { disable_notification: true });
      });
      log(`${agent.address}: ${files.length} file(s) sent`);
    } catch (err) {
      log(`files ${agent.address}: ${err.message}`);
    }
  }

  async function sendText(agent, reply, screen) {
    // The formatter's options are read per reply: a change in Corral's settings needs no restart.
    const format = await formatting();
    // "Markdown": a classic message with Telegram's own formatting; HTML it refuses goes as plain text.
    if (reply && format.reply_format === "markdown") {
      await inTopic(agent, async (id) => {
        for (const part of splitParts(reply.trim(), HTML_PART_CHARS)) {
          try { await send(id, markdownToHtml(part) || "(empty)"); } catch (err) {
            if (TOPIC_GONE.test(err.message) || TOPIC_CLOSED.test(err.message)) throw err;
            log(`formatted message refused (${err.message}); sent as plain text`);
            for (const c of splitText(part)) await send(id, escapeHtml(c) || "(empty)");
          }
        }
      });
      return;
    }
    if (reply) {
      await inTopic(agent, async (id) => {
        for (const part of richParts(reply, { fold: format.fold_chars ?? 1200 })) {
          try { await sendRich(id, part); } catch (err) {
            // A gone or closed topic is inTopic's to handle; anything else about the rich message falls back.
            if (TOPIC_GONE.test(err.message) || TOPIC_CLOSED.test(err.message)) throw err;
            log(`rich message refused (${err.message}); sent as plain text`);
            for (const c of splitText(part)) await send(id, escapeHtml(c) || "(empty)");
          }
        }
        // Code in a rich message does not copy with a tap: the code to copy follows, classic and without sound.
        for (const html of copyMessages(copyables(reply))) {
          await send(id, html, { disable_notification: true }).catch(err => log(`code to copy ${agent.address}: ${err.message}`));
        }
      });
      return;
    }
    // Done for a moment mid-turn (a dialog closing, say): the turn goes on and its reply comes with the next done.
    if (!screen || herd.get(agent.address)?.state !== "done") return;
    const chunks = splitText(tailScreen(await hc.read(agent.address), 20)).map(c => `<pre>${escapeHtml(c)}</pre>`);
    await inTopic(agent, async (id) => { for (const c of chunks) await send(id, c || "(empty)"); });
  }

  // The screen and one button per choice. `pending`: Claude has not reported a
  // status yet (a question before it starts, such as trusting the folder).
  async function postQuestion(agent, screen, pending = false) {
    const options = parseChoices(screen);
    const qid = ++qids;
    const reply_markup = options && {
      inline_keyboard: options.map(o => [{
        text: `${o.n} · ${o.label}`.slice(0, 64),
        callback_data: buttons.register({ type: "opt", address: agent.address, qid, keys: o.keys, n: o.n, label: o.label }),
      }]),
    };
    const body = `<b>❓ Waiting for you</b>\n<pre>${escapeHtml(tailScreen(screen, 25).slice(-3500))}</pre>`;
    // The line above the question says the turn waits; the turn after the answer gets a new line below it.
    await status.finish(agent.address, "blocked");
    const msg = await inTopic(agent, (id) => send(id, body, reply_markup ? { reply_markup } : {}));
    questions.set(agent.address, { qid, message_id: msg.message_id, labels: dialogKey(options), head: dialogHead(screen), pending });
  }

  // The dialog needs a moment to draw. The wait is a timer, not part of the
  // event queue, so one blocked agent does not hold up the others.
  // Claude goes from one dialog to the next (parallel permission prompts, a survey's questions)
  // without leaving blocked, so no event tells: the screen is looked at until the status changes.
  function scheduleBlocked(agent) { watchDialog(agent, blockedDelayMs, null, null); }

  // `shown`: the head of the dialog posted last, null to post whatever is there.
  // `seen`: the head at the look before; a new dialog is posted once two looks agree on it.
  function watchDialog(agent, delay, shown, seen) {
    const address = agent.address;
    clearTimeout(watches.get(address));
    const current = () => watches.get(address) === timer && herd.get(address)?.state === "blocked" && !moved.has(address);
    const timer = setTimeout(async () => {
      try {
        if (!current()) return;
        const screen = await hc.read(address);
        if (!current()) return;
        const head = dialogHead(screen);
        if (shown === null || (head !== shown && head === seen && parseChoices(screen))) {
          shown = head;
          await postQuestion(agent, screen);
        }
        seen = head;
      } catch (err) {
        log(`blocked ${address}: ${err.message}`);
      } finally {
        if (current()) watchDialog(agent, dialogCheckMs, shown, seen);
        else if (watches.get(address) === timer) watches.delete(address);
      }
    }, delay);
    // unref: a watch must not keep the process alive on its own.
    if (shown !== null) timer.unref?.();
    watches.set(address, timer);
  }

  // Keys went to a dialog from Telegram: what the agent asks next, if anything, is posted.
  function answered(address) {
    const agent = herd.get(address);
    if (agent?.state === "blocked") scheduleBlocked(agent);
  }

  // /new: the topic comes at once, before Claude reports anything. Until it
  // does, the bridge looks at the screen now and then: a question there (trust
  // this folder?) is posted with its buttons. A terminal that ends first gets
  // the ended path. Returns the agent's topic id.
  async function starting(agent) {
    const topicId = state.agents[agent.address]?.topic_id ?? await topicOf(agent, topicName(agent.project, "starting"), "starting");
    const since = now();
    let shown = null;
    // unref: a watch must not keep the process alive on its own.
    const later = () => setTimeout(check, startCheckMs).unref?.();
    const check = async () => {
      if (herd.get(agent.address) || !state.agents[agent.address]) return;
      const t = herd.live(agent.address);
      if (!t?.running && now() - since >= startCheckMs) return ended(agent);
      if (now() - since > startGiveUpMs) return;
      try {
        const screen = await hc.read(agent.address);
        const key = dialogKey(parseChoices(screen));
        if (key && key !== shown) { shown = key; await postQuestion(agent, screen, true); }
      } catch (err) {
        log(`starting ${agent.address}: ${err.message}`);
      }
      later();
    };
    later();
    return topicId;
  }

  async function ended(agent) {
    // Its session went on elsewhere with the topic: nothing here to close.
    if (moved.delete(agent.address)) { await status.finish(agent.address, "idle"); return; }
    const r = renames.get(agent.address);
    if (r?.timer) clearTimeout(r.timer);
    renames.delete(agent.address);
    questions.delete(agent.address);
    posted.delete(agent.address);
    const mode = ending.get(agent.address);
    ending.delete(agent.address);
    const known = state.agents[agent.address];
    // No topic, or one about to go: its line goes with it, unedited.
    if (!known || mode === "delete") status.drop(agent.address);
    if (!known) return;
    delete state.agents[agent.address];
    save();
    const id = known.topic_id;
    if (mode === "delete") {
      await api.call("deleteForumTopic", { chat_id, message_thread_id: id })
        .then(() => registry.drop(id), err => log(`delete topic ${id}: ${err.message}`));
      return;
    }
    await status.finish(agent.address, "ended");
    // The 🏁 icon marks it; without one in Telegram's set, the name carries it.
    const icon = icons.ended;
    const title = icon ? known.title : `🏁 ${known.title}`.slice(0, 128);
    await api.call("editForumTopic", { chat_id, message_thread_id: id, ...(icon ? { icon_custom_emoji_id: icon } : { name: title }) })
      .catch(err => log(`rename ${id}: ${err.message}`));
    await send(id, "🏁 Agent ended", {
      reply_markup: { inline_keyboard: [[
        // A session with an id can go on: claude --resume in its last folder, and this topic opens again.
        ...(known.session_id ? [{ text: "Restart session", callback_data: buttons.register({ type: "resumetopic", topic_id: id }) }] : []),
        { text: "Delete topic", callback_data: buttons.register({ type: "deltopic", topic_id: id }) },
      ]] },
    }).catch(err => log(`post ${id}: ${err.message}`));
    await api.call("closeForumTopic", { chat_id, message_thread_id: id }).catch(err => log(`close topic ${id}: ${err.message}`));
    state.ended.push({
      topic_id: id, title, ended_at: new Date(now()).toISOString(), session_id: known.session_id ?? null, cwd: known.cwd ?? null,
      pin_message_id: known.pin_message_id ?? null, pin_text: known.pin_text ?? null, model: known.model ?? null,
    });
    save();
  }

  // One change from the herd. Errors are logged: one bad call must not stop the stream.
  async function handle(change) {
    const { kind, agent } = change;
    // A terminal its session left still reports until it closes; the topic is not its own any more.
    if (moved.has(agent.address) && kind !== "ended") return;
    try {
      if (kind === "added") {
        if (state.agents[agent.address]) scheduleRename(agent.address);
        else await topicOf(agent);
        // Blocked already when first seen (or while the bridge was down): ask now.
        if (agent.state === "blocked") scheduleBlocked(agent);
        // Working when first seen (the bridge restarted mid-turn): the turn gets its line.
        if (agent.state === "working") await status.begin(agent);
      } else if (kind === "where") {
        scheduleRename(agent.address);
      } else if (kind === "state") {
        scheduleRename(agent.address);
        if (agent.state === "working") await status.begin(agent);
        else status.leave(agent.address, agent.state);
        if (agent.state === "done") await postDone(agent);
        if (agent.state === "blocked") scheduleBlocked(agent);
      } else if (kind === "ended") {
        await ended(agent);
      }
    } catch (err) {
      log(`${kind} ${agent.address}: ${err.message}`);
    }
  }

  // After the first snapshot: agents that ended while the bridge was down.
  async function sweep() {
    for (const address of Object.keys(state.agents)) {
      // Still an agent, or Claude still starting there: keep.
      if (herd.get(address) || herd.live(address)?.running) continue;
      await ended({ address });
    }
  }

  // /close: the herd's ended event finishes the job (rename or delete).
  // A failed kill disarms the choice: the agent ending later at the desk must
  // not delete a topic because of a press that did not work.
  async function endAgent(address, mode) {
    ending.set(address, mode);
    try {
      await hc.kill(address);
    } catch (err) {
      ending.delete(address);
      throw err;
    }
    // Removing the finished terminal makes Herdr.app close its pane.
    await hc.rm(address).catch(err => log(`rm ${address}: ${err.message}`));
  }

  // /restart: the topic goes over to the new terminal at once, before the old one ends, so its
  // ended event closes nothing. A session with an id would be matched by resume() anyway;
  // a new session (no id yet) is matched only here.
  async function handOver(from, to, cwd) {
    const known = state.agents[from];
    if (!known) return null;
    if (!state.agents[to]) {
      delete state.agents[from];
      state.agents[to] = { ...known, cwd: cwd ?? known.cwd ?? null };
      save();
      log(`${to} took over topic ${known.topic_id} from ${from} (restart)`);
    } else if (state.agents[to].topic_id === known.topic_id) {
      delete state.agents[from];
      save();
    }
    moved.add(from);
    const id = state.agents[to]?.topic_id ?? known.topic_id;
    await send(id, `Restarted in <code>${escapeHtml(cwd ?? known.cwd ?? "")}</code>`).catch(err => log(`post ${id}: ${err.message}`));
    await refreshPin(to);
    return id;
  }

  const addressOf = (topicId) => Object.keys(state.agents).find(a => state.agents[a].topic_id === topicId) ?? null;

  return { handle, sweep, starting, answered, endAgent, addressOf, questions, send, ending, nameOf, handOver, fromTelegram };
}
