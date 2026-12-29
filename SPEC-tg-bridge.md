# Spec: tg-bridge — V1

Module `tg-bridge` of [CAPABILITY-MAP.md](CAPABILITY-MAP.md).

## Objective

Work with the Herdr agents on this Mac from Telegram as at the desk. The user
is one person: the owner of the Mac and of the bot.

A Telegram supergroup with Topics enabled holds:

- **The root topic** (General, or a topic the user picks). Here the user starts
  agents (`/new`) and sees all live agents (`/status` and a pinned dashboard).
- **One topic per live Claude Code agent.** Messages in it go to the agent.
  The agent's status changes and replies come back into it. The topic lives
  until the agent ends.

The bridge is a daemon next to herdr-core. It talks to Telegram through the
Bot API and to the agents through `hc`. It runs without the Herdr.app window,
so the user can close the app and keep working from the phone. It does not run
while the Mac sleeps; Telegram keeps the updates for 24 hours and the daemon
reads them after wake-up.

### User stories

1. In the root topic I send `/new`. The bot shows a button per Herdr space. I
   press one. A Claude Code agent starts in a new tab of that space, and its
   topic appears in the group. The bot's message in the root topic gets a link
   to that topic: one tap opens it.
2. An agent starts at the desk. Its topic appears in the group within 5 s.
3. In an agent's topic I write text. The agent gets it as a prompt.
4. The agent finishes its turn. Its topic gets the agent's last reply.
5. The agent asks a question or waits for approval. Its topic gets the screen
   with the question and one button per numbered option. I press a button, or
   reply `1`, `y` or `esc`, and the agent gets that key.
6. The topic icon shows the agent's status; the topic name is
   `[project] session title`, as on the Corral card.
7. In an agent's topic I send `/close`. I choose **End & close topic** or
   **End & delete topic**. The agent ends; its topic is closed or deleted.
8. An agent ends at the desk. Its topic gets 🏁, is closed, and its last
   message has a **Delete topic** button.
9. `/status` anywhere lists all live agents with status and a link to their topic.
10. The bot's command menu (the "≡" button) lists the commands with descriptions.
11. In the root topic I send `/clear` or press **Clear all** under the
    dashboard. After I confirm, the topics of all ended agents are deleted.
12. In an agent's topic I send a photo or a file, with or without a caption.
    The agent gets the file's path and the caption as a prompt.
13. The agent gets my message: the message gets 👀. While the agent works, one
    line in its topic shows the time, the step and the current tool call. When
    the turn ends, the line says how: done, waiting, stopped or ended.
14. In an agent's topic I record a voice message or a video note. The bridge
    transcribes it on this Mac, posts the text under it, and handles the text
    as if I had typed it.
15. An agent's reply holds a code block. The block has Telegram's copy button:
    one tap copies the code only.
16. Each agent topic has one pinned message with the agent's folder, its model
    with the effort (`Opus 5.5 (medium)`) and its Claude session id. One tap
    copies the id.
19. The agent's context fills past 50 %, 75 % or 90 %. Its topic gets one
    message per level with a **Compact** button; the 90 % one notifies with sound.
20. In an agent's topic I send `/claude`. The bot shows buttons: **Compact**
    types `/compact` in the agent; **Context & cost** answers in the topic.
17. In an agent's topic I send `/restart` and confirm. Claude starts again on
    the same session beside the old terminal; the old one ends; the topic stays.
    The topic of an ended agent has a **Restart session** button that does the same.
18. In the root topic I send `/resume <session id>`, or `/resume` and press one
    of the recent sessions. Claude goes on with that session in its folder, and
    the session keeps its topic.
21. The agent's reply names a file on this Mac by its absolute path (`/…` or
    `~/…`). The file follows the reply in the topic, without sound: a picture
    (`.png`, `.jpg`, `.jpeg`, `.webp`, up to 10 MB) as a photo, any other file
    up to 50 MB as a document. Two or more of one kind go as an album.

## Tech Stack

- Node.js 20 or newer (built-in `fetch`, `node:test`). No npm dependencies,
  no `package.json` dependencies, no build step. ES modules (`.mjs`).
