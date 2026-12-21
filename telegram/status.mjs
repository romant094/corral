// The status line: one message per turn in the agent's topic that says what the agent does now.
// It is edited while the turn goes on and says at the end how the turn ended, so a prompt sent
// from the phone is never followed by silence.
//
// Telegram counts edits against a group's limit (about 20 messages a minute). So a line is
// looked at once per tickMs and edited only for a new step, or every timeMs for the clock.
// Ticks never retry: a 429 pauses them, and replies and questions do not queue behind them.
import { escapeHtml } from "./telegram.mjs";

export const OUTCOMES = { done: "✅ Done", blocked: "❓ Waiting", idle: "⏹ Stopped", ended: "🏁 Ended" };

export function clock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const pad = (n) => String(n).padStart(2, "0");
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

const stepsText = (n) => `${n} step${n === 1 ? "" : "s"}`;

// The line's text (HTML). While it works: the clock, the step and the current tool call; at the end: the summary.
export function lineText({ outcome = null, ms, steps = 0, label = null }) {
  if (outcome) return [OUTCOMES[outcome] ?? OUTCOMES.idle, clock(ms), steps ? stepsText(steps) : null].filter(Boolean).join(" · ");
  const head = ["<b>⚡ Working</b>", clock(ms), steps ? `step ${steps}` : null].filter(Boolean).join(" · ");
  return `${head}\n${label ? `🔧 ${escapeHtml(label)}` : "🤔 Thinking"}`;
}

const DAY = 24 * 3600 * 1000;

// post(agent, text) → the sent message: the caller puts it in the agent's topic.
// read(agent, track) → { steps, label, ends, over } of the turn; `track` is the reader's own place to keep.
// onEnd(agent): a turn ended while Claude's status stays working (background agents still
// run): its line is closed here, and the caller posts the reply. The next prompt gets a new line.
export function makeStatus({
  api, chat_id, post, read, onEnd = async () => {}, log = () => {}, now = () => Date.now(),
  tickMs = 5000, timeMs = 30000, settleMs = 5000,
}) {
  const lines = new Map(); // address → the open line
  let pausedUntil = 0;

  const keyOf = (l) => `${l.turn.steps}|${l.turn.label}`;
  const textOf = (l, outcome) => lineText({ outcome, ms: now() - l.started, steps: l.turn.steps, label: l.turn.label });

  async function refresh(l) {
    try { l.turn = (await read(l.agent, l.track)) ?? l.turn; } catch (err) { log(`status ${l.address}: ${err.message}`); }
  }

  async function edit(l, text, final) {
    if (!l.message_id || text === l.text) return;
    const params = { chat_id, message_id: l.message_id, text, parse_mode: "HTML" };
    try {
      await (final ? api.call("editMessageText", params, { tries: 2 }) : api.raw("editMessageText", params));
    } catch (err) {
      if (err.code === 429) { pausedUntil = now() + (err.retryAfter ?? 5) * 1000; return; }
      if (!/not.modified/i.test(err.message)) { log(`status ${l.address}: ${err.message}`); return; }
    }
    l.text = text;
    l.shown = keyOf(l);
    l.at = now();
  }

  // A turn ended in the transcript while the status stays working: the line says Done, and the reply goes.
  async function endTurn(l) {
    if (l.message_id) await edit(l, textOf(l, "done"), true);
    Object.assign(l, { message_id: null, text: null, between: true });
    await onEnd(l.agent);
  }

  // The next prompt after such an end: a new line, with its own clock.
  async function nextTurn(l) {
    const t = now();
    const text = lineText({ ms: 0, steps: l.turn.steps, label: l.turn.label });
    const msg = await post(l.agent, text);
    Object.assign(l, { started: t, message_id: msg?.message_id ?? null, text, shown: keyOf(l), at: now(), between: false });
  }

  // One look at the turn. A tick that finds the line closed (the turn ended meanwhile) leaves it to finish.
  function tick(address) {
    const l = lines.get(address);
    if (!l || l.work || (!l.message_id && !l.between)) return l?.work;
    l.work = (async () => {
      await refresh(l);
      if (l.closed) return;
      if ((l.turn.ends ?? 0) !== l.ends) {
        l.ends = l.turn.ends ?? 0;
        await endTurn(l);
      }
      if (l.closed) return;
      if (l.between) {
        if (!l.turn.over) await nextTurn(l);
        return;
      }
      if (now() < pausedUntil) return;
      if (keyOf(l) !== l.shown || now() - l.at >= timeMs) await edit(l, textOf(l), false);
    })().catch(err => log(`status ${address}: ${err.message}`)).finally(() => { l.work = null; });
    return l.work;
  }

  // The turn starts: a new line. A line that is still settling (the state left working for a
  // moment, a dialog closing, say) goes on instead: one turn, one line.
  function begin(agent) {
    const open = lines.get(agent.address);
    if (open) {
      clearTimeout(open.settle);
      open.settle = null;
      open.agent = agent;
      return open.ready;
    }
    const t = now();
    // The status's own time: after a restart of the bridge the clock still counts from the turn's start.
    const since = Number(agent.since);
    const l = {
      address: agent.address, agent, track: {}, turn: { steps: 0, label: null },
      started: since > 0 && since <= t && t - since < DAY ? since : t,
      message_id: null, text: null, shown: null, at: t, timer: null, settle: null, work: null, closed: false,
      ends: 0, between: false,
    };
    lines.set(agent.address, l);
    l.ready = (async () => {
      await refresh(l);
      // Turns that ended before this line are not its own.
      l.ends = l.turn.ends ?? 0;
      const text = textOf(l);
      const msg = await post(agent, text);
      Object.assign(l, { message_id: msg?.message_id ?? null, text, shown: keyOf(l), at: now() });
      if (l.closed) return;
      l.timer = setInterval(() => tick(l.address), tickMs);
      l.timer.unref?.();
    })().catch(err => {
      log(`status ${agent.address}: ${err.message}`);
      if (lines.get(agent.address) === l) lines.delete(agent.address);
    });
    return l.ready;
  }

  // The state left working: the line ends after settleMs, unless working comes back first.
  function leave(address, outcome) {
    const l = lines.get(address);
    if (!l) return;
    l.outcome = outcome;
    if (l.settle) return;
    l.settle = setTimeout(() => finish(address, l.outcome).catch(err => log(`status ${address}: ${err.message}`)), settleMs);
    l.settle.unref?.();
  }

  function close(address) {
    const l = lines.get(address);
    if (!l) return null;
    lines.delete(address);
    l.closed = true;
    clearInterval(l.timer);
    clearTimeout(l.settle);
    return l;
  }

  // The turn ended: the line says how. It waits for its message and for a tick in flight,
  // so no late "Working" edit lands after the summary.
  async function finish(address, outcome) {
    const l = close(address);
    if (!l) return;
    await l.ready;
    await l.work;
    await refresh(l);
    await edit(l, textOf(l, outcome), true);
  }

  // The line's topic is gone, or its session went on elsewhere: forget it, no edit.
  const drop = (address) => { close(address); };

  return { begin, leave, finish, drop, tick };
}