- Telegram Bot API over HTTPS, long polling (`getUpdates`). No webhook, no
  open port. The bot is a group admin with **Manage topics**, **Delete
  messages** and **Pin messages** (`deleteForumTopic` needs delete rights).
  `getFile` downloads files up to 20 MB, the Bot API limit. Uploads go as
  `multipart/form-data`: 10 MB for photos, 50 MB for other files, 2–10 items
  per album (`sendMediaGroup`), documents grouped only with documents.
- herdr-core through the `hc` CLI (`ls`, `events`, `run`, `send`, `keys`,
  `read`, `kill`, `put`) and `hc connect` (JSON-RPC) for `doc.get`.

### Facts this design rests on

Verified on this Mac (hc 0.1.21):

- `hc events --json` prints a snapshot of all terminals, then one JSON line per
  change: `created`, `status`, `title`, `labels`, `finished`, `removed`, …
- A terminal's `status` is `{ app, state }`; `app` is `claude-code` for Claude
  Code; `state` is one of `idle`, `working`, `done`, `blocked`.
- Herdr.app labels its terminals `herdr.space=<space id>`,
  `herdr.tab=<tab id>` and `where=<space> / <tab>`.
- `doc.get { name: "herdr-app" }` returns `{ spaces: [{ id, name, folder, tabs }] }`.
- A terminal's `foreground.pid` is the Claude Code process. The Corral
  statusline hook saves `~/.cache/corral/sessions/<pid>.json`, which carries
  the session's `transcript_path`.

- `hc run --bg --no-parent --cwd <folder> --label herdr.space=<id> --label herdr.tab=tb<32 hex> claude`
  makes Herdr.app add a new tab with that terminal to the space, and set
  `where` and `keep=true` on it (checked with the app running, 2026-11-16).
- `hc kill <t>` ends the terminal (`finished`); `hc rm <t>` then removes it,
  and Herdr.app removes its pane (and the tab, when it held nothing else).
  `/close` uses both.
- A terminal labelled with an existing `herdr.tab` goes into that tab, to the
  right of its panes (checked 2026-11-16). `/new` uses this.
- A terminal labelled with a `herdr.space` id Herdr.app has not seen gets a
  new space with that id, named after the terminal's folder (checked
  2026-12-04). `/new` uses this for a project whose space is closed.
- Claude Code started in a folder it does not trust yet shows "Do you trust
  this folder?" and reports no status until it is answered.
- `hc events --json` lines after the snapshot are JSON-RPC notifications:
  `{"method":"event","params":{"type","terminal","data","seq"}}`. Types used:
  `created`, `status` (`data.status` may be `null`), `foreground`
  (`data.name`), `labels`, `finished`, `removed`; `missed` comes with a fresh
  snapshot.
- When Claude Code exits and the shell stays, `status` turns `null` and the
  foreground becomes the shell. The bridge treats a tracked agent as ended
  when it is finished/removed, or when its status is no longer `claude-code`
  and its foreground is no longer `claude`.
- `hc send` from inside a terminal wraps the text in `<hc from="tN">…</hc>`.
  The bridge runs `hc` without `HC_TERMINAL_ID` in its environment, so the
  agent gets the text as typed.
- The session transcript is JSONL; the last reply is the text blocks of the
  last `type: "assistant"` line that is not a sidechain.

## Commands

```
Test:    node --test telegram/test/
Run:     node telegram/bridge.mjs            # foreground, logs to stderr
Check:   node telegram/bridge.mjs --check    # validates config, token, chat, hc; sends nothing
Install: ./install.sh                        # also copies telegram/ (see Project Structure)
```

## Project Structure

```
telegram/
  bridge.mjs        entry point: load config, start the two loops, write state
  telegram.mjs      Bot API calls: getUpdates, sendMessage, forum topics, commands
  herdr.mjs         hc calls: events stream, run, send, keys, read, kill, doc.get
  agents.mjs        agent ↔ topic sync, status icons, notification texts
  rich.mjs          the plain text of a rich message or of a quote from it
  outbox.mjs        files a reply names: find, filter, send as photos or documents
  status.mjs        the status line of a turn: post, edit, sum up
  transcript.mjs    the last reply and the current turn from the session transcript
  commands.mjs      /new /status /stop /close /clear /help and plain text routing
  voice.mjs         voice messages and video notes to text: ffmpeg, then whisper-cli
  config.mjs        read and validate telegram.json, read/write telegram-state.json
  test/*.test.mjs   node:test unit tests with fakes for Telegram and hc
```

Installed by `install.sh` into `$HERDR_APP_HOME/corral/telegram/`
(default `~/.config/herdr-app/corral/telegram/`). Settings and state sit next to
it in `$HERDR_APP_HOME/corral/`. No absolute path is written in the code: paths
come from `HERDR_APP_HOME`, `HOME` and `HC_BIN` (default `hc` on `PATH`).

### Files (the contract with tg-settings)

`telegram.json` — settings. tg-settings writes it; the bridge reads it at start.
tg-settings restarts the bridge after it saves new settings.

```json
{
  "token": "123456:ABC…",
  "chat_id": -1001234567890,
  "root_topic_id": null,
  "owner_ids": [123456789]
}
```

- `root_topic_id`: `null` means General.
- `owner_ids`: Telegram user ids allowed to control the bot. Updates from
  any other user or chat are dropped and logged. Messages from a bot (the
  bot's own service messages: a topic made, renamed, closed) are dropped
  without a log line.

`telegram-state.json` — state. Only the bridge writes it (atomic write: temp
file, then rename).

```json
{
  "daemon": { "pid": 4242, "started_at": "…", "heartbeat_at": "…",
              "status": "running", "error": null, "bot": "my_corral_bot" },
  "offset": 912345678,
  "chats": [{ "id": -1001234567890, "title": "Corral", "forum": true }],
  "topics": { "-1001234567890": [{ "id": 17, "name": "Corral" }] },
  "agents": { "t1y": { "topic_id": 42, "title": "⚡ gmail / Claude Code", "state": "working", "session_id": "6b84…" } },
  "ended": [{ "topic_id": 37, "title": "🏁 xnms / 1", "ended_at": "…", "session_id": "51d0…" }],
  "dashboard_message_id": 1001
}
```

- `daemon.status`: `running`, `stopped` or `error` (with `error` text).
  `heartbeat_at` is updated every 30 s.
- `chats` and `topics` hold every group and topic the bot has seen in updates
  (`my_chat_member`, messages, `forum_topic_created`). The Bot API cannot list
  them, so the wizard in tg-settings reads them from here.
- `agents` maps a terminal address to its topic and the Claude session in it,
  so a restart reuses topics and does not duplicate them.
- `ended` lists the closed topics of ended agents that still exist, with their
  session, for **Delete topic**, **Clear all** and a resumed session. A deleted
  topic leaves the list.

`telegram-topics.json` — the registry: every topic the bridge made, by group
(`{ "-1001234567890": [37, 42] }`). A topic leaves it when deleted. Clear all
in the settings removes the state but not this file, so `/clear` still finds
topics whose agent the state no longer knows. At start the bridge adds the
topics of `agents` and `ended`.

## Behaviour

### Agent topics

- An agent is a live terminal whose `status.app` is `claude-code` and that has
  no `parent` (helpers started by an agent are not agents).
- Topic name: `[project] title`. The project is the agent's Herdr space; for
  the "No project" space it is the agent's folder name (`~` for home). The
  title is the terminal title Claude Code sets (without its spinner), else the
  statusline's `session_name`, else `new session`. A new title renames the topic.
- The status is the topic icon (`icon_custom_emoji_id`), not an emoji in the
  name: clients show a leading emoji in some places only. At start the bridge
  reads Telegram's icon set (`getForumTopicIconStickers`) and gives each status
  the first emoji of its list the set has: starting 🎬 👀, working ⚡ 🔥,
  blocked ❓ ⁉ ❗, done ✅ 🏆, idle ☕ 💬, ended 🏁 🏆. The first of each is in
  the set groups get without Premium. A status with none of them gets no icon;
  an ended topic without one gets 🏁 in its name.
- On a new agent: find its Claude session (`--resume <id>` in the
  foreground's argv from `hc get`, else `session_id` in the statusline file,
  asked up to 4 times 0.5 s apart). A session in `ended` gets its topic back:
  `reopenForumTopic`, post `Resumed in <cwd>`, the icon follows the status. A
  session another address holds (Restart opens the new pane before it closes
  the old one) takes that topic over; the old address's events and its end are
  then ignored. Else `createForumTopic` with the name and icon, store the
  mapping, post `Started in <cwd>`, `Model: <model> (<effort>)` (once the
  statusline reports it) and `Session: <id>` (or `not known yet`), and
  pin that message without sound (`pin_message_id` in the mapping). A new
  session id, folder or model edits the pinned message; a resumed session edits it too.
  A mapping with no pinned message (older state, or the message was deleted)
  gets a new one. A topic that is gone gets a new one.
- A status change reads the session id again: `/clear` or `/resume` inside
  Claude changes it.
- On a status change the statusline's `context_window.used_percentage` is read.
  Claude Code 2.1.336 and later gives it of the auto-compact window, not of
  `context_window_size`. The note and `/status` then say `754k of ~800k before
  auto-compact, 1000k in total`; the ~ window is worked out from the per cent.
  Past 50, 75 or 90 %, the topic gets `🧠 Context is N% full (used tokens). Send
  /compact…`, once per level (`ctx_level` in the mapping); only the 90 % one has
  sound. When the use drops below a level (`/compact`, `/clear`), the levels above
  it can be told again.
- On a status or title change: `editForumTopic` with the new name and icon.
  Edits for one topic are throttled to one per 10 s; the last state wins.
- On `done`: post the last assistant message from the session transcript.
  Without a transcript, post the last 20 screen lines as a code block.
  Text longer than 3500 characters is split into several messages. A code block
  in a rich reply has Telegram's own copy button (checked 2026-12-14); in the
  classic format it goes as `<pre>`, which Telegram copies with one tap too.
- Inline code in a rich reply does not copy with a tap. After the reply, one
  silent classic message carries the code to copy: each code block, each line
  that is only inline code, and each command inside a sentence (`! …`,
  `./script`, or a program name with arguments). The same text goes once.
- After the reply text: each absolute path in the reply (`/…` or `~/…`, after
  a space, bracket, quote or backtick; end punctuation and `:12` line numbers
  dropped) that is a regular, non-empty file on this Mac goes to the topic,
  without sound, captioned with its name. Up to 10 files per reply. Pictures
  (`.png`, `.jpg`, `.jpeg`, `.webp`) up to 10 MB go with `sendPhoto`; the rest
  up to 50 MB with `sendDocument`; two or more of one kind with `sendMediaGroup`.
  A photo Telegram refuses (400) goes again as a document; a refused album goes
  file by file. Files over 50 MB are named in `📎 Not sent, over 50 MB: …`.
  Never sent (checked on the path and on its real path, so a link does not
  get around it): `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config`, `~/.kube`,
  `~/.docker`, `~/Library/Keychains`, the bridge's own folder (settings,
  state, inbox), and files named `.env*`, `.netrc`, `.npmrc`, `.pypirc`,
  `id_*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`. A file goes once per agent
  until its size or modified time changes (kept in memory: a restart may send
  it again). A failed upload is logged; the reply stays.
- On `blocked` (also when an agent is first seen blocked): wait 1.5 s, then
  post the last 25 screen lines as a code block with `Waiting for you`. This
  message notifies with sound. When the screen ends in a numbered dialog with
  2–9 options (lines such as `❯ 1. Yes`, `  2. No`), the message gets one inline
  button per option: `1 · Yes`. An arrow menu without numbers (a screen with
  `Enter to confirm`, the chosen line marked `❯`) gets buttons too; they move
  with `up`/`down` and press `enter`.
- Claude goes from one dialog to the next without leaving `blocked` (parallel
  permission prompts, the questions of one survey). While an agent is `blocked`,
  its screen is read every 5 s, and 1.5 s after an answer from Telegram. A new
  dialog is posted with its own buttons. Dialogs are told apart by what they ask,
  not only by their options; a button never answers another dialog than its own.
- `working` and `idle` post no message of their own: the status line below
  shows the turn.
- On `finished` or `removed`: set the ended icon, post `Agent ended` with a
  **Restart session** button (only with a session id) and a **Delete topic** button, call `closeForumTopic`, move the mapping to `ended`.
- On start the bridge reconciles: it reuses mapped topics of live agents,
  closes topics of agents that ended while it was down, creates missing ones.

### Status line

- On `working` (also when an agent is first seen working): post one line
  without sound: `⚡ Working · 0:42 · step 6` and `🔧 <tool call>`, or
  `🤔 Thinking` before the first tool call.
- The step count is the number of `tool_use` blocks of the main thread since
  the last prompt (a user line that is not a tool result). The tool call is
  the last of them: `Bash: <description or command>`, `Read <path>` (relative
  to the agent's folder), `Grep "<pattern>"`, `Agent: <description>`,
  `WebFetch <host>`, the tool name of an MCP call, else the tool's name.
- The transcript is read from its last 512 KB at the turn's start, then only
  the bytes it gains. The clock counts from the status change.
- Every 5 s the bridge reads the turn. It edits the line for a new step, or
  every 30 s for the clock only. These edits do not retry; a `429` pauses
  them for `retry_after`.
- The state leaves `working`: the line ends after 5 s, unless `working` comes
  back first (then the same line goes on). A reply on `done` and a question
  on `blocked` end it at once, before they are posted.
- The end edits the line to `✅ Done`, `❓ Waiting`, `⏹ Stopped` (idle) or
  `🏁 Ended`, with the time and the step count. After a question the next
  `working` posts a new line, below the question.
- **End & delete topic** drops the line without an edit.

### Inline buttons

- Every button's `callback_data` carries an action and a short id the bridge
  keeps in memory (Telegram limits it to 64 bytes). The bridge always answers
  with `answerCallbackQuery`.
- A dialog option button acts only while it belongs to the agent's latest
  question and the agent is still `blocked` (for a question before Claude
  starts: still live). It sends the option's keys (`hc keys <t> <n>`, or the
  arrows and `enter`) and edits the post to `✅ <n> · <option>`. A stale button
  answers `This question is no longer open` and does nothing.
- After a restart the in-memory ids are gone: old buttons answer
  `This button has expired`.

### Messages in an agent topic

| Input | Action |
|---|---|
| plain text, agent `blocked`, text is `y`, `n`, `1`…`9`, `enter`, `esc` | `hc keys <t> <key>` |
| a reply to another message | the prompt starts with `[In reply to your earlier message: "…"]`, cut at 300 characters. With a quoted part: `[In reply to this part of your earlier message: "…"]`, the part whole. A quote from a rich message has an empty `quote.text`; its text is in `quote.rich_texts` (Bot API 10.4), and a rich message's own text is in `rich_message.blocks` |
| plain text, otherwise | `hc send <t> <text>`; when `blocked`, refused with a hint to answer the dialog first |
| `/stop` | `hc keys <t> esc`; reply `⏹ sent esc` |
| `/claude` | buttons, without sound: **Compact** → `hc send <t> /compact`, answered `Sent /compact` (while `blocked`: refused, the dialog first); **Context & cost** → the `/status` card of this agent in the topic. The buttons stay for the next press. Commands that open a panel in the terminal (`/context`, `/cost`, `/model`) are not offered: they give Telegram no answer and leave the agent in the panel. The **Compact** button of a context note does the same as here. |
| `/restart` | question with **Restart** / **Cancel**; a second `/restart` replaces it. Restart → `hc run` of `claude --resume <id>` (no id known: `claude`) in the agent's folder, in the space and tab that hold the old terminal (from `doc.get herdr-app`), to the right of its panes; the topic moves to the new terminal and gets `Restarted in <cwd>`; then `hc kill` and `hc rm` of the old one. |
| `/close` | question with **End & close topic** / **End & delete topic** / **Cancel** buttons. Close → `hc kill <t>`, then the ended path above. Delete → `hc kill <t>`, then `deleteForumTopic`, no `ended` entry. |
| photo or document, optional caption | download with `getFile` into `$HERDR_APP_HOME/corral/inbox/<address>/<time>-<name>`, then `hc put <t> <file>`; `hc send <t> "<caption> <path>"` with the path `hc put` printed. Photos take the largest size. Over 20 MB: refused with the limit. While `blocked`: refused like text. |
| voice message or video note | download with `getFile`, convert with `ffmpeg` to 16 kHz mono WAV, transcribe with `whisper-cli` (model `WHISPER_MODEL`, default `~/.cache/whisper/ggml-large-v3-turbo-q5_0.bin`; language `WHISPER_LANGUAGE`, default `auto`). The text is posted as a reply `🎙 <text>` without sound, then handled as plain text (see above). No speech: `⚠️ No speech was recognised`. A missing tool or model: `⚠️ Not delivered: <reason>`. `whisper-cli` runs once per message and exits, so the model is not kept in memory. Telegram's own transcription (the →A button) is not in the Bot API. |
| `/status` | this agent only, as its Corral card: name, status and time in it, model, context, cost, folder |
| `/help` | the commands of an agent topic |
| `/new`, `/resume`, `/clear` | hint: use the root topic |
| any other `/command` | Claude's own (`/compact`, `/model`…): sent to the agent as text |
| text, keys or a file older than 120 s (sent while the bridge was down) | not typed; reply `Sent while the bridge was offline` |
| `hc` fails | reply `⚠️ Not delivered: <reason>` |
| text, keys or a file delivered | 👀 reaction on the message (`setMessageReaction`); a chat that does not allow it only logs |

A command addressed to another bot (`/stop@other_bot`) is ignored. A dialog
button acts only if the screen still shows the same dialog it was made for.

In the closed topic of an ended agent, the **Delete topic** button deletes it
(`deleteForumTopic`) and removes it from `ended`. **Restart session** runs
`claude --resume <id>` in the agent's last folder, in the open space of that
folder (else a new space); the session then gets its topic back as above. Telegram lets admins (the
owner is one) write in a closed topic and a bot cannot stop it, so the bridge
deletes any message there and posts `Agent has ended`, which it deletes after
5 s.

Text and file paths go to `hc` as argv elements, never through a shell. File
names from Telegram are reduced to `[A-Za-z0-9._-]`, so a name cannot leave
the inbox folder.

### Root topic

| Input | Action |
|---|---|
| `/new` | one inline button per space from `doc.get herdr-app` (Herdr leaves some names empty: the folder's name then), then one per saved Corral project with no open space (`corral/projects.json`, written by the mod), labelled `<name> · not open`. A press on such a project starts `claude` with a new space id, so Herdr.app opens a space for it; if a space opened in that folder since the list, it goes there. A press on a space starts `claude` in that space, to the right of the panes of its tab that holds Claude agents (else its first tab; with no tab, a new one), and answers `Started Claude in <space>`. Its topic is made at once, named `[project] starting`. Until Claude reports a status the bridge reads the screen every 5 s (for 5 min) and posts a question it finds (such as "trust this folder?") with its buttons. A terminal that ends before that gets the ended path. |
| `/resume <id>` | the session file `~/.claude/projects/*/<id>.jsonl` gives the folder (`cwd` of its lines). `claude --resume <id>` starts there: in the open space whose folder holds it (the nearest one), to the right of its agents, else in a new space. The answer is edited as for `/new`, with a link to the topic. The session keeps its topic. Not a UUID, or no such file: a hint. A live agent on that session: a link to its topic, nothing starts. A session running outside the bridge's agents: `This session runs already in a terminal on this Mac`. |
| `/resume` | the 10 newest sessions that no Claude Code runs now (`~/.claude/sessions/<pid>.json` of a live pid, and the live agents) (by file time; sub-agent files are not sessions) as buttons `project · title · age`. The title is the session's custom title, else its AI title, else its first prompt. A press does what `/resume <id>` does. |
| `/status` | each live agent: emoji, topic name, time in the current state, link to its topic. |
| `/clear` | `Delete N topics of ended agents and M topics with no agent?` (each part only when not 0) with **Delete all** / **Cancel**. "With no agent": topics in the registry that neither `agents` nor `ended` holds. Delete all → `deleteForumTopic` for each of them still clearable, then `Deleted N topics`. With none: `Nothing to clear`. Topics made before the registry are not found: delete them by hand. |
| `/help` | the command list for this topic |
| other text | ignored |

The pinned dashboard is the `/status` text plus `updated HH:MM`, and a
**Clear all (N)** button while `ended` is not empty. The button asks the same
question as `/clear`. The bridge edits the dashboard on every status change, at
most once per 10 s.

### Command menu

At start: `setMyCommands` with scope `{ type: "chat", chat_id }`:

| Command | Description |
|---|---|
| `new` | Start an agent in a workspace |
| `status` | All agents, or this agent in its topic |
| `stop` | Stop the current turn (Esc) |
| `close` | End the agent, close or delete its topic |
| `clear` | Delete the topics of ended agents |
| `help` | What the bot can do here |

Telegram has no per-topic menu, so a command used in the wrong topic answers
with where it works.

### Resilience

- Telegram errors: retry with backoff (1 s → 60 s). `429` waits `retry_after`.
  `401` (bad token) stops the daemon with `status: "error"`.
- `hc events` ends or `hc` is missing: retry every 5 s, `status: "error"`
  with the reason until it is back.
- One instance only: a lock file `telegram.lock` with the pid. A second start
  exits with a message.
- Logs go to stderr, one line per event, without the token.

## Code Style

ES modules, small functions, a comment above each block that says why, as in
`mods/corral/main.js` and `install.sh`. No classes unless state needs one.

```js
// One Bot API call. The token never reaches a log line: errors carry the method only.
export async function call(token, method, params = {}) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params),
  });
  const body = await res.json();
  if (!body.ok) throw new TelegramError(method, body.error_code, body.description, body.parameters);
  return body.result;
}
```

## Testing Strategy

- `node:test`, files in `telegram/test/`. No real network or `hc` in unit tests:
  `telegram.mjs` and `herdr.mjs` take an injected transport, tests pass fakes.
- Unit tests cover: event → action mapping (status → rename/post), the status
  line (steps from the transcript, edits, settle, 429, end texts), text routing
  (keys vs send vs refuse), dialog parsing into buttons, stale and expired
  buttons, close vs delete, `/clear`, file name cleaning and the inbox path,
  paths in a reply, the deny list and the files sent to Telegram,
  owner and chat filtering, message splitting, reconcile after restart, state
  file read/write.
- Manual end-to-end check on this Mac with a real bot and group, following
  the user stories above, before the module is called done.

## Boundaries

- **Always:** pass user text to `hc` as argv; drop updates from unknown chats
  and users; keep the token out of logs and state; run tests before a commit.
- **Ask first:** adding any npm dependency; changing `mods/corral/main.js`
  (that is tg-settings); changing the file contract above.
- **Never:** run user text through a shell; act on updates from users outside
  `owner_ids`; delete a topic without the owner's press on a confirm button;
  delete the root topic or the topic of a live agent other than through
  **End & delete topic**; write a file outside the inbox; commit a token.

## Success Criteria

1. `node --test telegram/test/` passes.
2. `node telegram/bridge.mjs --check` reports token, chat and `hc` as OK.
3. With the daemon running, each user story 1–13 works on this Mac with a real
   bot and group.
4. An agent started at the desk gets its topic within 5 s.
5. Restarting the daemon creates no duplicate topics.
6. A message from a user not in `owner_ids` changes nothing and is logged.
7. Closing the Herdr.app window does not stop the bridge.

## Out of Scope (Deferred)

- Settings UI, wizard, launchd start/stop: module tg-settings.
- Agent kinds other than Claude Code in `/new` and in sync: keep V1 small.
- Multi-select dialogs (toggle and submit): single-choice buttons and text
  replies cover the pilot.
- Audio files and videos to the agent (other than voice messages and video
  notes): not needed for the first pilot.
- Paths with spaces in a reply, relative paths, and files on remote machines
  are not sent to Telegram.
- Automatic cleanup of the inbox folder: files stay until removed by hand.
- `/git`, `/diff`, quota lines, quiet hours, sharing an agent: nice to have later.
- Token in Keychain or other protection: the user's MVP decision.
- Remote machines, Raspberry Pi, Linux/systemd: V2, the paths are kept portable for it.

## Open Questions

1. Does `hc run` with a new `herdr.tab` label make Herdr.app adopt the terminal
   as a tab? Checked in plan task 1; the fallback is above.
