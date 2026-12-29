import { View, div, svg, image, PathBuilder } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, Editor, EditorState, h_resizable, resizable_panel, v_virtual_list, VirtualListScrollHandle, ScrollHandle, TextView } from "gpui-base";
import {
  agents, spaces, panes, props, run, setAgentOrder, theme, shared, setShared, pickFolder,
  home, appHome, hc, exec, readTextFile, writeTextFile, checking, openOverlay, closeOverlay, notify, window as appWindow, layout, nextCommand,
} from "herdr";
import * as fs from "fs/promises";

// The mod's folder name: icon paths and popups point back at it. install.sh --name rewrites it.
const MOD = "corral";
// This build's release; scripts/release.sh sets it. The Updates section compares it with GitHub's latest release.
const VERSION = "0.1.25";
const FILTER_KEY = "corral.filter";
const PROJECTS_KEY = "corral.projects";
// Session data from the statusline hook (statusline/corral-statusline.py), published by the board copy.
const LIVE_KEY = "corral.live";
// Board | Files | Log | Changes: what the top area shows.
const VIEW_KEY = "corral.view";
const VIEWS = ["board", "files", "log", "changes"];
// The agent Files and Changes follow: { address, focus } holds while `focus` is still the focused agent.
const TARGET_KEY = "corral.target";
// git status of the target agent's folder, published by the board copy.
const GIT_KEY = "corral.git";
// Files: show dotfiles. Changes/Files: a worktree picked for an agent, { address, path }.
const HIDDEN_KEY = "corral.hidden";
const WORKTREE_KEY = "corral.worktree";
// Side panel widths in Files and Changes, per agent: { [address]: { files, changes } }.
const WIDTHS_KEY = "corral.widths";
const SIDE_WIDTH = { files: 280, changes: 320 };
// Saves a panel width only when it changed, and drops the widths of agents that are gone:
// every write is persisted and redraws every copy.
const saveWidth = (key, kind, value) => {
  const all = shared(WIDTHS_KEY) ?? {};
  if (JSON.stringify(all[key]?.[kind]) === JSON.stringify(value)) return;
  const live = new Set(agents().map(a => a.address));
  const kept = Object.fromEntries(Object.entries(all).filter(([k]) => live.has(k) || k === key));
  setShared(WIDTHS_KEY, { ...kept, [key]: { ...all[key], [kind]: value } });
};
// The settings dialog: the section it shows, and what each section keeps (`updates`: the release check).
const SETTINGS_KEY = "corral.settings";
const settingsState = () => ({ section: "telegram", ...(shared(SETTINGS_KEY) ?? {}) });
const setSettings = (change) => setShared(SETTINGS_KEY, { ...settingsState(), ...change });
// Files: names the tree never shows, as WebStorm's "Ignored files and folders". No list saved means these.
const IGNORE_DEFAULTS = [".DS_Store", "Thumbs.db", "*.pyc", "*.pyo", "__pycache__", "*~", ".hg", ".svn", "CVS"];
const ignorePatterns = () => {
  const saved = settingsState().files?.ignore;
  return Array.isArray(saved) ? saved.filter(p => typeof p === "string") : IGNORE_DEFAULTS;
};
const setIgnorePatterns = (ignore) => setSettings({ files: { ...settingsState().files, ignore } });
// A WebStorm-style name pattern: `*` any characters, `?` one; matched against the whole name.
const namePattern = (p) => new RegExp("^" + p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$");
// One entry per section: a new section is one more entry and its render method on Board.
// `badge`: something there wants the person; the gear shows a dot then.
const SECTIONS = [
  { id: "telegram", title: "Telegram", badge: () => false, render: "telegramSection" },
  { id: "files", title: "Files", badge: () => false, render: "filesSection" },
  { id: "restore", title: "Restore", badge: () => false, render: "restoreSection" },
  { id: "updates", title: "Updates", badge: () => updateReady(), render: "updatesSection" },
];
// Telegram: the bridge (telegram/, installed by install.sh) does all talking to Telegram and launchd;
// the settings section writes telegram.json and calls the bridge's JSON modes.
const tgFiles = () => {
  const dir = `${appHome()}/corral`;
  return { dir, settings: `${dir}/telegram.json`, state: `${dir}/telegram-state.json`, log: `${dir}/telegram.log`,
    bridge: `${dir}/telegram/bridge.mjs` };
};
// Node 20 or newer, by absolute path: launchd gets no PATH to look it up. nvm puts it only in an
// interactive shell, so the plain PATH, the login shell and the usual folders are all asked. Once per run.
let nodeLookup = null;
const findNodeBin = () => nodeLookup ??= (async () => {
  const usable = async (bin) => {
    try {
      const r = await exec(bin, ["-v"], { timeout: 10000 });
      const major = Number(/^v(\d+)\./.exec(r.stdout.trim())?.[1]);
      return r.code === 0 && major >= 20 ? { path: bin, version: r.stdout.trim() } : null;
    } catch { return null; }
  };
  const whence = async (cmd, args) => {
    try { return (await exec(cmd, args, { timeout: 15000 })).stdout.trim().split("\n").pop() || null; } catch { return null; }
  };
  const nvm = `${home()}/.nvm/versions/node`;
  let nvmBins = [];
  try {
    nvmBins = (await fs.readdir(nvm)).filter(v => /^v\d+/.test(v))
      .sort((a, b) => b.slice(1).localeCompare(a.slice(1), undefined, { numeric: true })).map(v => `${nvm}/${v}/bin/node`);
  } catch {}
  // The interactive shell last: it is slow, and a shell setup that waits for input only ends at the timeout.
  for (const bin of [await whence("/bin/sh", ["-c", "command -v node"]), ...nvmBins, "/opt/homebrew/bin/node", "/usr/local/bin/node"]) {
    const found = bin?.startsWith("/") && await usable(bin);
    if (found) return found;
  }
  const bin = await whence("/bin/zsh", ["-lic", "command -v node"]);
  return bin?.startsWith("/") ? usable(bin) : null;
})();
// Runs one of the bridge's JSON modes; its last stdout line is the answer.
const bridgeJson = async (args, timeout = 60000) => {
  const node = await findNodeBin();
  if (!node) return { ok: false, error: "Node 20 or newer is needed (nodejs.org or nvm)" };
  try {
    const r = await exec(node.path, [tgFiles().bridge, ...args], { timeout });
    const line = r.stdout.trim().split("\n").pop();
    return line ? JSON.parse(line) : { ok: false, error: r.stderr.trim() || `the bridge exited ${r.code}` };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) };
  }
};
const parseJson = (text) => { try { return text ? JSON.parse(text) : null; } catch { return null; } };
// Restore: the Claude sessions that run, kept as they change, so a restart of the computer or of Herdr can start them
// again with `claude --resume`. { agents: [{ sid, folder, space, spaceFolder, gone? }] }
const RESTORE_KEY = "corral.restore";
// The list as it was when this copy started: what Restore now and the restore at start use.
const RESTORE_LAST_KEY = "corral.restoreLast";
// The pid of the terminal server the restore at start last ran for.
const RESTORE_DONE_KEY = "corral.restoreDone";
// A session that ends stays in the list this long: Herdr quitting ends every terminal, and that must not empty it.
const RESTORE_GONE_MS = 30000;
// How long after the start the restore waits: the running sessions show in the statusline data by then.
const RESTORE_WAIT_MS = 10000;
// After a fresh terminal server: no session can run, only Herdr's own start is waited for.
const RESTORE_FRESH_MS = 0;
// The first entry of each session: a list kept by an older build can name one session more than once.
const uniqueSessions = (list) => (list ?? []).filter((e, i, all) => all.findIndex(x => x.sid === e.sid) === i);
const restoreAuto = () => settingsState().restore?.auto ?? true;
const setRestoreAuto = (auto) => setSettings({ restore: { ...settingsState().restore, auto } });
// Starts each saved session that does not run now. A stopped terminal server keeps each terminal and its place, with a
// shell in place of the program: the session starts in that shell. Else it goes to a new tab of its project's space
// (a new space when none is open). Answers how many it started.
// The sessions running now: from the statusline data, and from each terminal's command (`claude --resume <id>`),
// which is right at once. `fresh`: the terminal server just started; the statusline data may still be the last run's.
const runningSessions = async (fresh) => {
  const sids = new Set(fresh ? [] : Object.values(live().sessions).map(s => s.sid).filter(Boolean));
  // Every live terminal of the server: panes() has only the shown space's.
  const all = parseJson((await hc(["ls"]).catch(() => null))?.stdout)?.terminals ?? [];
  for (const { address } of all) {
    const t = parseJson((await hc(["get", address, "--json"]).catch(() => null))?.stdout);
    const argv = t?.foreground?.argv ?? [];
    const i = argv.indexOf("--resume");
    if (i >= 0 && argv[i + 1]) sids.add(argv[i + 1]);
  }
  return sids;
};
const restoreAgents = async (cx, list, used = new Set(), fresh = false) => {
  const running = await runningSessions(fresh);
  const quote = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
  let started = 0;
  for (const e of list ?? []) {
    if (!e.sid || running.has(e.sid)) continue;
    running.add(e.sid);
    if (e.terminal && paneOf(e.terminal) && !agents().some(a => a.address === e.terminal)) {
      const sent = await hc(["send", e.terminal, `cd ${quote(e.folder)} && claude --resume ${e.sid}`]).catch(() => null);
      if (sent && (sent.code ?? 0) === 0) { used.add(e.terminal); started++; continue; }
    }
    const argv = ["claude", "--resume", e.sid];
    const find = () => spaces().find(s => !s.machine && (e.spaceFolder ? s.folder === e.spaceFolder : s.name === e.space));
    const space = find();
    if (space) run("tab.new", { space: space.id, folder: e.folder, name: "claude", argv });
    else {
      run("space.new", { name: e.space || baseName(e.folder), folder: e.spaceFolder || e.folder, tab: "claude", argv });
      // The next session of this space opens a tab in it, not a second space.
      for (let i = 0; i < 40 && !find(); i++) await cx.sleep(50);
    }
    started++;
  }
  return started;
};
// A terminal server that started a moment ago gave every kept terminal a shell in place of its lost program.
// Those shells, idle and as old as the server, close; the ones a session went back into (`used`) stay.
// Answers how many it closed. A server that ran before Herdr started keeps the person's shells as they are.
const RECOVERED_MS = 300000;
const SHELLS = new Set(["zsh", "bash", "fish", "sh"]);
const closeRecoveredShells = async (used) => {
  const status = parseJson((await hc(["server", "status"]).catch(() => null))?.stdout);
  const uptime = status?.uptime_ms;
  if (uptime == null || uptime > RECOVERED_MS) return 0;
  const started = Date.now() - uptime;
  let closed = 0;
  // Panes closed per space so far: panes() may still list them.
  const gone = new Map();
  for (const p of panes()) {
    if (!p.terminal || used.has(p.terminal) || agents().some(a => a.address === p.terminal)) continue;
    // The last pane of a space stays: closing it would close the space, and Herdr asks about that.
    const space = spaceOfTab(p.tab);
    if (!space || panes().filter(q => space.tabs.some(t => t.id === q.tab)).length - (gone.get(space.id) ?? 0) <= 1) continue;
    const t = parseJson((await hc(["get", p.terminal, "--json"]).catch(() => null))?.stdout);
    // Idle: the shell itself is in the foreground. As old as the server: started in its first half minute.
    const idle = t && t.foreground?.pid === t.pid && SHELLS.has(t.foreground?.name);
    if (!idle || !t.keep || t.created_ms > started + 30000) continue;
    // How long the shell has run, as ps prints it: [[dd-]hh:]mm:ss.
    const ps = await exec("ps", ["-o", "etime=", "-p", String(t.pid)]).catch(() => null);
    const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(ps?.stdout?.trim() ?? "");
    if (!m) continue;
    const ran = ((((Number(m[1] ?? 0) * 24) + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60 + Number(m[4])) * 1000;
    if (Math.abs(Date.now() - ran - started) > 30000) continue;
    run("pane.close", { pane: p.pane });
    gone.set(space.id, (gone.get(space.id) ?? 0) + 1);
    closed++;
  }
  return closed;
};
// Updates: GitHub's latest release (never a draft or a pre-release) against VERSION.
const REPO = "romant094/corral";
// How often the automatic check runs: an hour, as VS Code and Zed do.
const UPDATE_EVERY_MS = 3600000;
const updatesState = () => ({ auto: true, checked_at: null, latest: null, notes: "", error: null, later: null,
  ...(settingsState().updates ?? {}) });
const setUpdates = (change) => setSettings({ updates: { ...updatesState(), ...change } });
// "0.10.0" > "0.9.1"; anything that is not x.y.z counts as 0.0.0.
const versionParts = (v) => (/^v?(\d+)\.(\d+)\.(\d+)$/.exec(v ?? "") ?? [0, 0, 0, 0]).slice(1).map(Number);
const newerVersion = (a, b) => {
  const [x, y] = [versionParts(a), versionParts(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};
const updateReady = () => { const u = updatesState(); return !!u.latest && newerVersion(u.latest, VERSION); };
// A --link install (main.js is a symlink into a checkout) is updated with git, never from here.
let linkLookup = null;
const linkedTo = () => linkLookup ??= exec("readlink", [`${appHome()}/mods/${MOD}/main.js`])
  .then(r => r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null, () => null);
// A toast once per new version, whichever check found it (at start, the automatic ones, Check now). The version is kept
// in the shared state, so two copies of the mod do not both toast; "Later" in the section silences it too.
function announceUpdate() {
  const u = updatesState();
  if (!updateReady() || u.later === u.latest || u.announced === u.latest) return;
  setUpdates({ announced: u.latest });
  // The yellow dot the gear shows, so the toast and the gear read as one thing.
  notify({ title: `Corral ${u.latest} is out`, body: `You have ${VERSION}. Click to see what's new and update.`,
    level: "info", icon: `mods/${MOD}/icons/update-dot.svg`, action: { name: `${MOD}.settings-updates` } });
}
async function checkUpdates() {
  if (await linkedTo()) return;
  try {
    // The version: github.com redirects releases/latest to the latest release's tag page. That page is not the
    // API, so frequent checks do not use up its 60 requests an hour. curl, not fetch: fetch has no timeout here,
    // and a request that never ends kept every later check from running.
    const r = await exec("curl", ["-sS", "-o", "/dev/null", "--proto", "=https", "--max-time", "20",
      "-w", "%{http_code} %{redirect_url}", "-H", `User-Agent: corral/${VERSION}`,
      "--", `https://github.com/${REPO}/releases/latest`], { timeout: 30000 });
    if (r.code !== 0) throw new Error(`no answer from GitHub: ${r.stderr.trim() || `curl exited ${r.code}`}`);
    const [status, location = ""] = r.stdout.trim().split(" ");
    if (status !== "302") throw new Error(`GitHub answered ${status}`);
    // No release yet redirects to the release list: not an error.
    if (!location.includes("/releases/tag/")) return setUpdates({ checked_at: Date.now(), checked_for: VERSION, latest: null, error: null });
    // Only a plain vX.Y.Z tag is a Corral release; the download URL is built from it, never taken from the answer.
    const tag = decodeURIComponent(location.split("/releases/tag/")[1] ?? "");
    if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error(`the latest release has an odd tag: ${tag.slice(0, 40)}`);
    const latest = tag.slice(1);
    const u = updatesState();
    // The notes: from the API, once per new version. Without them (the API's limit) the update still shows.
    let notes = u.latest === latest ? u.notes : "";
    if (u.latest !== latest || !notes) {
      const n = await exec("curl", ["-sSf", "--proto", "=https", "--max-time", "20",
        "-H", "Accept: application/vnd.github+json", "-H", `User-Agent: corral/${VERSION}`,
        "--", `https://api.github.com/repos/${REPO}/releases/tags/${tag}`], { timeout: 30000 }).catch(() => null);
      if (n?.code === 0) notes = parseJson(n.stdout)?.body ?? "";
    }
    setUpdates({ checked_at: Date.now(), checked_for: VERSION, latest, notes, error: null });
    announceUpdate();
  } catch (err) {
    setUpdates({ checked_at: Date.now(), error: String(err?.message ?? err) });
  }
}
// The gear and `herdr-app do corral.settings` open it.
// A modal dialog: it dims the window, and only Esc or its × closes it, not a click beside it.
// One dialog at a time: the toast, the gear and the commands all open it, and a second would stack on the first.
const SETTINGS_OPEN_KEY = "corral.settingsOpen";
const openSettings = () => {
  const open = shared(SETTINGS_OPEN_KEY);
  if (open) closeOverlay(open);
  setShared(SETTINGS_OPEN_KEY, openOverlay({ mod: MOD, kind: "dialog", modal: true, width: 720, height: 560, props: { role: "settings" } }));
};
// Changes as a folder tree (the default) or a flat list, per repository: { [root]: boolean }.
const CHANGE_TREE_KEY = "corral.changeTree";
const changeTree = () => {
  const root = gitState().root;
  const saved = shared(CHANGE_TREE_KEY);
  return (saved && typeof saved === "object" ? saved[root] : undefined) ?? true;
};
const setChangeTree = (on) => {
  const saved = shared(CHANGE_TREE_KEY);
  setShared(CHANGE_TREE_KEY, { ...(saved && typeof saved === "object" ? saved : {}), [gitState().root]: on });
};
const ATTENTION = ["blocked", "done"];
const RELOAD_MS = 3000;
const PID_RETRY_MS = 10000;
const SYNC_MS = 250;
const GIT_MS = 4000;
const ROW_H = 20;
// The advance of one Geist Mono character at 12 px: the diff's width for its longest line.
const DIFF_CHAR_W = 7.3;
// Up to this many rows a diff draws each row, so lines can be picked by dragging; a longer one is a virtual list.
const DIFF_DRAG_MAX = 2000;
// A row of the changed-file list in a commit's details, with the 1px gap below it.
const COMMIT_ROW = 27;
// Changed-file trees: one indent step, and how far a file sits in from its folder (past the folder's chevron).
const TREE_STEP = 20;
const TREE_FILE = 17;
// Log: how many commits one load reads, row height, lane pitch, and the search typed in the header.
// The whole history loads, up to LOG_MAX; the first LOG_FIRST commits come first so the list shows at once.
const LOG_MAX = 100000;
const LOG_FIRST = 500;
const LOG_ROW = 26;
const LANE_W = 14;
const LOG_MS = 10000;
// How many commits Page Up and Page Down move the selection.
const LOG_PAGE = 20;
// Files: the most room a file's commit list takes above its diff.
const HISTORY_H = 220;
// Log filters, set from the toolbar and its popups: a ref, authors, a start date, paths, and how the text search matches.
const LOG_FILTER_KEY = "corral.logFilter";
// refs, users and paths take any number of values; since is one start date.
const logFilter = () => {
  const f = { refs: [], users: [], since: null, paths: [], regex: false, cs: false, ...(shared(LOG_FILTER_KEY) ?? {}) };
  if (f.ref) f.refs = [f.ref];
  delete f.ref;
  return f;
};
const setLogFilter = (change) => setShared(LOG_FILTER_KEY, { ...logFilter(), ...change });
// What the filter popups list: the repo's refs and the authors of the loaded commits.
const LOG_META_KEY = "corral.logMeta";
const SINCE = [["24 hours ago", "Last 24 hours"], ["7 days ago", "Last 7 days"], ["30 days ago", "Last 30 days"], ["1 year ago", "Last year"]];
const shortRef = (ref) => ref.replace(/^refs\/(heads|remotes|tags)\//, "");
// The terminal area under the bar: collapsed or not, and its height to come back to.
const DOCK_KEY = "corral.dock";
const POPUP_CLOSED_KEY = "corral.popupClosed";
const PANE_JOBS_KEY = "corral.paneJobs";
const PROJECT_MENU_H = 3 * 32 + 2 * 2 + 5 + 12 + 2;
// Bumped after a git command changes refs, so the Log reloads at once.
const GIT_BUMP_KEY = "corral.gitBump";
// Branches with a push, update or checkout running: { [branch]: "Pushing…" }.
const GIT_BUSY_KEY = "corral.gitBusy";
// Starred refs per repository, shown on top of the tree: { [main checkout]: [refname] }.
const FAV_KEY = "corral.favorites";
const repoKey = (g) => g.worktrees[0]?.path ?? g.root;
const favorites = (g) => (shared(FAV_KEY) ?? {})[repoKey(g)] ?? [];
const toggleFavorite = (repo, ref) => {
  const all = shared(FAV_KEY) ?? {};
  const list = all[repo] ?? [];
  setShared(FAV_KEY, { ...all, [repo]: list.includes(ref) ? list.filter(r => r !== ref) : [...list, ref] });
};
// Git commands asked for from a menu: the menu closes at once, so the board copy runs them.
const GIT_JOBS_KEY = "corral.gitJobs";
// Outcomes of queued jobs a dialog waits for: { [job id]: { ok, message } }.
const GIT_RESULTS_KEY = "corral.gitResults";
const queueGit = (job) => setShared(GIT_JOBS_KEY, [...(shared(GIT_JOBS_KEY) ?? []), { id: `${Date.now()}-${Math.random()}`, ...job }]);
// Marks a branch busy while a git command runs on it.
const gitBusy = async (name, label, work) => {
  setShared(GIT_BUSY_KEY, { ...(shared(GIT_BUSY_KEY) ?? {}), [name]: label });
  try { return await work(); } finally {
    const { [name]: _done, ...rest } = shared(GIT_BUSY_KEY) ?? {};
    setShared(GIT_BUSY_KEY, rest);
  }
};
// Dropdowns open from a button. A press on that button while its dropdown is open closes the dropdown
// as a press outside it, and the click that follows would open it again: within this time it doesn't.
const POPUP_REOPEN_MS = 400;
const DROPDOWNS = new Set(["panemenu", "spaces", "projectfilter", "worktrees", "agents", "agentprojects", "logfilter"]);
const dropdownKey = (p) => `${p?.role}:${p?.field ?? ""}`;
const openDropdown = (spec) => {
  const closed = shared(POPUP_CLOSED_KEY);
  if (closed?.key === dropdownKey(spec.props) && Date.now() - closed.at < POPUP_REOPEN_MS) return;
  openOverlay(spec);
};
// The header block's height (layouts/corral.json) and the room above its first row: the macOS window
// buttons sit in the top left of a window without a title bar. In full screen they are gone, and so is the room.
const headerTop = () => appWindow()?.fullscreen ? 0 : 11;
const headerH = () => 112 + headerTop();
const DOCK_BAR = 40;
// Below this width a pane header puts its buttons into a menu.
const PANE_NARROW = 640;
const DOCK_MS = 200;
// The height the terminals open to after they were folded by dragging the divider to the bottom.
const DOCK_OPEN = 160;
// How often the bar checks the height Herdr's divider stored.
const DOCK_CHECK_MS = 30;
// How far from the divider a press over the board or the bar goes to the divider.
const DIVIDER_GRAB = 8;
// The rows above the workspace: the header, the board's min height and the divider (layouts/corral.json).
const dockAbove = () => headerH() + 150 + 1;
const findNode = (n, id) => n?.id === id ? n : (n?.children ?? []).map(c => findNode(c, id)).find(Boolean);
const findWorkspace = (n) => findNode(n, "workspace");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WT_POPUP_MAX = 460;
const POPUP_MAX = 560;
const LIMIT_LABELS = { five_hour: "5h", seven_day: "7d" };
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const palette = () => {
  const t = theme();
  return { ink: t.foreground, muted: t.muted, dim: t.dim, line: t.border, bg: t.canvas, card: t.background, sel: t.selection ?? t.selected,
    bar: t.chrome, accent: t.accent, selected: t.selected, input: t.input, danger: t.ansi9, fable: t.ansi13 };
};
const wash = (color, C, alpha = "26") => /^#[0-9a-f]{6}$/i.test(color) ? color + alpha : C?.selected ?? theme().selected;
const states = () => {
  const t = theme();
  return [
    { key: "blocked", label: "Needs you", color: t.blocked },
    { key: "working", label: "Working", color: t.working },
    { key: "done", label: "Done", color: t.done },
    { key: "idle", label: "Idle", color: t.idle },
  ];
};
// A framed search field with a magnifier, for the popup lists.
// It keeps its own presses: the view around it takes the keyboard on a press, which would pull focus off the field.
const searchField = (C, state) => h_flex().flex_none().h(32).mx(4).mb(4).px(10).gap(8).items_center().rounded(6)
  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
  .bg(C.card).border_1().border_color(C.input).text_size(12)
  .child(svg(`mods/${MOD}/icons/search.svg`).size(14).text_color(C.muted).flex_none())
  .child(div().flex_1().min_w(0).child(Input.new(state)));
// The picker sits after the view switch and the slash; its popups open under it.
const PICKER_X = 370;
// Where the projects list opens, under the picker.
const spacesY = () => 52 + headerTop();
// Row two of the header, where the filter and worktree dropdowns open.
const row2Y = () => 96 + headerTop();
// Copy-path chords: Cmd on macOS, Ctrl elsewhere (GPUI's "cmd" is the Windows/Super key there).
// The window is not there while the module loads, so this is asked on use.
const copyKeys = () => (appWindow()?.platform ?? "macos") === "macos"
  ? { relative: "cmd-shift-c", absolute: "alt-shift-c", relLabel: "⌘⇧C", absLabel: "⌥⇧C", copy: "cmd-c" }
  : { relative: "ctrl-shift-c", absolute: "alt-shift-c", relLabel: "Ctrl+Shift+C", absLabel: "Alt+Shift+C", copy: "ctrl-c" };
const copyText = (cx, text) => cx.write_to_clipboard(text);
// A copied session id says "Copied" where it was copied, not in a toast: { place: "card:<terminal>" | "pane:<pane>", until }.
// The board copy clears it when the time is up, so a copy from a menu that closes at once still ends.
const COPIED_KEY = "corral.copied";
const COPIED_MS = 2000;
const copiedAt = (place) => {
  const c = shared(COPIED_KEY);
  return !!c && c.place === place && Date.now() < c.until;
};
// While a place says "Copied", it does not copy again.
const copySid = (cx, sid, place) => {
  if (copiedAt(place)) return;
  cx.write_to_clipboard(sid);
  setShared(COPIED_KEY, { place, until: Date.now() + COPIED_MS });
};
// The short session id as a button that copies the whole id. While it says "Copied" it is off: no hover, no pointer,
// and a click does nothing (nor reaches the card under it). "Copied" sits over the unseen id, so the row keeps its width.
const sidButton = (C, id, sid, place) => {
  const el = div().id(id).flex_none().px(4).py(1).rounded(4).font_family("Geist Mono").text_size(11).text_color(C.muted);
  return copiedAt(place)
    ? el.relative().on_click((_e, cx) => cx.stop_propagation())
      .child(div().invisible().child(sid.slice(0, 8)))
      .child(div().absolute().inset_0().flex().items_center().justify_center().font_semibold().text_color(theme().done).child("Copied"))
    : el.cursor_pointer().hover(s => s.bg(C.selected).text_color(C.ink)).tooltip(`Copy ${sid}`)
      .on_click((_e, cx) => { cx.stop_propagation(); copySid(cx, sid, place); })
      .child(sid.slice(0, 8));
};
// Context and plan limits, colored as the statusline colors them: green under 50%, yellow under 80%, red from there.
const ctxColor = (C, pct) => pct >= 80 ? C.danger : pct >= 50 ? theme().blocked : theme().done;
const tilde = (path) => {
  const h = home();
  return path && path.startsWith(h) ? "~" + path.slice(h.length) : path ?? "";
};
const baseName = (path) => path.split("/").filter(Boolean).pop() ?? path;
const pad2 = (n) => String(n).padStart(2, "0");
const resetText = (resetsAt) => {
  if (!resetsAt) return "";
  const d = new Date(resetsAt * 1000);
  const h = d.getHours();
  const clock = `${h % 12 || 12}:${pad2(d.getMinutes())} ${h < 12 ? "AM" : "PM"}`;
  return resetsAt * 1000 - Date.now() < 86400000 ? clock : `${DAYS[d.getDay()]} ${clock}`;
};

// projects: null shows all; a list shows only those project folders.
// follow: the board shows only the project picked at the top (the shown space's); `projects` waits until it is off.
// The status filter is gone: a `statuses` an older version saved is dropped.
const filter = () => {
  const { statuses: _gone, ...saved } = shared(FILTER_KEY) ?? {};
  return { projects: null, follow: false, ...saved };
};
const setFilter = (change) => setShared(FILTER_KEY, { ...filter(), ...change });
const projects = () => shared(PROJECTS_KEY) ?? [];
const live = () => shared(LIVE_KEY) ?? { sessions: {}, limits: [] };
const view = () => shared(VIEW_KEY) ?? "board";
const gitState = () => shared(GIT_KEY) ?? { folder: null, root: null, branch: "", files: [], worktrees: [], ignored: [] };
const showHidden = () => !!shared(HIDDEN_KEY);
const targetAgent = () => {
  const all = agents();
  const focused = all.find(a => a.focused);
  const t = shared(TARGET_KEY);
  const picked = t && all.find(a => a.address === t.address);
  if (picked && (!focused || focused.address === t.focus)) return picked;
  return focused ?? picked ?? all[0] ?? null;
};
const agentFolder = (a) => a && (panes().find(p => p.terminal === a.address)?.cwd ?? live().sessions[a.address]?.folder ?? null);
// The folder Files and Changes show: a picked worktree of the target agent, else its own folder.
const viewFolder = () => {
  const a = targetAgent();
  const wt = shared(WORKTREE_KEY);
  return a && wt?.address === a.address ? wt.path : agentFolder(a);
};
const agentProjects = () => projectRows(agents()).filter(r => r.agents.length);
// The project of the target agent, and the agents the agent picker lists: that project's, or all without one.
const targetProject = () => {
  const a = targetAgent();
  return a ? agentProjects().find(r => r.agents.some(x => x.address === a.address)) ?? null : null;
};
const projectAgents = () => targetProject()?.agents ?? agents();
// An explicit height for the project picker's list: without one its scroll list (flex_1) collapses to nothing.
const agentProjectsHeight = () => Math.min(POPUP_MAX, 40 + Math.max(1, agentProjects().length) * (PROJECT_ROW_H + 2) + 12);
const checkListHeight = (n) => Math.min(POPUP_MAX, 60 + (n + 1) * 46);
// The project picked at the top: the row of the shown space's folder (a space's folder is a saved project).
const followedProject = (active, all = agents()) => active ? projectRows(all).find(r => r.folder === active.folder) ?? null : null;
const visibleAgents = (active) => {
  const f = filter();
  const all = agents();
  if (f.follow) {
    // Follow project: that project's agents; a space with no project row (a remote one) shows its own agents.
    const row = followedProject(active, all);
    const keep = row ? new Set(row.agents.map(a => a.address)) : null;
    return all.filter(a => keep ? keep.has(a.address) : !!active && a.space === active.id);
  }
  const shown = f.projects && new Set(projectRows(all).filter(r => f.projects.includes(r.folder)).flatMap(r => r.agents.map(a => a.address)));
  return all.filter(a => !shown || shown.has(a.address));
};
// One row per folder: saved projects, then folders of agents outside them.
// Each agent counts once, in the deepest folder that holds it. Rows with agents go first, then open ones.
const projectRows = (all) => {
  const open = spaces().filter(s => s.folder && !s.machine);
  const rows = projects().map(p => ({ ...p, saved: true, agents: [] }));
  for (const a of all) {
    const f = agentFolder(a) ?? spaces().find(s => s.id === a.space)?.folder;
    if (!f) continue;
    let best = null;
    for (const r of rows) {
      if ((f === r.folder || f.startsWith(r.folder + "/")) && (!best || r.folder.length > best.folder.length)) best = r;
    }
    if (!best) rows.push(best = { name: baseName(f), folder: f, saved: false, agents: [] });
    best.agents.push(a);
  }
  for (const r of rows) {
    r.space = open.find(s => s.folder === r.folder) ?? null;
    r.agents.sort((x, y) => ATTENTION.includes(y.status) - ATTENTION.includes(x.status));
  }
  // Rows with an agent that needs you first, then the other rows with agents, the one whose agent changed
  // last on top (agents' seq): a project keeps its place when its agent finishes. Then open spaces, then
  // folders that are not open.
  const recent = (r) => Math.max(0, ...r.agents.map(a => a.seq ?? 0));
  const rank = (r) => !r.agents.length ? (r.space ? 2 : 3) : r.agents.some(a => a.status === "blocked") ? 0 : 1;
  return rows.sort((x, y) => rank(x) - rank(y) || recent(y) - recent(x));
};
// How many of these agents are in each status, in board order; statuses without agents are left out.
const statusCounts = (list) => states().map(s => ({ ...s, n: list.filter(a => a.status === s.key).length })).filter(s => s.n);
// Popups get an explicit height: without one the scroll list (flex_1) collapses to nothing.
// The projects list adds its legend under the rows: a divider and one line.
const PROJECT_ROW_H = 60;
const PROJECT_LEGEND_H = 36;
const projectsPopupHeight = () => Math.min(POPUP_MAX, 124 + PROJECT_LEGEND_H + projectRows(agents()).length * PROJECT_ROW_H);
const worktreesPopupHeight = () => Math.min(WT_POPUP_MAX, 92 + gitState().worktrees.length * 50);
const matches = (q, ...texts) => !q || texts.some(t => (t ?? "").toLowerCase().includes(q));
// Moving terminals between tabs parks a terminal (it keeps running, its pane goes) and keeps it again
// where it goes. The pane header that asks for it goes with the pane, so the bar copy does the work:
// pane headers queue jobs here.
const queuePaneJob = (job) => setShared(PANE_JOBS_KEY, [...(shared(PANE_JOBS_KEY) ?? []), { id: `${Date.now()}-${Math.random()}`, ...job }]);
// Agents of no saved project (or of the home folder) share one space, found by its name.
const LOOSE_SPACE = "No project";
const homeJob = (a, row) => {
  if (row.saved && row.folder !== home()) {
    return row.space?.id === a.space ? null : { kind: "home", terminal: a.address, name: row.name, folder: row.folder };
  }
  const loose = spaces().find(s => s.name === LOOSE_SPACE && !s.machine);
  return loose?.id === a.space ? null : { kind: "home", terminal: a.address, name: LOOSE_SPACE, folder: home(), loose: true };
};
const sortAgents = () => {
  for (const row of projectRows(agents())) {
    for (const a of row.agents) {
      const job = homeJob(a, row);
      if (job) queuePaneJob(job);
    }
  }
};
const paneOf = (terminal) => panes().find(p => p.terminal === terminal);
// Claude again in the agent's place, on the same session (`claude --resume <id>`), or a new one before its first reply.
// The pane header and the card that ask for it go with the old pane, so the bar copy does the work.
const restartAgent = (terminal) => queuePaneJob({ kind: "restart", terminal, sid: live().sessions[terminal]?.sid ?? "" });
const spaceOfTab = (tab) => spaces().find(s => s.tabs.some(t => t.id === tab));
// The root of the project that holds a folder: the deepest saved project, so a worktree inside it counts too.
const projectRoot = (f) => {
  let best = null;
  for (const p of f ? projects() : []) {
    if ((f === p.folder || f.startsWith(p.folder + "/")) && (!best || p.folder.length > best.length)) best = p.folder;
  }
  return best;
};
// The folder a Claude worktree (<repo>/.claude/worktrees/<name>) belongs to.
const worktreeHome = (f) => {
  const i = f ? f.indexOf("/.claude/worktrees/") : -1;
  return i > 0 ? f.slice(0, i) : null;
};
// The main checkout of the git repository that holds a folder: for a worktree, the repository it belongs to.
const repoRoot = async (f) => {
  if (!f) return null;
  const r = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: f, timeout: 5000 }).catch(() => null);
  const dir = r && (r.code ?? 0) === 0 ? r.stdout.trim() : "";
  return dir.endsWith("/.git") ? dir.slice(0, -5) : null;
};
// Where a new terminal or agent starts: the root of the project that holds the folder, else of its git repository.
// Never a worktree: Herdr starts new terminals in the space's folder, which can be a worktree an agent opened.
const startFolder = async (f) => projectRoot(f) ?? await repoRoot(f) ?? f;
// The folder of the space's shown terminal (else the space's own one), taken back to its project root.
const spaceStart = (space) => {
  const tab = space?.tabs.find(t => t.active);
  const inTab = panes().filter(p => p.tab === tab?.id && p.cwd);
  return startFolder((inTab.find(p => p.focused) ?? inTab[0])?.cwd ?? space?.folder ?? null);
};
// A new terminal beside a pane starts at the project root, not in the space's folder.
// pane.split takes no folder, so the pane is focused and terminal.open places the terminal beside it.
const splitPane = async (pane, direction, argv) => {
  const p = panes().find(x => x.pane === pane);
  const folder = await startFolder(p?.cwd ?? spaceOfTab(p?.tab)?.folder ?? null);
  if (!p || !folder) return run("pane.split", { pane, direction, ...(argv ? { argv } : {}) });
  run("pane.focus", { pane });
  run("terminal.open", { folder, place: direction, ...(argv ? { argv } : {}) });
};
const removeProject = (folder) => setShared(PROJECTS_KEY, projects().filter(p => p.folder !== folder));
// Reuse the project's space when one is open there; otherwise start a space for it.
// With claude false it opens a plain terminal there instead.
const openProject = (p, claude = true) => {
  const space = spaces().find(s => s.folder === p.folder && !s.machine);
  const agent = claude ? { argv: ["claude"] } : {};
  if (space) {
    run("space.select", { id: space.id });
    run("tab.new", { space: space.id, folder: p.folder, ...(claude ? { name: "claude" } : {}), ...agent });
  } else {
    run("space.new", { name: p.name, folder: p.folder, ...(claude ? { tab: "claude" } : {}), ...agent });
  }
};

const summarize = (d) => ({
  sid: d.session_id ?? "",
  model: d.model?.display_name ?? "",
  // The effort level (low … max), as /effort sets it; empty when Claude Code does not send it.
  effort: typeof d.effort?.level === "string" ? d.effort.level : "",
  ctx: Math.round(d.context_window?.used_percentage ?? 0),
  tokens: d.context_window?.total_input_tokens ?? 0,
  cost: d.cost?.total_cost_usd ?? 0,
  folder: d.workspace?.current_dir ?? d.cwd ?? "",
  // A Claude worktree session: the folder Claude started in, which holds the project.
  origin: d.worktree?.original_cwd ?? "",
  title: d.session_name ?? "",
});
// five_hour and seven_day are plan-wide; any other window (a per-model one, e.g. Fable) is grouped by model.
// A window whose reset time has passed is empty again, whatever the last session file says.
const limitsOf = (rl) => Object.entries(rl ?? {}).filter(([, v]) => v && v.used_percentage != null).map(([key, v]) => {
  const over = !!v.resets_at && v.resets_at * 1000 <= Date.now();
  return {
    key,
    group: LIMIT_LABELS[key] ? "" : (key.match(/fable|opus|sonnet|haiku/i)?.[0] ?? key),
    label: LIMIT_LABELS[key] ?? (key.includes("seven_day") ? "7d" : key.includes("five_hour") ? "5h" : key),
    pct: over ? 0 : Math.round(v.used_percentage),
    reset: over ? "" : resetText(v.resets_at),
  };
});

const dot = (color, size = 7) => div().size(size).rounded(size).bg(color).flex_none();
const icon = (C, program, size = 18) => program?.icon
  ? (program.tint ? svg(program.icon).text_color(C.ink) : image(program.icon)).size(size).flex_none()
  : div().size(size).rounded(4).bg(C.accent);
const MARK_COLORS = { M: "blocked", A: "done", D: "ansi9" };
const markColor = (mark) => theme()[MARK_COLORS[mark]] ?? theme().muted;
const badge = (mark) => div().px(5).rounded(4).bg(wash(markColor(mark))).font_family("Geist Mono").text_size(10)
  .text_color(markColor(mark)).flex_none().child(mark);
// `git diff --numstat` output by path. A binary file has "-" for both counts.
const numstatCounts = (text) => {
  const counts = {};
  for (const line of text.split("\n")) {
    const [add, del, ...rest] = line.split("\t");
    if (rest.length) counts[rest.join("\t")] = add === "-" ? { add: 0, del: 0, bin: true } : { add: Number(add) || 0, del: Number(del) || 0 };
  }
  return counts;
};
// `git diff` output as rows: hunk headers, context, added and removed lines with old and new line numbers.
const parseDiff = (text) => {
  const lines = [];
  let o = 0, n = 0, inHunk = false;
  for (const t of text.split("\n")) {
    const h = t.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (h) { o = Number(h[1]); n = Number(h[2]); inHunk = true; lines.push({ kind: "hunk", old: "", now: "", text: t }); continue; }
    if (!inHunk || t.startsWith("\\")) continue;
    if (t.startsWith("+")) lines.push({ kind: "add", old: "", now: n++, text: t.slice(1) });
    else if (t.startsWith("-")) lines.push({ kind: "del", old: o++, now: "", text: t.slice(1) });
    else if (t.startsWith(" ") || t === "") lines.push({ kind: "ctx", old: o++, now: n++, text: t.slice(1) });
    else inHunk = false;
  }
  return lines;
};
// Runs a git command that changes the repository. A failure shows its last lines as an error;
// answers the result so a dialog can show it too.
// Git never waits for a password here: with no terminal to type it in, it fails at once and says why.
// `quiet`: no toast at all, for a command the person did not ask for.
const gitRun = async (root, args, done, quiet = false) => {
  const r = await exec("env", ["GIT_TERMINAL_PROMPT=0", "GIT_SSH_COMMAND=ssh -o BatchMode=yes -o ConnectTimeout=15", "git", ...args],
    { cwd: root, timeout: 120000 }).catch(e => ({ code: 1, stdout: "", stderr: String(e) }));
  setShared(GIT_BUMP_KEY, Date.now());
  const message = (r.stderr || r.stdout || "").trim().split("\n").slice(-4).join("\n");
  // Both outcomes toast at the "info" level, the one the toast mod is seen to show; a failure stays longer.
  if (quiet) return { ok: r.code === 0, message };
  if (r.code !== 0) notify({ title: `git ${args[0]} failed`, body: message || undefined, level: "info", timeout: 8000 });
  // A success says what was done, with git's last line under it ("main -> main", "Fast-forward"), when there is one.
  else if (done) notify({ title: done, body: message.split("\n").pop() || undefined, level: "info", timeout: 3000 });
  return { ok: r.code === 0, message };
};
// "ahead 1, behind 20" from %(upstream:track,nobracket).
const trackCounts = (track) => ({
  ahead: Number(track?.match(/ahead (\d+)/)?.[1] ?? 0),
  behind: Number(track?.match(/behind (\d+)/)?.[1] ?? 0),
});
// Where a new worktree goes: beside the repo's other ones under .claude/worktrees, else next to the main checkout.
const worktreePath = (g, name) => {
  const main = g.worktrees[0]?.path ?? g.root;
  const slug = name.trim().replace(/[\/\s]+/g, "-");
  return g.worktrees.some(w => w.path.includes("/.claude/worktrees/"))
    ? `${main}/.claude/worktrees/${slug}`
    : `${main.replace(/\/[^/]+$/, "")}/${baseName(main)}-${slug}`;
};
// A color with alpha ("#rrggbbaa") laid over an opaque one, as one opaque color.
const opaque = (color, under) => {
  if (!/^#[0-9a-f]{8}$/i.test(color) || !/^#[0-9a-f]{6}/i.test(under)) return color;
  const ch = (c, i) => parseInt(c.slice(i, i + 2), 16);
  const a = ch(color, 7) / 255;
  return "#" + [1, 3, 5].map(i => Math.round(ch(color, i) * a + ch(under, i) * (1 - a)).toString(16).padStart(2, "0")).join("");
};
const laneColors = () => { const t = theme(); return [t.ansi4, t.ansi2, t.ansi5, t.ansi3, t.ansi6, t.ansi1, t.ansi12, t.ansi14]; };
const relPath = (root, path) => root && path.startsWith(root + "/") ? path.slice(root.length + 1) : path;
// Files shows these as pictures. Bigger ones are not decoded.
const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg"]);
const IMAGE_MAX = 20 * 1024 * 1024;
// image() takes only a path inside Herdr's home, so a picture is shown from a copy there.
// A new name for each open: GPUI keeps a decoded picture by its path, and a changed file would show the old one.
// A new copy removes the older ones, except `keep`: the pictures the panel still shows.
const PREVIEW_DIR = "corral/cache";
const previewPath = async (ext, tag, keep) => {
  const dir = `${appHome()}/${PREVIEW_DIR}`;
  await fs.mkdir(dir, { recursive: true });
  for (const name of await fs.readdir(dir)) {
    if (!keep.includes(`${PREVIEW_DIR}/${name}`)) await fs.unlink(`${dir}/${name}`).catch(() => {});
  }
  return `${PREVIEW_DIR}/preview-${Date.now()}-${tag}.${ext}`;
};
const previewCopy = async (bytes, ext, tag, keep) => {
  const src = await previewPath(ext, tag, keep);
  await fs.writeFile(`${appHome()}/${src}`, bytes);
  return src;
};
// How many git-ignored paths the Files tree dims by name.
const IGNORED_MAX = 2000;
const imageExt = (path) => {
  const ext = /\.([^./]+)$/.exec(path)?.[1].toLowerCase();
  return IMAGE_EXT.has(ext) ? ext : null;
};
// Width and height from the file's header, or null when the header is not one of that format.
// SVG has no fixed size in pixels; ICO keeps one per icon inside, the first is taken.
const imageSize = (b, ext) => {
  const be16 = (i) => (b[i] << 8) | b[i + 1];
  const le16 = (i) => b[i] | (b[i + 1] << 8);
  const le24 = (i) => le16(i) | (b[i + 2] << 16);
  const le32 = (i) => (le16(i) | (le16(i + 2) << 16)) | 0;
  const tag = (i, s) => String.fromCharCode(...b.subarray(i, i + s.length)) === s;
  if (ext === "png") return b.length >= 24 && tag(1, "PNG") ? { w: (be16(16) << 16 | be16(18)) >>> 0, h: (be16(20) << 16 | be16(22)) >>> 0 } : null;
  if (ext === "gif") return b.length >= 10 && tag(0, "GIF") ? { w: le16(6), h: le16(8) } : null;
  if (ext === "bmp") return b.length >= 26 && tag(0, "BM") ? { w: le32(18), h: Math.abs(le32(22)) } : null;
  if (ext === "ico") return b.length >= 8 && le16(2) === 1 ? { w: b[6] || 256, h: b[7] || 256 } : null;
  if (ext === "webp") {
    if (b.length < 30 || !tag(0, "RIFF") || !tag(8, "WEBP")) return null;
    if (tag(12, "VP8 ")) return { w: le16(26) & 0x3fff, h: le16(28) & 0x3fff };
    if (tag(12, "VP8L")) return { w: 1 + (((b[22] & 0x3f) << 8) | b[21]), h: 1 + (((b[24] & 0xf) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6)) };
    if (tag(12, "VP8X")) return { w: 1 + le24(24), h: 1 + le24(27) };
    return null;
  }
  if (ext === "jpg" || ext === "jpeg") {
    if (b[0] !== 0xff || b[1] !== 0xd8) return null;
    // Walk the markers to the first start-of-frame; C4, C8 and CC share the range but are not frames.
    for (let i = 2; i + 9 < b.length;) {
      if (b[i] !== 0xff) return null;
      const m = b[i + 1];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { w: be16(i + 7), h: be16(i + 5) };
      i += 2 + be16(i + 2);
    }
    return null;
  }
  return null;
};
// One side of a binary file's diff: its size in bytes, and its picture when `ext` is an image format.
// `at` is { file } on disk or { blob } in git ("HEAD:path"). Answers null when there is no such file or blob.
// exec answers stdout as text, which breaks bytes: git writes a blob into the cache file itself.
const binarySide = async (root, at, ext, tag, keep) => {
  const st = at.file ? await exec("stat", ["-f", "%z", at.file], { timeout: 10000 })
    : await exec("git", ["cat-file", "-s", at.blob], { cwd: root, timeout: 20000 });
  if (st.code !== 0) return null;
  const size = Number(st.stdout.trim());
  if (!ext) return { size };
  if (size > IMAGE_MAX) return { size, note: "Image is over 20 MiB." };
  let bytes, src = null;
  if (at.file) bytes = await fs.readFile(at.file);
  else {
    src = await previewPath(ext, tag, keep);
    const r = await exec("sh", ["-c", 'git cat-file blob "$1" > "$2"', "sh", at.blob, `${appHome()}/${src}`], { cwd: root, timeout: 20000 });
    if (r.code !== 0) return { size, note: "Can't show this image." };
    bytes = await fs.readFile(`${appHome()}/${src}`);
  }
  const dims = imageSize(bytes, ext);
  if (!dims && ext !== "svg") return { size, note: "Can't show this image." };
  return { size, image: { ext, ...dims, src: src ?? await previewCopy(bytes, ext, tag, keep) } };
};
// A new file's line count, or `bin` for a binary file. The reader refuses bytes that are not UTF-8 and gives null
// over 1 MiB: git counts such a file, as `git diff --numstat` counts a tracked one ("-" for a binary file).
const newFileCount = async (at) => {
  const text = await readTextFile(at).catch(() => "\u0000");
  if (text != null) return text.includes("\u0000") ? { add: 0, del: 0, bin: true } : { add: text.split("\n").length, del: 0 };
  const r = await exec("git", ["diff", "--no-index", "--numstat", "--", "/dev/null", at], { timeout: 10000 }).catch(() => null);
  const [add] = (r?.stdout ?? "").split("\t");
  return add === "-" ? { add: 0, del: 0, bin: true } : { add: Number(add) || 0, del: 0 };
};
// "Today 2:01 AM", "Yesterday 9:56 PM", "Nov 9, 11:15 PM", with the year when it isn't this one.
const logDate = (sec) => {
  const d = new Date(sec * 1000);
  const now = new Date();
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const ago = Math.round((day(now) - day(d)) / 86400000);
  const time = `${d.getHours() % 12 || 12}:${pad2(d.getMinutes())} ${d.getHours() < 12 ? "AM" : "PM"}`;
  if (ago === 0) return `Today ${time}`;
  if (ago === 1) return `Yesterday ${time}`;
  return `${MONTHS[d.getMonth()]} ${d.getDate()}${d.getFullYear() === now.getFullYear() ? "" : `, ${d.getFullYear()}`}, ${time}`;
};
// Lanes for the commit graph, newest first. Each row keeps its commit's lane and the segments of
// its upper half (lines coming in from above) and lower half (lines going on to the parents).
// As in IntelliJ: an edge to a parent more than LONG_EDGE rows down is cut into a down arrow under the child
// and an up arrow over the parent, and lanes close up to the left as soon as one frees, so the graph stays narrow.
const LONG_EDGE = 30;
// Lanes are { h: hash it waits for, col: color index }, or a stub { stub, col, to } that ends in the next row.
// Segments are [from lane, to lane, color index]. A cut edge leaves the child as a line that runs on into the
// next row and ends in a down arrow; the parent gets a lane one row early, starting with an up arrow.
// `jump` is the commit a click on the row's arrow leads to.
const layoutGraph = (commits) => {
  const rowOf = new Map(commits.map((c, i) => [c.hash, i]));
  const cutFrom = new Map();
  let lanes = [];
  let colors = 0;
  const at = (h) => lanes.findIndex(l => l && !l.stub && l.h === h);
  return commits.map((c, i) => {
    let lane = at(c.hash);
    const fresh = lane < 0;
    if (fresh) { lane = lanes.length; lanes.push({ h: c.hash, col: colors++ }); }
    const col = lanes[lane].col;
    const top = [];
    const tips = [];
    lanes.forEach((l, j) => {
      if (l == null || (fresh && j === lane)) return;
      if (l.stub) { tips.push([j, l.col, l.to]); lanes[j] = null; return; }
      top.push([j, l.h === c.hash ? lane : j, l.col]);
      if (l.h === c.hash && j !== lane) lanes[j] = null;
    });
    const near = (p) => rowOf.has(p) && rowOf.get(p) - i <= LONG_EDGE;
    // The up arrow at the parent takes the color of the down arrow at the child, so the pair reads as one edge.
    const cutTo = (p) => { if (!cutFrom.has(p)) cutFrom.set(p, { hash: c.hash, col }); };
    const [first, ...rest] = c.parents;
    const bottom = [];
    if (first && !near(first)) { lanes[lane] = { stub: true, col, to: first }; cutTo(first); }
    else lanes[lane] = first ? { h: first, col } : null;
    for (const p of rest) {
      let k;
      if (!near(p)) { k = lanes.length; lanes.push({ stub: true, col, to: p }); cutTo(p); }
      else {
        k = at(p);
        if (k < 0) { k = lanes.length; lanes.push({ h: p, col: colors++ }); }
      }
      bottom.push([lane, k, lanes[k].col]);
    }
    lanes.forEach((l, j) => {
      if (l == null || bottom.some(([a, b]) => a === lane && b === j && j !== lane)) return;
      bottom.push([j, j, l.col]);
    });
    // Close the gaps: every lane slides left over the lower half of this row.
    const to = [];
    let next = 0;
    lanes.forEach((l, j) => { to[j] = l == null ? null : next++; });
    let moved = bottom.map(([a, b, k]) => [a, to[b] ?? b, k]);
    lanes = lanes.filter(l => l != null);
    // The next commit is the far end of a cut edge: a lane starts here under an up arrow and joins its dot,
    // also when other lines already lead into that commit.
    let rise = null;
    const below = commits[i + 1];
    if (below && cutFrom.has(below.hash)) {
      const from = cutFrom.get(below.hash);
      rise = [lanes.length, from.col, from.hash];
      lanes.push({ h: below.hash, col: from.col });
    }
    const width = Math.max(lane + 1, rise ? rise[0] + 1 : 0, ...tips.map(([j]) => j + 1),
      ...top.map(([a, b]) => Math.max(a, b) + 1), ...moved.map(([a, b]) => Math.max(a, b) + 1));
    // The arrow a click follows: a down arrow leads to the parent, an up arrow back to the child.
    const arrow = tips.length ? { lane: tips[0][0], to: tips[0][2] } : rise ? { lane: rise[0], to: rise[2] } : null;
    return { lane, col, top, bottom: moved, tips, rise, arrow, width, merge: c.parents.length > 1 };
  });
};
// Read-only code view: the editor brings selection, copy, line numbers and highlighting.
// The editor finds a grammar (syntect's) by a file extension or a grammar name. Syntect has no TypeScript,
// TOML, Vue or Svelte: these get a near grammar, as in Herdr's own Files panel.
const NEAR_GRAMMAR = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
// A name with no extension goes as it is: syntect knows some names (Makefile).
const languageOf = (path) => {
  const name = path.split("/").pop();
  const dot = name.lastIndexOf(".");
  if (dot < 0) return name;
  const ext = name.slice(dot + 1).toLowerCase();
  return NEAR_GRAMMAR[ext] ?? ext;
};
// Code colors from the theme's terminal colors, as in Herdr's own Files panel: they follow the light and the dark theme.
const syntaxColors = () => {
  const t = theme();
  const colors = { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 };
  return Object.fromEntries(Object.entries(colors).filter(([, v]) => v));
};
const newEditor = (path) => {
  // Folding adds a column of fold marks, which also keeps the code off the line numbers.
  const options = { readonly: true, line_numbers: true, folding: true, soft_wrap: false, font_family: "Geist Mono", font_size: 12, syntax: syntaxColors() };
  const language = languageOf(path);
  try { return EditorState.new(language ? { ...options, language } : options); } catch { return EditorState.new(options); }
};
const kTokens = (n) => `${Math.round(n / 1000)}k`;
const iconButton = (C, id, tip, file, onClick) => div().id(id).size(22).flex().flex_none().items_center().justify_center()
  .rounded(5).text_color(C.muted).cursor_pointer().hover(s => s.bg(C.selected).text_color(C.ink))
  .tooltip(tip).on_click((e, cx) => { cx.stop_propagation(); onClick(e, cx); })
  .child(svg(`mods/${MOD}/icons/${file}.svg`).size(14));
const meter =(C, width, pct, color) => div().w(width).h(6).rounded(6).bg(C.selected).overflow_hidden().flex_none()
  .child(div().h(6).rounded(6).w(`${Math.min(100, Math.max(0, pct))}%`).bg(color));
const chip = (C, id, label, selected, onClick) => h_flex().id(id).h(28).px(11).gap(7).items_center().rounded(6).flex_none()
  .bg(selected ? C.selected : C.card).border(1).border_color(selected ? C.input : C.line)
  .text_size(11).text_color(selected ? C.accent : C.muted).cursor_pointer().hover(s => s.border_color(C.input))
  .on_click(onClick).child(label);
const xButton = (C, id, tip, onClick, size = 22, glyph = 13) => div().id(id).size(size).flex().flex_none().items_center().justify_center()
  .rounded(5).text_size(glyph).text_color(C.dim).cursor_pointer().hover(s => s.bg(C.selected).text_color(C.ink))
  .tooltip(tip).on_click((e, cx) => { cx.stop_propagation(); onClick(e, cx); }).child("×");
// A checkbox drawn by hand: base checkboxes come unstyled.
const checkBox = (C, checked) => div().size(16).flex().flex_none().items_center().justify_center().rounded(4)
  .border(1).border_color(checked ? C.accent : C.input).bg(checked ? C.accent : C.card)
  .text_size(11).text_color(C.card).child(checked ? "✓" : "");
// The settings dialog's buttons: primary is filled with the accent.
const settingsButton = (C, id, label, primary, onClick) => h_flex().id(id).h(30).px(14).flex_none().items_center().rounded(6)
  .cursor_pointer().text_size(12).font_semibold()
  .bg(primary ? C.accent : C.card).text_color(primary ? C.card : C.ink)
  .when(!primary, el => el.border(1).border_color(C.line))
  .hover(s => s.opacity(0.85)).on_click((e, cx) => { cx.stop_propagation(); onClick(e, cx); }).child(label);
// The compact buttons and fields of the Telegram section. `color` fills the button (accent, danger).
const smallButton = (C, id, label, onClick, color = null) => h_flex().id(id).h(26).px(10).flex_none().items_center().rounded(5)
  .cursor_pointer().text_size(12).font_semibold()
  .bg(color ?? C.card).text_color(color ? C.card : C.ink).when(!color, el => el.border(1).border_color(C.line))
  .hover(s => s.opacity(0.85)).on_click((e, cx) => { cx.stop_propagation(); onClick(e, cx); }).child(label);
// A link in a line of text: a click opens it in the browser or the Telegram app.
const linkText = (C, id, label, url) => div().id(id).flex_none().text_size(12).text_color(C.accent).cursor_pointer()
  .hover(s => s.opacity(0.75)).tooltip(url)
  .on_click((_e, cx) => { cx.stop_propagation(); exec("open", [url]).catch(() => {}); }).child(label);
const field = (C, state) => div().h(26).px(8).flex().items_center().rounded(5).bg(C.card).border(1).border_color(C.input).text_size(12)
  .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Input.new(state));
// A one-glyph button, as × is: ✓ and ⊘ for a confirmation in place.
const glyphButton = (C, id, tip, glyph, color, onClick) => div().id(id).size(22).flex().flex_none().items_center().justify_center()
  .rounded(5).text_size(14).text_color(color).cursor_pointer().hover(s => s.bg(C.selected))
  .tooltip(tip).on_click((e, cx) => { cx.stop_propagation(); onClick(e, cx); }).child(glyph);
// A small monospaced figure, as in "+12 −3".
const monoNum = (text, color) => div().font_family("Geist Mono").text_size(11).text_color(color).flex_none().child(text);
// A changed file's line counts, or "bin" for a binary file: git counts no lines in it.
const fileCounts = (C, f) => f.bin ? [monoNum("bin", C.muted)]
  : [monoNum(`+${f.add}`, theme().done), f.del > 0 ? monoNum(`−${f.del}`, C.danger) : null].filter(Boolean);
// A thin vertical line between groups of controls.
const vbar = (C, height = 16) => div().w(1).h(height).flex_none().bg(C.line);
const limitPill = (C, items, title, titleColor, border) => h_flex().h(34).px(12).gap(10).items_center().rounded(7).flex_none()
  .bg(C.bg).border(1).border_color(border)
  .when(!!title, el => el.child(div().text_size(12).font_semibold().text_color(titleColor).child(title)))
  .children(items.flatMap((l, i) => [i ? vbar(C) : null, h_flex().gap(8).items_center()
    .child(div().text_size(12).font_semibold().text_color(C.ink).child(l.label))
    .child(meter(C, title ? 60 : 80, l.pct, ctxColor(C, l.pct)))
    .child(div().font_family("Geist Mono").text_size(12).text_color(ctxColor(C, l.pct)).child(`${l.pct}%`))
    .when(!!l.reset, el => el.child(div().text_size(11).text_color(C.muted).child(`resets ${l.reset}`)))]).filter(Boolean));

export default class Board extends View {
  init(_props, cx) {
    // The props argument comes in empty; props() has the role.
    const p = props();
    this.observed = {};
    this.confirming = null;
    if (p?.role === "spaces") {
      this.spaceSearch = InputState.new({ placeholder: "Filter projects" });
      this.spaceSearch.on("change", (_e, cx) => cx.notify());
      this.spaceSearch.focus();
    }
    if (p?.role === "terminals") {
      this.railFocus = cx.focus_handle();
      // Folded terminals keep their node at zero height, so the divider can still pull them up;
      // an older build hid the node instead.
      run("layout.show", { id: "live-terminals" });
      setShared(PANE_JOBS_KEY, []);
      cx.timer.every(DOCK_CHECK_MS, (cx) => { this.fitHeader(); this.clampDock(); this.runPaneJobs(cx); });
      // `herdr-app do corral.dock` (or a key bound to it) folds and opens the terminals as the chevron does;
      // corral.merge, corral.split and corral.detach do what the bar's and the pane header's buttons do;
      // corral.sort moves every running agent to its project's space, as a new agent is moved;
      // corral.settings opens the settings dialog, corral.settings-<section> on that section.
      // corral.board, corral.files, corral.log and corral.changes switch the top area (mods/corral/keys.json binds them).
      cx.spawn(async (cx) => {
        for (;;) {
          const command = await nextCommand();
          if (command === "dock") this.toggleDock(cx);
          if (VIEWS.includes(command)) setShared(VIEW_KEY, command);
          // The shown space's tabs into one row, and the focused terminal into a tab of its own.
          const space = spaces().find(s => s.active);
          if (command === "merge" && space) queuePaneJob({ kind: "merge", space: space.id });
          const tab = space?.tabs.find(t => t.active);
          if (command === "split" && tab) queuePaneJob({ kind: "split", tab: tab.id });
          if (command === "sort") sortAgents();
          if (command === "settings") openSettings();
          // To watch the 6-hour check happen: the last check moves to 5:59:50 ago, so the next one runs in about 10 s.
          if (command === "updates-due") setUpdates({ checked_at: Date.now() - UPDATE_EVERY_MS + 10000, checked_for: VERSION, error: null });
          // corral.settings-keys and the like open the dialog on that section.
          const section = SECTIONS.find(s => command === `settings-${s.id}`);
          if (section) { setSettings({ section: section.id }); openSettings(); }
          const focused = panes().find(p => p.focused && p.terminal);
          if (command === "detach" && focused) queuePaneJob({ kind: "detach", terminal: focused.terminal });
          cx.notify();
        }
      });
    }
    if (p?.role === "gitdialog" && p.kind !== "delete") {
      const start = p.kind === "rename" ? p.name : "";
      this.nameInput = InputState.new({ placeholder: "feat/my-change", value: start });
      this.nameInput.focus();
      if (p.kind === "worktree") {
        this.pathInput = InputState.new({ placeholder: "Folder", value: "" });
        // The folder follows the name until it is edited by hand.
        this.nameInput.on("change", (_e, cx) => {
          if (!this.pathEdited) { this.settingPath = true; this.pathInput.set_value(worktreePath(gitState(), this.nameInput.value())); this.settingPath = false; }
          cx.notify();
        });
        this.pathInput.on("change", () => { if (!this.settingPath) this.pathEdited = true; });
      }
    }
    if (p?.role === "settings") {
      this.tg = { loaded: false, busy: null, error: null, check: null, editToken: false };
      this.tokenInput = InputState.new({ placeholder: "123456789:AAH…" });
      this.ownerInput = InputState.new({ placeholder: "login" });
      this.ignoreInput = InputState.new({ placeholder: "*.log" });
      this.ignoreInput.on("submit", (_e, cx) => this.addIgnore(cx));
      // The field shows the saved limit; Enter or leaving the field saves a new one.
      this.foldInput = InputState.new({ placeholder: "1200" });
      this.foldInput.on("change", () => { this.foldEdited = this.foldInput.value() !== String(this.tg.settings?.fold_chars ?? 1200); });
      this.foldInput.on("submit", (_e, cx) => this.saveFold(cx));
      this.foldInput.on("blur", (_e, cx) => this.saveFold(cx));
      // The bridge writes its state file as it goes; the section follows it.
      cx.spawn(async (cx) => { await this.loadTelegram(); cx.notify(); if (this.tg.settings?.token) this.checkTelegram(cx); });
      cx.timer.every(2000, (cx) => cx.spawn(async (cx) => {
        const changed = await this.loadTelegram();
        if (changed | (this.bridgeLog && await this.loadBridgeLog())) cx.notify();
      }));
      // Bridge Logs replace the Telegram section's content; the newest line is kept in view.
      this.bridgeLogScroll = ScrollHandle.new();
      // launchd's view every 5 s, but not while a Start or Stop is changing it.
      cx.spawn(async (cx) => { await this.loadService(); cx.notify(); });
      cx.timer.every(5000, (cx) => cx.spawn(async (cx) => { if (!this.tg.busy && await this.loadService()) cx.notify(); }));
    }
    if (!p?.role || p.role === "header") this.selfFocus = cx.focus_handle();
    if (p?.role === "logfilter") {
      if (p.field !== "date") {
        this.filterSearch = InputState.new({ placeholder: p.field === "branch" ? "Branch or tag" : p.field === "user" ? "Author" : "Path" });
        this.filterSearch.on("change", (_e, cx) => cx.notify());
        this.filterSearch.focus();
      }
      // Paths lists the repository's top level; a search finds any tracked file or folder below it.
      if (p.field === "paths") cx.spawn(async (cx) => {
        const root = gitState().root;
        try {
          const entries = await fs.readdir(root, { withFileTypes: true });
          this.pathEntries = entries.filter(e => e.name !== ".git")
            .map(e => ({ name: e.name, dir: typeof e.isDirectory === "function" ? e.isDirectory() : !!e.isDirectory }))
            .sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
        } catch { this.pathEntries = []; }
        cx.notify();
        const r = await exec("git", ["ls-files", "-z"], { cwd: root, timeout: 20000 }).catch(() => null);
        const files = (r?.code === 0 ? r.stdout.split("\0") : []).filter(Boolean);
        const dirs = new Set();
        for (const f of files) for (let i = f.indexOf("/"); i > 0; i = f.indexOf("/", i + 1)) dirs.add(f.slice(0, i));
        this.pathAll = [...[...dirs].map(name => ({ name, dir: true })), ...files.map(name => ({ name, dir: false }))]
          .sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
        cx.notify();
      });
    }
    if (p?.role === "worktrees") {
      this.wtSearch = InputState.new({ placeholder: "Search branch or path" });
      this.wtSearch.on("change", (_e, cx) => cx.notify());
      this.wtSearch.focus();
    }
    // Elapsed times on cards and limit reset times need a redraw now and then; nothing else does.
    if (!p?.role || p.role === "header") cx.timer.every(30000, (cx) => cx.notify());
    // Only the board copy reads the session files; the header and pane copies read its shared summary.
    if (!p?.role) {
      // A restart forgets running commands: drop their busy marks and queue.
      setShared(GIT_BUSY_KEY, {});
      setShared(GIT_JOBS_KEY, []);
      this.jobsStarted = new Set();
      this.treeFocus = cx.focus_handle();
      // The Files tree keeps its scroll here, not in the element: a click redraws the tree and must not move it.
      this.treeScroll = ScrollHandle.new();
      // Files: a file's commit list keeps the keyboard and its scroll here.
      this.historyFocus = cx.focus_handle();
      // Diffs: picked lines take ⌘C while the diff holds the keyboard.
      this.diffFocus = cx.focus_handle();
      this.historyScroll = ScrollHandle.new();
      this.refSearch = InputState.new({ placeholder: "Branch or tag" });
      this.refSearch.on("change", (_e, cx) => cx.notify());
      this.logSearch = InputState.new({ placeholder: "Text or hash" });
      this.logSearch.on("change", (_e, cx) => cx.notify());
      this.logScroll = VirtualListScrollHandle.new();
      const keys = copyKeys();
      cx.bind_keys([
        { keystroke: keys.relative, action: "corral-copy-relative", context: "CorralPaths" },
        { keystroke: keys.absolute, action: "corral-copy-absolute", context: "CorralPaths" },
        { keystroke: keys.copy, action: "corral-copy-lines", context: "CorralDiff" },
      ]);
      // Updates: at start and an hour after the last check, unless the person turned it off. The time
      // is the last check's, so it holds across reloads, and `herdr-app do corral.updates-due` can move it to see a
      // check happen. A check is one request to github.com, outside the API's 60 an hour.
      if (!checking()) {
        // The copy an update just installed says so.
        const done = updatesState().installing;
        if (done && done === VERSION) {
          setUpdates({ installing: null });
          notify({ title: `Corral ${VERSION} is installed`, level: "success" });
        }
        // Due: never checked, another VERSION than at the last check (an update, a reinstall), an hour
        // since it, 10 minutes after a failed one.
        let checkingNow = false;
        const due = (start) => {
          const u = updatesState();
          if (!u.auto || checkingNow) return false;
          const since = Date.now() - (u.checked_at ?? 0);
          return !u.checked_at || u.checked_for !== VERSION || since >= (u.error ? 600000 : UPDATE_EVERY_MS);
        };
        const auto = async (start, cx) => {
          if (due(start)) {
            checkingNow = true;
            try { await checkUpdates(); } finally { checkingNow = false; }
          } else if (start) announceUpdate();
          // "Install automatically": a found release goes in at once. Another copy installing it already
          // (the shared `installing`) is left to finish; a failed install waits for the next check.
          const u = updatesState();
          if (u.auto && u.install && updateReady() && !u.installing && !(await linkedTo())) {
            this.installRelease(cx, (this.autoUi ??= { busy: null, error: null }), u.latest);
          }
        };
        cx.spawn((cx) => auto(true, cx));
        // A look every 5 seconds is a clock read; GitHub is asked only when a check is due.
        cx.timer.every(5000, (cx) => { if (due(false)) cx.spawn((cx) => auto(false, cx)); });
      }
      // Saved projects from the Board layout this grew out of come along once.
      if (shared(PROJECTS_KEY) == null && shared("board.projects")) setShared(PROJECTS_KEY, shared("board.projects"));
      this.dir = `${home()}/.cache/corral/sessions`;
      this.pids = {};
      this.lookedUp = {};
      this.liveText = "";
      cx.spawn(async () => this.reload());
      cx.timer.every(RELOAD_MS, (cx) => { cx.spawn(async () => this.reload()); });
      // The sessions saved by the last run; the list is kept again from RESTORE_WAIT_MS on, after the restore.
      if (!checking()) {
        setShared(RESTORE_LAST_KEY, { agents: uniqueSessions(shared(RESTORE_KEY)?.agents) });
        cx.spawn(async (cx) => {
          // After a restart of the terminal server the saved agents are gone: say at once that they come back.
          const saved = shared(RESTORE_LAST_KEY)?.agents ?? [];
          const status = parseJson((await hc(["server", "status"]).catch(() => null))?.stdout);
          const uptime = status?.uptime_ms;
          const fresh = uptime != null && uptime <= RECOVERED_MS;
          // Once per run of the terminal server: a reload of the mod (an install, an update) must not restore again.
          const server = status?.pid ?? null;
          if (server != null && shared(RESTORE_DONE_KEY) === server) { this.restoreReady = true; return; }
          if (server != null) setShared(RESTORE_DONE_KEY, server);
          if (restoreAuto() && saved.length && fresh) {
            const n = new Set(saved.map(e => e.spaceFolder || e.folder)).size;
            notify({ title: "Restoring the last session…",
              body: `${saved.length} agent${saved.length === 1 ? "" : "s"} in ${n} project${n === 1 ? "" : "s"} start again.`,
              level: "info", timeout: 5000 });
          }
          // A fresh server ran no agent before: nothing to wait for but Herdr's panes. Else the running sessions
          // must show in the statusline data first, so that none starts twice.
          // Herdr asks about each space at the start of a fresh server; the restore waits a few seconds past that.
          if (fresh) { for (let i = 0; i < 100 && !panes().length; i++) await cx.sleep(50); if (RESTORE_FRESH_MS) await cx.sleep(RESTORE_FRESH_MS); }
          else await cx.sleep(RESTORE_WAIT_MS);
          if (restoreAuto()) {
            const used = new Set();
            const n = await restoreAgents(cx, shared(RESTORE_LAST_KEY)?.agents, used, fresh);
            const closed = await closeRecoveredShells(used);
            if (n || closed) notify({ title: `Restored ${n} agent${n === 1 ? "" : "s"}`,
              body: `Their sessions go on with claude --resume.${closed ? ` Closed ${closed} empty terminal${closed === 1 ? "" : "s"}.` : ""}`,
              level: "info", timeout: 6000 });
          }
          this.restoreReady = true;
        });
      }
      // Files and Changes: the tree, the open file and the diff follow the target agent's folder.
      this.folder = null;
      this.expanded = new Set();
      this.dirs = {};
      this.dirError = null;
      this.file = null;
      this.fileSeq = (this.fileSeq ?? 0) + 1;
      this.treeSel = null;
      this.changeSel = null;
      this.diff = null;
      this.gitAt = 0;
      cx.timer.every(SYNC_MS, (cx) => this.sync(cx));
    }
  }
  runGitJobs(cx) {
    for (const job of shared(GIT_JOBS_KEY) ?? []) {
      if (this.jobsStarted.has(job.id)) continue;
      this.jobsStarted.add(job.id);
      cx.spawn(async () => {
        const r = await gitBusy(job.name, job.label ?? "Working…", () => gitRun(job.root, job.args, job.done));
        // A dialog that asked for the job closes on success, or reads the error from the results.
        if (job.overlay && r.ok) closeOverlay(job.overlay);
        if (job.overlay) {
          const kept = Object.entries(shared(GIT_RESULTS_KEY) ?? {}).slice(-20);
          setShared(GIT_RESULTS_KEY, { ...Object.fromEntries(kept), [job.id]: r });
        }
        setShared(GIT_JOBS_KEY, (shared(GIT_JOBS_KEY) ?? []).filter(j => j.id !== job.id));
        this.jobsStarted.delete(job.id);
      });
    }
  }
  sync(cx) {
    this.runGitJobs(cx);
    // "Copied" on a card or a pane header ends here, for every copy of the mod.
    const copied = shared(COPIED_KEY);
    if (copied && !(Date.now() < copied.until)) setShared(COPIED_KEY, null);
    // A space opened in a new folder makes that folder a project.
    const known = new Set(projects().map(p => p.folder));
    const fresh = [...new Set(spaces().filter(s => s.folder && !s.machine && !known.has(s.folder)).map(s => s.folder))];
    if (fresh.length) setShared(PROJECTS_KEY, [...projects(), ...fresh.map(folder => ({ name: baseName(folder), folder }))]);
    // The Telegram bridge's /new offers the projects whose space is closed: it reads them from this file.
    const list = JSON.stringify(projects().map(p => ({ name: p.name, folder: p.folder })));
    if (list !== this.projectsFile && !checking()) {
      this.projectsFile = list;
      const dir = tgFiles().dir;
      fs.mkdir(dir, { recursive: true }).then(() => fs.writeFile(`${dir}/projects.json`, `${list}\n`)).catch(() => {});
    }
    const folder = viewFolder();
    if (folder !== this.folder) {
      this.folder = folder;
      this.expanded = new Set();
      this.dirs = {};
      this.dirError = null;
      this.file = null;
      this.history = null;
      this.fileSeq = (this.fileSeq ?? 0) + 1;
      this.treeSel = null;
      this.changeSel = null;
      this.diff = null;
      this.gitAt = 0;
      if (folder) this.loadDir(folder, cx);
      cx.notify();
    }
    // One git read at a time: a slow repository skips ticks instead of stacking them.
    if (Date.now() - this.gitAt >= GIT_MS && !this.gitBusy) {
      this.gitAt = Date.now();
      this.gitBusy = true;
      if (view() === "files" && folder) this.refreshDirs(cx);
      cx.spawn(async () => { try { await this.refreshGit(folder); } finally { this.gitBusy = false; } });
    }
    if (view() === "changes") this.loadDiff(cx);
    if (view() === "log") this.loadLog(cx);
    // Opening Log (or another repository in it) fetches all remotes once, as the fetch button does.
    const g = gitState();
    const logRoot = view() === "log" && g.folder === this.folder ? g.root : null;
    if (logRoot && this.logFetched !== logRoot) { this.logFetched = logRoot; this.fetchAll(logRoot, cx, true); }
    if (view() !== "log") this.logFetched = null;
    this.findNewAgents();
  }
  // A new agent whose folder is in a saved project (not the home folder) but runs in another space
  // gets moved to that project's space; any other new agent goes to the LOOSE_SPACE space.
  // Agents running when Corral starts stay where they are.
  findNewAgents() {
    const all = agents();
    if (!this.seenAgents) {
      this.seenAgents = new Set(all.map(a => a.address));
      return;
    }
    let rows = null;
    for (const a of all) {
      if (this.seenAgents.has(a.address)) continue;
      const folder = agentFolder(a);
      if (!folder) continue;
      this.seenAgents.add(a.address);
      const row = (rows ??= projectRows(all)).find(r => r.agents.some(x => x.address === a.address));
      const job = row && homeJob(a, row);
      if (job) queuePaneJob(job);
    }
  }
  // Herdr's divider keeps adding to the stored height past the top and the bottom, and a drag back
  // then waits until it is in range again: keep it in range. At the bottom the terminals fold as the
  // chevron folds them, and they open to DOCK_OPEN; a drag up from there opens them too.
  // The header block follows full screen: the room for the window buttons comes and goes with them.
  fitHeader() {
    const px = findNode(layout(), "board-header")?.size?.px;
    if (px !== undefined && px !== headerH()) run("layout.resize", { id: "board-header", px: headerH() });
  }
  clampDock() {
    const max = this.dockMax();
    const px = findWorkspace(layout())?.size?.px;
    if (!max || px == null || this.docking) return;
    const state = shared(DOCK_KEY) ?? {};
    if (state.collapsed) {
      if (px < DOCK_BAR) run("layout.resize", { id: "workspace", px: DOCK_BAR });
      else if (px > DOCK_BAR) {
        setShared(DOCK_KEY, { collapsed: false, height: state.height });
        if (px > max) run("layout.resize", { id: "workspace", px: max });
      }
    } else if (px <= DOCK_BAR) {
      run("layout.resize", { id: "workspace", px: DOCK_BAR });
      setShared(DOCK_KEY, { collapsed: true, height: DOCK_OPEN });
    } else if (px > max) run("layout.resize", { id: "workspace", px: max });
  }
  // Herdr shows the resize cursor a few pixels to each side of the board/workspace divider, over the
  // board and the bar. A press there must reach the divider: the board and the bar let it through.
  nearDivider(e) {
    const px = findWorkspace(layout())?.size?.px;
    if (px == null || !this.viewHeight) return false;
    return Math.abs(e.position.y - (this.viewHeight - px - 1)) <= DIVIDER_GRAB;
  }
  runPaneJobs(cx) {
    const job = (shared(PANE_JOBS_KEY) ?? [])[0];
    if (!job || this.paneJobBusy) return;
    this.paneJobBusy = true;
    cx.spawn(async (cx) => {
      try {
        if (job.kind === "detach") await this.detachTerminal(cx, job.terminal);
        if (job.kind === "merge") await this.mergeTabs(cx, job.space);
        if (job.kind === "split") await this.splitTab(cx, job.tab);
        if (job.kind === "home") await this.homeAgent(cx, job);
        if (job.kind === "restart") await this.restartAgent(cx, job);
      } finally {
        setShared(PANE_JOBS_KEY, (shared(PANE_JOBS_KEY) ?? []).filter(j => j.id !== job.id));
        this.paneJobBusy = false;
      }
    });
  }
  // Waits up to 2s for Herdr to show what a command did.
  async settle(cx, done) {
    for (let i = 0; i < 40 && !done(); i++) await cx.sleep(50);
    return done();
  }
  // Parks a terminal, then keeps it again: in a new tab, or right of the focused pane.
  async moveTerminal(cx, terminal, place, before) {
    run("terminal.park", { terminal });
    await this.settle(cx, () => !paneOf(terminal));
    before?.();
    // Selecting a space or a tab and focusing a pane land a moment later; keep goes where they point.
    if (before) await cx.sleep(150);
    run("terminal.keep", { terminal, place });
    if (await this.settle(cx, () => !!paneOf(terminal))) return true;
    notify({ title: "Couldn't move the terminal", body: `${terminal} runs without a pane. Run: herdr-app do terminal.keep '{"terminal":"${terminal}"}'`,
      level: "info", timeout: 15000 });
    return false;
  }
  // A terminal out of a shared tab into a tab of its own: in its project's space when one is open,
  // else in the space it was in. The shown tab stays shown. Herdr can't move a pane between spaces; a kept terminal goes to the shown one.
  async detachTerminal(cx, terminal) {
    const from = paneOf(terminal);
    if (!from) return;
    const row = projectRows(agents()).find(r => r.agents.some(a => a.address === terminal));
    const space = row?.space ?? spaceOfTab(from.tab);
    const back = this.shownPlace(terminal);
    if (await this.moveTerminal(cx, terminal, "tab", () => { if (space) run("space.select", { id: space.id }); })) back();
  }
  // Keep shows the new tab: this goes back to the tab and the pane that were shown.
  shownPlace(moving) {
    const shown = spaces().find(s => s.active);
    const tab = shown?.tabs.find(t => t.active);
    // A pane id goes with a moved terminal: note the terminal, and focus it again only where it still is.
    const focused = panes().find(p => p.focused && p.terminal && p.terminal !== moving)?.terminal;
    return () => {
      if (shown) run("space.select", { id: shown.id });
      if (tab) run("tab.select", { id: tab.id });
      const pane = focused && paneOf(focused);
      if (pane && pane.tab === tab?.id) run("pane.focus", { pane: pane.pane });
    };
  }
  // A new agent started outside its project's space goes to a tab there (or in LOOSE_SPACE). Without
  // that space it starts one: Herdr starts a space with a shell, which goes once the agent is in.
  async homeAgent(cx, { terminal, name, folder, loose }) {
    if (!paneOf(terminal)) return;
    const back = this.shownPlace(terminal);
    const find = () => spaces().find(s => (loose ? s.name === name : s.folder === folder) && !s.machine);
    let space = find();
    let shell = null;
    if (!space) {
      run("space.new", { name, folder });
      await this.settle(cx, () => !!find() && panes().some(p => find().tabs.some(t => t.id === p.tab)));
      space = find();
      if (!space) return back();
      shell = panes().find(p => space.tabs.some(t => t.id === p.tab))?.pane;
    }
    const ok = await this.moveTerminal(cx, terminal, "tab", () => run("space.select", { id: space.id }));
    if (ok && shell) run("pane.close", { pane: shell });
    back();
    if (ok) notify({ title: `Agent moved to ${name}`,
      body: `${loose ? "Its folder is in no saved project." : "It started outside its project's space."} Click to go to it.`,
      level: "info", timeout: 6000, action: { name: "agent.focus", args: { terminal } } });
  }
  // The new Claude starts right of the old one, in its folder; then the old pane closes and the new one takes its room.
  // An agent the views followed is followed in its new terminal.
  async restartAgent(cx, { terminal, sid }) {
    const from = paneOf(terminal);
    if (!from) return;
    const before = new Set(panes().map(p => p.pane));
    run("pane.split", { pane: from.pane, direction: "right", argv: sid ? ["claude", "--resume", sid] : ["claude"] });
    const fresh = () => panes().find(p => !before.has(p.pane) && p.tab === from.tab && p.terminal);
    if (!await this.settle(cx, () => !!fresh())) {
      notify({ title: "Couldn't restart the agent", body: "The new terminal did not open.", level: "info", timeout: 6000 });
      return;
    }
    const next = fresh();
    run("pane.close", { pane: from.pane });
    if (shared(TARGET_KEY)?.address === terminal) setShared(TARGET_KEY, { address: next.terminal, focus: next.terminal });
    run("pane.focus", { pane: next.pane });
  }
  // Every terminal of the space's other tabs, side by side to the right in its shown tab.
  async mergeTabs(cx, spaceId) {
    const space = spaces().find(s => s.id === spaceId);
    const target = space?.tabs.find(t => t.active) ?? space?.tabs[0];
    if (!target) return;
    const others = new Set(space.tabs.filter(t => t.id !== target.id).map(t => t.id));
    const moving = panes().filter(p => p.terminal && others.has(p.tab)).map(p => p.terminal);
    for (const terminal of moving) {
      const ok = await this.moveTerminal(cx, terminal, "right", () => {
        run("space.select", { id: space.id });
        run("tab.select", { id: target.id });
        const last = panes().filter(p => p.tab === target.id).at(-1);
        if (last) run("pane.focus", { pane: last.pane });
      });
      if (!ok) return;
    }
  }
  // Merge in reverse: every terminal of the tab but the first into a tab of its own in the same space.
  async splitTab(cx, tabId) {
    const space = spaceOfTab(tabId);
    if (!space) return;
    const back = this.shownPlace(null);
    const moving = panes().filter(p => p.tab === tabId && p.terminal).slice(1).map(p => p.terminal);
    for (const terminal of moving) {
      if (!await this.moveTerminal(cx, terminal, "tab", () => run("space.select", { id: space.id }))) break;
    }
    back();
  }
  dockMax() {
    return this.viewHeight ? Math.max(Math.floor(this.viewHeight - dockAbove()), DOCK_BAR) : null;
  }
  async refreshGit(folder) {
    const next = { folder, root: null, branch: "", files: [], worktrees: [], ignored: [] };
    if (folder) {
      const git = (args) => exec("git", args, { cwd: folder, timeout: 10000 });
      try {
        const top = await git(["rev-parse", "--show-toplevel"]);
        if (top.code === 0) {
          next.root = top.stdout.trim();
          // The reads don't depend on each other: run them at once, so a new agent's repo shows sooner.
          // Ignored: untracked paths only (a tracked file is part of the project), a wholly ignored folder once, as `dist/`.
          const [branch, worktrees, numstat, status, ignored] = await Promise.all([
            git(["branch", "--show-current"]), git(["worktree", "list", "--porcelain"]),
            git(["diff", "--numstat", "HEAD"]), git(["status", "--porcelain=v1", "--untracked-files=all"]),
            git(["ls-files", "-z", "--full-name", "--others", "--ignored", "--exclude-standard", "--directory"]),
          ]);
          next.branch = branch.stdout.trim();
          // Ignored files in tracked folders come one per file (`*.o` beside the sources): past IGNORED_MAX only the
          // folders are kept, so a build does not resend thousands of paths every tick.
          const all = ignored.code === 0 ? ignored.stdout.split("\0").filter(Boolean) : [];
          next.ignored = all.length > IGNORED_MAX ? all.filter(p => p.endsWith("/")).slice(0, IGNORED_MAX) : all;
          for (const block of worktrees.stdout.split("\n\n")) {
            const path = block.match(/^worktree (.+)$/m)?.[1];
            if (!path) continue;
            const branch = block.match(/^branch refs\/heads\/(.+)$/m)?.[1] ?? (block.includes("\ndetached") ? "detached" : "");
            next.worktrees.push({ path, branch });
          }
          const counts = numstatCounts(numstat.stdout);
          for (const line of status.stdout.split("\n")) {
            if (line.length < 4) continue;
            const xy = line.slice(0, 2);
            const path = line.slice(3).split(" -> ").pop().replace(/^"(.*)"$/, "$1");
            const untracked = xy === "??";
            const mark = untracked || xy.includes("A") ? "A" : xy.includes("D") ? "D" : "M";
            let n = counts[path] ?? { add: 0, del: 0 };
            // A new file's line count is read once and kept, not on every 4-second refresh.
            if (untracked) {
              const at = `${next.root}/${path}`;
              this.newLines ??= new Map();
              if (!this.newLines.has(at)) this.newLines.set(at, await newFileCount(at));
              n = this.newLines.get(at);
            }
            next.files.push({ path, mark, untracked, ...n });
          }
        }
      } catch { /* git missing or the folder is gone */ }
    }
    // A late answer for a folder no longer shown must not replace the current one.
    if (folder !== viewFolder()) return;
    if (this.newLines?.size > 2000) this.newLines.clear();
    if (JSON.stringify(next) !== JSON.stringify(gitState())) setShared(GIT_KEY, next);
  }
  loadDir(path, cx) {
    if (this.dirs[path]) return;
    this.dirs[path] = [];
    cx.spawn(async (cx) => {
      this.dirs[path] = await this.readDir(path);
      cx.notify();
    });
  }
  // Files: the shown folders read again, so files made or removed since show up. Only a changed folder redraws.
  refreshDirs(cx) {
    const shown = Object.keys(this.dirs).filter(p => p === this.folder || this.expanded.has(p));
    cx.spawn(async (cx) => {
      let changed = false;
      for (const path of shown) {
        const list = await this.readDir(path);
        if (!this.dirs[path] || JSON.stringify(list) === JSON.stringify(this.dirs[path])) continue;
        this.dirs[path] = list;
        changed = true;
      }
      if (changed) cx.notify();
    });
  }
  async readDir(path) {
    {
      let list = null;
      try {
        const entries = await fs.readdir(path, { withFileTypes: true });
        list = entries.map(e => ({ name: e.name, dir: typeof e.isDirectory === "function" ? e.isDirectory() : !!e.isDirectory }));
      } catch (err) { this.dirError = String(err); }
      // Fallback: `ls -p` marks folders with a trailing slash.
      if (!list?.length) {
        try {
          const r = await exec("ls", ["-1Ap", path], { timeout: 10000 });
          if (r.code === 0) list = r.stdout.split("\n").filter(Boolean).map(n => ({ name: n.replace(/\/$/, ""), dir: n.endsWith("/") }));
          else this.dirError = r.stderr.trim() || `ls exited with ${r.code}`;
        } catch (err) { this.dirError = String(err); }
      }
      return (list ?? []).sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
    }
  }
  toggleDir(path, cx) {
    if (this.expanded.has(path)) this.expanded.delete(path);
    else { this.expanded.add(path); this.loadDir(path, cx); }
    cx.notify();
  }
  // `asText`: an SVG's text instead of its picture.
  openFile(path, cx, asText = false) {
    this.treeSel = path;
    if (this.history?.path !== path) this.history = null;
    this.editor?.release();
    this.editor = null;
    // Each open has its own number: a late read of an earlier open (the same file as text or as a picture) is dropped.
    const seq = this.fileSeq = (this.fileSeq ?? 0) + 1;
    const ext = asText ? null : imageExt(path);
    if (ext) return this.openImage(path, ext, seq, cx);
    // Created here, in the click: editor state can't be made during render.
    this.editor = newEditor(path);
    this.file = { path, lines: null, note: "Loading…" };
    cx.notify();
    cx.spawn(async (cx) => {
      // The reader refuses bytes that are not UTF-8: that is a binary file, not a read that never ends.
      const text = await readTextFile(path).catch(() => "\u0000");
      if (this.fileSeq !== seq) return;
      if (text == null) this.file = { path, lines: null, note: "Can't show this file: it is gone or over 1 MiB." };
      else if (text.includes("\u0000")) this.file = { path, lines: null, note: "Binary file." };
      else {
        const lines = text.split("\n");
        if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
        this.file = { path, lines, size: text.length };
        this.editor.set_value(text);
      }
      cx.notify();
    });
  }
  // A picture: the size from the file's own header, so a broken one says so instead of showing nothing.
  openImage(path, ext, seq, cx) {
    this.file = { path, lines: null, note: "Loading…" };
    cx.notify();
    cx.spawn(async (cx) => {
      let next;
      try {
        const st = await exec("stat", ["-f", "%z", path], { timeout: 10000 });
        const size = Number(st.stdout.trim());
        if (st.code !== 0) next = { note: "Can't show this file: it is gone." };
        else if (size > IMAGE_MAX) next = { note: "Image is over 20 MiB.", size };
        else {
          const bytes = await fs.readFile(path);
          const dims = imageSize(bytes, ext);
          next = dims || ext === "svg" ? { image: { ext, ...dims, src: await previewCopy(bytes, ext, `file-${seq}`, this.previews()) }, size: bytes.length }
            : { note: "Can't show this image.", size: bytes.length };
        }
      } catch { next = { note: "Can't show this image." }; }
      if (this.fileSeq !== seq) return;
      this.file = { path, lines: null, ...next };
      cx.notify();
    });
  }
  // Files: open a changed file and expand the folders above it.
  revealFile(path, cx) {
    if (this.folder && path.startsWith(this.folder + "/")) {
      let dir = this.folder;
      for (const part of path.slice(this.folder.length + 1).split("/").slice(0, -1)) {
        dir = `${dir}/${part}`;
        this.expanded.add(dir);
        this.loadDir(dir, cx);
      }
    }
    this.openFile(path, cx);
    setShared(VIEW_KEY, "files");
  }
  loadDiff(cx) {
    const g = gitState();
    const sel = g.files.find(f => f.path === this.changeSel) ?? g.files[0];
    if (!sel || !g.root) { this.diff = null; return; }
    const key = `${g.root}|${JSON.stringify(sel)}`;
    if (this.diff?.key === key) return;
    // The same file keeps its old diff on screen until the new one is read.
    const was = this.diff?.path === sel.path ? this.diff : {};
    this.diff = { key, path: sel.path, lines: was.lines ?? null, sides: was.sides ?? null, note: was.note ?? null };
    cx.spawn(async (cx) => {
      let next;
      // A failure says so: a read that throws must not leave "Loading…" for ever.
      try {
        const abs = `${g.root}/${sel.path}`;
        if (sel.bin) {
          next = { sides: await this.loadSides(g.root, sel.path, sel.mark === "A" ? null : { blob: `HEAD:${sel.path}` },
            sel.mark === "D" ? null : { file: abs }) };
        } else if (sel.untracked) {
          const text = await readTextFile(abs).catch(() => null);
          next = text == null ? { note: "Can't show this file: it is gone or over 1 MiB." }
            : { lines: text.split("\n").map((t, i) => ({ kind: "add", old: "", now: i + 1, text: t })) };
        } else {
          const r = await exec("git", ["diff", "HEAD", "--", sel.path], { cwd: g.root, timeout: 10000 }).catch(() => null);
          next = { lines: parseDiff(r?.stdout ?? "") };
        }
      } catch { next = { note: "Can't show this diff." }; }
      if (this.diff?.key === key) { Object.assign(this.diff, { lines: null, sides: null, note: null }, next); cx.notify(); }
    });
  }
  // The two sides of a binary file's diff: `old` and `now` say where each one's bytes are, null for an added or a deleted file.
  async loadSides(root, path, old, now) {
    const ext = imageExt(path);
    const tag = this.sidesSeq = (this.sidesSeq ?? 0) + 1;
    const keep = this.previews();
    const before = old && await binarySide(root, old, ext, `${tag}-old`, keep);
    const after = now && await binarySide(root, now, ext, `${tag}-new`, [...keep, before?.image?.src].filter(Boolean));
    return { image: !!ext, old: before, now: after };
  }
  // The picture copies the panel still shows: a new copy leaves them in the cache.
  previews() {
    const sides = (s) => s ? [s.old?.image?.src, s.now?.image?.src] : [];
    return [this.file?.image?.src, ...sides(this.diff?.sides), ...sides(this.commitFile?.sides)].filter(Boolean);
  }
  async reload() {
    // A read that never came back must not stop the updates for good.
    if (this.loading && Date.now() - this.loadingAt < 20000) return;
    this.loading = true;
    this.loadingAt = Date.now();
    try {
      let names = [];
      try { names = (await fs.readdir(this.dir)).filter(n => n.endsWith(".json")); } catch { names = []; }
      const byPid = {};
      for (const n of names) {
        try {
          const d = JSON.parse(await readTextFile(`${this.dir}/${n}`) ?? "");
          if (d?.herdr_claude_pid) byPid[d.herdr_claude_pid] = d;
        } catch { /* a file being replaced */ }
      }
      // A session file is keyed by the claude pid; hc knows each agent terminal's foreground pid.
      const now = Date.now();
      // Looked up again every PID_RETRY_MS even when found: a claude restarted in the same terminal has a new pid,
      // while the old session file stays until it goes stale.
      for (const a of agents()) {
        if (now - (this.lookedUp[a.address] ?? 0) < PID_RETRY_MS) continue;
        this.lookedUp[a.address] = now;
        try {
          const r = await hc(["get", a.address, "--json"]);
          this.pids[a.address] = JSON.parse(r.stdout).foreground?.pid;
        } catch { /* terminal gone */ }
      }
      // Terminals that are gone take their entries with them.
      const live = new Set(agents().map(a => a.address));
      for (const map of [this.pids, this.lookedUp, this.observed]) {
        for (const k of Object.keys(map)) if (!live.has(k)) delete map[k];
      }
      const sessions = {};
      for (const a of agents()) {
        const d = byPid[this.pids[a.address]];
        if (d) sessions[a.address] = summarize(d);
      }
      // A new session has no rate limits until its first reply; take the newest one that has them.
      const latest = Object.values(byPid).filter(d => d.rate_limits)
        .sort((x, y) => (y.herdr_written_at ?? 0) - (x.herdr_written_at ?? 0))[0];
      const next = { sessions, limits: latest ? limitsOf(latest.rate_limits) : [] };
      if (this.restoreReady) this.keepSessions(sessions, now);
      const text = JSON.stringify(next);
      if (text !== this.liveText) {
        this.liveText = text;
        setShared(LIVE_KEY, next);
      }
    } finally {
      this.loading = false;
    }
  }
  // The restore list: the Claude sessions running now, and for RESTORE_GONE_MS the ones that ended.
  keepSessions(sessions, now) {
    const saved = shared(RESTORE_KEY)?.agents ?? [];
    let running = agents().filter(a => sessions[a.address]?.sid).map(a => {
      const space = spaces().find(s => s.id === a.space);
      return { sid: sessions[a.address].sid, folder: sessions[a.address].folder, space: space?.name ?? "", spaceFolder: space?.folder ?? "",
        terminal: a.address };
    });
    // One entry per session, even when two terminals run it.
    const sids = new Set();
    running = running.filter(e => !sids.has(e.sid) && sids.add(e.sid));
    const ended = saved.filter((e, i) => !sids.has(e.sid) && saved.findIndex(x => x.sid === e.sid) === i).map(e => e.gone ? e : { ...e, gone: now }).filter(e => now - e.gone < RESTORE_GONE_MS);
    const next = { agents: [...running, ...ended] };
    if (JSON.stringify(next) !== JSON.stringify(shared(RESTORE_KEY))) setShared(RESTORE_KEY, next);
  }
  // Drag and drop inside this copy's block: a press arms it, a 5px move starts it, the release drops it.
  // Herdr gives mods no drag events across blocks, so drop zones are drawn in the block itself.
  startDrag(item, e) {
    this.drag = { ...item, x0: e.position.x, y0: e.position.y, moved: false };
    this.dropTarget = null;
    this.suppressClick = false;
  }
  moveDrag(e, cx) {
    const d = this.drag;
    if (!d || d.moved) return;
    if (Math.abs(e.position.x - d.x0) + Math.abs(e.position.y - d.y0) > 5) {
      d.moved = true;
      cx.notify();
    }
  }
  cancelDrag(cx) {
    if (!this.drag) return;
    this.drag = null;
    this.dropTarget = null;
    cx.notify();
  }
  endDrag(cx, active) {
    const d = this.drag;
    const target = this.dropTarget;
    this.drag = null;
    this.dropTarget = null;
    if (!d?.moved) return;
    this.suppressClick = true;
    if (target === "right" || target === "down") {
      // Show the terminal beside the active pane: take it out of its pane, then give it one here.
      run("terminal.park", { terminal: d.terminal });
      run("terminal.keep", { terminal: d.terminal, place: target });
    } else if (target?.startsWith("tab:") && d.tab) {
      const index = (active?.tabs ?? []).findIndex(t => t.id === target.slice(4));
      if (index >= 0 && target.slice(4) !== d.tab) run("tab.move", { id: d.tab, index: index + 1 });
    }
    cx.notify();
  }
  clickAllowed() {
    if (this.drag?.moved || this.suppressClick) { this.suppressClick = false; return false; }
    return true;
  }
  hoverTarget(key) {
    return (hovered, cx) => {
      if (!this.drag?.moved) return;
      if (hovered) this.dropTarget = key;
      else if (this.dropTarget === key) this.dropTarget = null;
      cx.notify();
    };
  }
  dropZones(C, title) {
    const zone = (key, label, file) => h_flex().id(`drop-${key}`).h(30).px(12).gap(7).items_center().rounded(6).flex_none()
      .border(1).border_dashed().border_color(this.dropTarget === key ? C.accent : C.input)
      .bg(this.dropTarget === key ? wash(C.accent, C) : C.bg).text_size(12)
      .text_color(this.dropTarget === key ? C.accent : C.muted).on_hover(this.hoverTarget(key))
      .child(svg(`mods/${MOD}/icons/${file}.svg`).size(14)).child(label);
    return h_flex().gap(8).items_center().flex_none()
      .when(!!title, el => el.child(div().text_size(11).text_color(C.muted).child(title)))
      .child(zone("right", "Right", "split-right"))
      .child(zone("down", "Below", "split-down"));
  }
  closeSession(a, info, cx) {
    // An agent that has not started work closes at once; one with context asks first.
    if (!info || !info.tokens) {
      run("pane.close", { pane: a.pane });
    } else {
      this.confirming = a.address;
      cx.notify();
    }
  }
  card(C, a, state, info) {
    const old = this.observed[a.address];
    if (!old || old.status !== a.status) this.observed[a.address] = { status: a.status, at: Date.now() };
    const mins = Math.floor((Date.now() - this.observed[a.address].at) / 60000);
    const elapsed = mins ? `${mins}m` : "<1m";
    const confirming = this.confirming === a.address;
    // An agent in a worktree inside a project (or started from one) shows that project.
    const root = info && (projectRoot(info.folder) ?? projectRoot(info.origin) ?? projectRoot(worktreeHome(info.folder)));
    const project = root && projects().find(p => p.folder === root);
    // The card of the agent shown in the workspace below stands out.
    const border = confirming ? C.danger : a.focused ? C.accent : C.line;
    return v_flex().id(`agent-${a.address}`).w_full().flex_none().px(12).py(10).gap(8).rounded(8)
      .bg(a.focused ? C.bar : C.card).border(1).border_color(border).cursor_pointer()
      .hover(s => s.border_color(confirming ? C.danger : a.focused ? C.accent : state.color))
      .on_click(() => run("agent.focus", { terminal: a.address }))
      .child(h_flex().gap(8).items_center()
        .child(icon(C, a.program, 15))
        // The effort in brackets after the model, as in the status line; on a narrow card it is cut first.
        .child(h_flex().min_w(0).gap(4).items_center().text_size(12)
          .child(div().font_semibold().text_color(C.ink).flex_none().child(info?.model || a.program.name))
          .when(!!info?.model && !!info?.effort, el => el.child(div().min_w(0).truncate().text_color(C.muted).child(`(${info.effort})`))))
        .child(info?.sid
          ? sidButton(C, `sid-${a.address}`, info.sid, `card:${a.address}`)
          : div().id(`sid-${a.address}`).flex_none().px(4).py(1).font_family("Geist Mono").text_size(11).text_color(C.muted).child(a.address))
        .child(div().flex_1())
        .child(iconButton(C, `restart-${a.address}`, "Restart Claude in the same session", "restart", () => restartAgent(a.address)))
        .child(xButton(C, `close-${a.address}`, "Close session", (_e, cx) => this.closeSession(a, info, cx))))
      .child(div().text_size(13).font_medium().text_color(C.ink).truncate().child(info?.title || a.tab_name))
      .when(confirming, el => el.child(h_flex().gap(8).items_center().px(8).py(6).rounded(6).bg(wash(C.danger, C))
        .child(div().flex_1().text_size(12).text_color(C.ink).child("End this session?"))
        .child(chip(C, `cancel-${a.address}`, "Cancel", false, (_e, cx) => { cx.stop_propagation(); this.confirming = null; cx.notify(); }))
        .child(h_flex().id(`confirm-${a.address}`).h(28).px(11).items_center().rounded(6).bg(C.danger).cursor_pointer()
          .text_size(11).font_semibold().text_color(C.card).child("Close")
          .on_click((_e, cx) => { cx.stop_propagation(); this.confirming = null; run("pane.close", { pane: a.pane }); }))))
      .child(info
        ? h_flex().gap(8).items_center()
          .child(div().text_size(11).text_color(C.muted).child("Context"))
          .child(div().flex_1().h(5).rounded(5).bg(C.selected).overflow_hidden()
            .child(div().h(5).rounded(5).w(`${Math.min(100, info.ctx)}%`).bg(ctxColor(C, info.ctx))))
          .child(div().font_family("Geist Mono").text_size(11).text_color(ctxColor(C, info.ctx))
            .child(`${info.ctx}% (${kTokens(info.tokens)})`))
        : div().text_size(11).text_color(C.muted).child("No session data yet. It appears after the first reply."))
      .child(h_flex().gap(8).items_center().text_size(11).text_color(C.muted)
        .child(project
          ? h_flex().flex_1().min_w(0).gap(5).items_center().text_color(C.ink).font_medium().tooltip(tilde(info.folder))
            .child(div().size(7).rounded(2).bg(C.accent).flex_none()).child(div().truncate().child(project.name))
          : div().flex_1().min_w(0).truncate().font_family("Geist Mono").tooltip(info ? tilde(info.folder) : "")
            .child(info ? tilde(info.origin || worktreeHome(info.folder) || info.folder) : a.space_name))
        .when(!!info, el => el.child(div().font_family("Geist Mono").text_color(C.ink).child(`$${info.cost.toFixed(2)}`)))
        .child(div().flex_none().child(`· ${elapsed}`)));
  }
  header(C, active, list) {
    const f = filter();
    // The projects with agents, worked out once for the chips and the count below.
    const withAgents = agentProjects();
    const projectLabel = this.projectFilterLabel(withAgents);
    const limits = live().limits;
    const plan = limits.filter(l => !l.group);
    const groups = [...new Set(limits.filter(l => l.group).map(l => l.group))];
    const v = view();
    // Fixed rows from the top: switching views must not move the header.
    return v_flex().size_full().bg(C.bar).px(24).pt(19 + headerTop()).gap(12)
      .child(h_flex().items_center().gap(12)
        .child(this.viewSwitch(C))
        .child(vbar(C, 22))
        .when(v !== "board", el => el.child(this.projectPicker(C)).child(this.agentPicker(C)))
        .when(v === "board", el => el.child(h_flex().id("space-picker").h(34).pl(12).pr(10).gap(8).items_center().rounded(7).flex_none()
          .bg(C.bg).border(1).border_color(C.line).cursor_pointer().hover(s => s.border_color(C.input))
          .on_click(() => openDropdown({ mod: MOD, props: { role: "spaces" }, kind: "popup", width: 460,
            height: projectsPopupHeight(), at: { x: PICKER_X, y: spacesY() } }))
          .child(dot(C.accent, 8))
          .child(div().text_size(14).font_semibold().text_color(C.ink).child(active?.name ?? "No space"))
          .child(div().text_size(11).text_color(C.muted).child("▾"))))
        .child(div().flex_1())
        .when(plan.length > 0, el => el.child(limitPill(C, plan, "", C.ink, C.line)))
        .children(groups.map(g => limitPill(C, limits.filter(l => l.group === g),
          g[0].toUpperCase() + g.slice(1), C.fable, wash(C.fable, C))))
        .child(this.gearButton(C)))
      .when(v === "board", el => el.child(h_flex().gap(8).items_center()
        // While Follow project is on, the project filter is off: it names the followed project and does not open.
        .child(f.follow
          ? h_flex().id("chip-projects").h(28).px(11).gap(7).items_center().rounded(6).flex_none().bg(C.card).border(1)
            .border_color(C.line).text_size(11).text_color(C.dim).opacity(0.6)
            .tooltip("Follow project is on: the board shows the project picked at the top")
            .child((followedProject(active)?.name ?? active?.name ?? "No project") + "  ▾")
          : chip(C, "chip-projects", projectLabel + "  ▾", !!f.projects,
            () => openDropdown({ mod: MOD, props: { role: "projectfilter" }, kind: "popup", width: 380,
              height: checkListHeight(withAgents.length), at: { x: 24, y: row2Y() } })))
        .child(chip(C, "chip-follow", "Follow project", !!f.follow, () => setFilter({ follow: !f.follow }))
          .tooltip(f.follow ? "Show the agents of every project again" : "Show only the agents of the project picked at the top"))
        .child(div().flex_1())
        .child(h_flex().gap(6).items_center().flex_none().text_size(11).text_color(C.muted)
          .child(dot(theme().done, 6)).child(`${list.length} agents across ${withAgents.length} projects`))
        .child(this.tabButtons(C, active))
        .child(h_flex().id("new-agent").h(28).px(12).gap(6).items_center().rounded(6).flex_none().bg(C.accent).cursor_pointer()
          .text_size(12).font_semibold().text_color(C.card).hover(s => s.opacity(0.82))
          .tooltip("Start Claude to the right of the active terminal")
          .on_click(() => this.newAgent(active))
          .child("+ Agent"))))
      .when(v === "files", el => el.child(this.filesBar(C)))
      .when(v === "changes", el => el.child(this.changesBar(C)))
      .when(v === "log", el => el.child(this.logBar(C)));
  }
  // The gear right of the limit pills, as tall as they are; a dot when a section wants the person.
  gearButton(C) {
    const flagged = SECTIONS.some(s => s.badge());
    return div().id("settings").size(34).flex().flex_none().items_center().justify_center().relative().rounded(7)
      .bg(C.bg).border(1).border_color(C.line).text_color(C.muted).cursor_pointer()
      .hover(s => s.border_color(C.input).text_color(C.ink)).tooltip("Corral settings")
      .on_click(() => openSettings())
      .child(svg(`mods/${MOD}/icons/settings.svg`).size(16))
      .when(flagged, el => el.child(div().absolute().top(5).right(5).child(dot(theme().blocked, 8))));
  }
  // The settings dialog: sections on the left, the chosen one on the right. Each section saves as it changes.
  settingsDialog(C) {
    const { overlay } = props();
    const current = SECTIONS.find(s => s.id === settingsState().section) ?? SECTIONS[0];
    const log = current.id === "telegram" && !!this.bridgeLog;
    const back = h_flex().id("bridge-log-back").size(26).mr(8).flex_none().items_center().justify_center().rounded(5)
      .text_size(16).text_color(C.muted).cursor_pointer().hover(st => st.bg(C.selected).text_color(C.ink)).tooltip("Back to Telegram")
      .on_click((_e, cx) => { this.bridgeLog = null; cx.notify(); }).child("←");
    return h_flex().size_full().bg(C.bg).text_color(C.ink)
      .child(v_flex().w(180).h_full().flex_none().p(10).gap(2).bg(C.bar)
        .child(div().px(10).pt(6).pb(10).text_size(14).font_semibold().child("Corral settings"))
        .children(SECTIONS.map(s => h_flex().id(`section-${s.id}`).h(32).px(10).gap(8).items_center().rounded(6)
          .text_size(13).cursor_pointer().when(s === current, el => el.bg(C.selected))
          .text_color(s === current ? C.ink : C.muted).hover(st => st.bg(C.selected))
          .on_click(() => { this.bridgeLog = null; setSettings({ section: s.id }); })
          .child(div().flex_1().child(s.title))
          .when(s.badge(), el => el.child(dot(theme().blocked, 8))))))
      .child(div().w(1).h_full().flex_none().bg(C.line))
      .child(v_flex().flex_1().min_w(0).h_full()
        .child(h_flex().h(52).flex_none().px(20).items_center().border_b(1).border_color(C.line)
          .when(log, el => el.child(back))
          .child(div().flex_1().text_size(15).font_semibold().child(log ? "Bridge Logs" : current.title))
          .child(xButton(C, "settings-close", "Close (Esc)", () => closeOverlay(overlay), 30, 20)))
        .when(!log, el => el.child(v_flex().id("settings-body").flex_1().min_h(0).overflow_y_scrollbar().p(20).gap(14)
          .child(this[current.render](C))))
        .when(log, el => el.child(this.bridgeLogView(C))));
  }
  // The bridge's log in the dialog: the last lines of telegram.log, followed every 2 seconds.
  openBridgeLog(cx) {
    this.bridgeLog = { lines: [], text: null };
    cx.notify();
    cx.spawn(async (cx) => { await this.loadBridgeLog(); cx.notify(); });
  }
  async loadBridgeLog() {
    const text = await readTextFile(tgFiles().log).catch(() => null);
    const log = this.bridgeLog;
    if (!log || text === log.text) return false;
    log.text = text;
    // "2026-11-16T17:03:20.574Z message": the time in local date and hh:mm:ss.
    log.lines = (text ?? "").split("\n").filter(Boolean).slice(-500).map(l => {
      const m = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) (.*)$/.exec(l);
      const at = m && new Date(m[1]);
      return at ? `${at.toLocaleDateString()} ${pad2(at.getHours())}:${pad2(at.getMinutes())}:${pad2(at.getSeconds())}  ${m[2]}` : l;
    });
    // The end mark after the text: revealing it keeps the newest line in view.
    if (log.lines.length) this.bridgeLogScroll.scroll_to_item(1);
    return true;
  }
  // The log as one selectable text, so a part of it can be selected and copied; Copy in the header takes all of it.
  bridgeLogView(C) {
    const { lines, text } = this.bridgeLog;
    const html = `<pre>${lines.join("\n").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</pre>`;
    // Copy floats in the block's top right corner, over the text.
    return div().relative().flex_1().min_h(0)
      .child(v_flex().id("bridge-log").size_full().overflow_y_scrollbar().track_scroll(this.bridgeLogScroll).pl(20).pr(56).py(12)
        .text_size(11).text_color(C.ink)
        .when(!lines.length, el => el.child(div().text_color(C.muted).child(text === null ? "No log yet: the bridge has not run." : "The log is empty.")))
        .when(!!lines.length, el => el.child(TextView.html("bridge-log-text", html).selectable(true)).child(div().h(1))))
      .when(!!lines.length, el => el.child(div().absolute().top(10).right(18).child(this.bridgeLogCopy(C))));
  }
  // Copy: the button turns into a green "Copied" for 3 seconds.
  bridgeLogCopy(C) {
    const log = this.bridgeLog;
    if (log.copied) return div().h(28).px(8).flex().flex_none().items_center().rounded(6).bg(C.card).border(1).border_color(C.line)
      .text_size(12).font_semibold().text_color(theme().done).child("Copied");
    return div().id("bridge-log-copy").size(28).flex().flex_none().items_center().justify_center().rounded(6)
      .bg(C.card).border(1).border_color(C.line)
      .text_color(C.muted).cursor_pointer().hover(s => s.bg(C.selected).text_color(C.ink)).tooltip("Copy the log")
      .on_click((_e, cx) => {
        cx.stop_propagation();
        cx.write_to_clipboard(log.lines.join("\n"));
        log.copied = true;
        cx.notify();
        cx.spawn(async (cx) => { await cx.sleep(3000); log.copied = false; cx.notify(); });
      })
      .child(svg(`mods/${MOD}/icons/copy.svg`).size(15));
  }
  // telegram.json and telegram-state.json as text and parsed; true when either changed.
  async loadTelegram() {
    const f = tgFiles();
    const [text, stateText, bridge] = await Promise.all([readTextFile(f.settings).catch(() => null),
      readTextFile(f.state).catch(() => null), readTextFile(f.bridge).catch(() => null)]);
    const changed = !this.tg.loaded || text !== this.tg.text || stateText !== this.tg.stateText || !!bridge !== this.tg.bridge;
    Object.assign(this.tg, { loaded: true, text, stateText, settings: parseJson(text), state: parseJson(stateText), bridge: !!bridge });
    return changed;
  }
  // Writes telegram.json with `change` on top of what is there, readable by its owner only.
  // writeTextFile refuses if the file changed since it was read: then the section reloads and says so.
  async saveTelegram(change) {
    const f = tgFiles();
    const next = JSON.stringify({ ...(this.tg.settings ?? {}), ...change }, null, 2) + "\n";
    // The folder is the owner's only, so the token is never readable by others, not even before the chmod.
    await fs.mkdir(f.dir, { recursive: true }).catch(() => {});
    await exec("chmod", ["700", f.dir]).catch(() => {});
    await writeTextFile(f.settings, next, this.tg.text ?? null);
    await exec("chmod", ["600", f.settings]).catch(() => {});
    Object.assign(this.tg, { text: next, settings: parseJson(next) });
  }
  // One wizard action at a time; its error stays under the steps until the next action. The work runs in a task
  // of its own: a click's cx does not redraw after an await, and the dialog would show "Turning off…" for good.
  tgAction(cx, label, work) {
    if (this.tg.busy) return;
    Object.assign(this.tg, { busy: label, error: null });
    cx.notify();
    cx.spawn(async (cx) => {
      try { await work(cx); } catch (err) {
        this.tg.error = String(err?.message ?? err);
        await this.loadTelegram();
      }
      this.tg.busy = null;
      cx.notify();
    });
  }
  checkTelegram(cx) {
    return this.tgAction(cx, "Checking…", async () => {
      // The root topic is the first topic now; a topic picked by an earlier build goes back to it.
      if (this.tg.settings?.root_topic_id != null) {
        await this.saveTelegram({ root_topic_id: undefined, root_topic_name: undefined });
        await this.loadService();
        await this.restartIfRunning();
      }
      const r = await bridgeJson(["--check", "--json"]);
      this.tg.check = r;
      if (r.error) throw new Error(r.error);
    });
  }
  // A new token is saved only if Telegram takes it; otherwise the file goes back to what it was.
  saveToken(cx) {
    const token = this.tokenInput.value().trim();
    if (!token) return;
    return this.tgAction(cx, "Checking the token…", async () => {
      const before = this.tg.text;
      await this.saveTelegram({ token });
      const r = await bridgeJson(["--check", "--json"]);
      // Back to the old file only when the token itself is wrong: refused by Telegram or not a token at all.
      // When Telegram does not answer, the token stays and Check can run again.
      const wrong = (r.errors ?? []).some(e => /rejected|must be a bot token/.test(e));
      if (!r.bot && !wrong) {
        this.tg.check = r;
        this.tokenInput.set_value("");
        throw new Error(`${(r.errors ?? []).join("; ") || r.error} The token is saved.`);
      }
      if (!r.bot) {
        const f = tgFiles();
        if (before == null) await fs.unlink(f.settings).catch(() => {});
        else await writeTextFile(f.settings, before, this.tg.text);
        await this.loadTelegram();
        throw new Error((r.errors ?? []).join("; ") || r.error || "Telegram did not take the token");
      }
      this.tg.check = r;
      this.tg.editToken = false; await this.restartIfRunning();
      this.tokenInput.set_value("");
    });
  }
  telegramSection(C) {
    const t = this.tg;
    if (!t?.loaded) return div().text_size(12).text_color(C.muted).child("Loading…");
    const s = t.settings ?? {};
    // A file set up by hand before the toggle existed counts as on.
    const on = s.enabled ?? !!(s.token && s.chat_id);
    const act = (label, work) => (_e, cx) => this.tgAction(cx, label, work);
    // A button, not a checkbox: it starts and stops processes. While any of that runs, it is off.
    const switching = t.busy === "Turning on…" || t.busy === "Turning off…";
    // Off: only the button and what it does. On: the button, the file actions, then the settings.
    const head = h_flex().gap(8).items_center()
      .child(t.busy
        ? h_flex().id("tg-enabled").h(26).px(10).flex_none().items_center().rounded(5).text_size(12).font_semibold()
          .bg(C.selected).text_color(C.dim).child(switching ? t.busy : on ? "Turn off" : "Turn on")
        : smallButton(C, "tg-enabled", on ? "Turn off" : "Turn on",
          act(on ? "Turning off…" : "Turning on…", () => this.setTelegramEnabled(!on)), on ? null : C.accent))
      .child(div().flex_1())
      .when(on, el => el.child(smallButton(C, "tg-import", "Import", act("Importing…", () => this.importTelegram()))))
      .when(on && !!t.text, el => el
        .child(smallButton(C, "tg-export", "Export", act("Exporting…", () => this.exportTelegram())))
        .child(t.confirmClear
          ? smallButton(C, "tg-clear-yes", "Clear: sure?", act("Clearing…", () => this.clearTelegram()), C.danger)
          : smallButton(C, "tg-clear", "Clear all", (_e, cx) => { t.confirmClear = true; cx.notify(); })));
    const foot = (el) => el
      .when(!!t.busy, el => el.child(div().text_size(12).text_color(C.muted).child(t.busy)))
      .when(!!t.error, el => el.child(div().text_size(12).text_color(C.danger).child(t.error)));
    if (!on) return foot(v_flex().gap(10).child(head)
      .child(div().text_size(12).text_color(C.muted).child("A topic per agent in a Telegram group: statuses, replies, questions; you answer from your phone.")));
    if (!t.bridge) {
      const b = this.bridgeUi ?? {};
      return foot(v_flex().gap(10).child(head)
        .child(div().text_size(12).text_color(C.muted).child(`The bridge is not installed yet: it comes with Corral ${VERSION}'s release (Node 20+).`))
        .child(h_flex().gap(10).items_center()
          .child(smallButton(C, "tg-install-bridge", "Install the bridge", (_e, cx) => this.installBridge(cx), C.accent))
          .when(!!b.busy, el => el.child(div().text_size(12).text_color(C.muted).child(b.busy))))
        .when(!!b.error, el => el.child(div().text_size(12).text_color(C.danger).child(b.error))));
    }
    const bot = t.check?.bot;
    // Only Telegram refusing the token undoes it, not an offline check.
    const rejected = (t.check?.errors ?? []).some(e => e.includes("rejected"));
    const owners = (s.owner_ids ?? []).length > 0;
    const done = [!!s.token && !rejected, !!s.chat_id, !!s.chat_id, owners];
    const rows = [this.tgTokenStep(C, s, bot), this.tgGroupStep(C, s, bot), this.tgTopicStep(C, s), this.tgOwnerStep(C, s)];
    return foot(v_flex().gap(4).child(head).child(div().h(6))
      // A row opens when the one before it is done; the bridge row is always there.
      .children(rows.map((row, i) => this.tgRow(C, i + 1, row, done[i], done.slice(0, i).every(Boolean))))
      .child(div().h(1).my(6).bg(C.line))
      .child(this.tgDaemonStep(C, s))
      // How the bridge shapes the agents' replies; more options join this group later.
      .when(done[3], el => el
        .child(div().h(1).my(6).bg(C.line))
        .child(div().pt(2).pb(2).text_size(11).font_semibold().text_color(C.muted).child("FORMATTER OPTIONS"))
        .child(this.tgFormatRow(C, s))
        .child(this.tgFoldRow(C, s))));
  }
  // On: rich messages (long replies fold). Off: a classic message with Telegram's formatting.
  // The bridge reads the formatter's options at each reply, so a change needs no restart.
  tgFormatRow(C, s) {
    const rich = s.reply_format !== "markdown";
    // Laid out like the other rows: the name on the left, the control on the right.
    return h_flex().h(30).gap(10).items_center()
      .child(div().w(14).flex_none())
      .child(div().w(110).flex_none().text_size(13).child("Rich messages"))
      .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(C.muted)
        .child(rich ? "long replies fold into sections" : "classic formatted messages, never folded"))
      .child(div().id("tg-rich").flex_none().cursor_pointer()
        .on_click((_e, cx) => this.tgAction(cx, "Saving…", () => this.saveTelegram({ reply_format: rich ? "markdown" : "rich" })))
        .child(checkBox(C, rich)));
  }
  // How long a reply may be before the bridge folds it into sections; 0 never folds.
  saveFold(cx) {
    if (!this.foldEdited) return;
    this.foldEdited = false;
    const current = this.tg.settings?.fold_chars ?? 1200;
    const text = this.foldInput.value().trim();
    const n = Number(text);
    if (text === "" || n === current) { this.foldInput.set_value(String(current)); return cx.notify(); }
    if (!Number.isInteger(n) || n < 0 || n > 30000) {
      this.tg.error = "A whole number from 0 (never fold) to 30000.";
      this.foldInput.set_value(String(current));
      return cx.notify();
    }
    this.tgAction(cx, "Saving…", () => this.saveTelegram({ fold_chars: n }));
  }
  tgFoldRow(C, s) {
    const current = s.fold_chars ?? 1200;
    // Markdown goes as plain text and never folds: the row stays, locked.
    const locked = s.reply_format === "markdown";
    // The saved value fills the field, unless the person is typing a new one.
    if (!this.foldEdited && this.foldInput.value() !== String(current)) this.foldInput.set_value(String(current));
    return h_flex().h(30).gap(10).items_center()
      .child(div().w(14).flex_none())
      .child(div().w(110).flex_none().text_size(13).text_color(locked ? C.dim : C.ink).child("Long replies"))
      .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(locked ? C.dim : C.muted)
        .child(locked ? "only for rich messages" : current ? "fold after this many characters (0: never)" : "never fold"))
      .child(locked
        ? div().w(80).h(26).px(8).flex().items_center().rounded(5).border(1).border_color(C.line).text_size(12).text_color(C.dim).child(String(current))
        : field(C, this.foldInput).w(80));
  }
  // One line per setting: status, name, value, Change; the editor opens under it.
  tgRow(C, n, { title, body, summary, fixed, action }, done, open) {
    const editing = !fixed && open && (!done || !!this.tg.unfold?.[n]);
    if (fixed) done = done && open;
    return v_flex().gap(6)
      .child(h_flex().h(30).gap(10).items_center()
        .child(div().w(14).flex_none().text_size(12).text_color(done ? theme().done : C.dim).child(done ? "✓" : "•"))
        .child(div().w(110).flex_none().text_size(13).text_color(open ? C.ink : C.dim).child(title))
        .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(C.muted).child(done ? summary ?? "" : ""))
        .when(done && !!action, el => el.child(action))
        .when(done && !editing && !fixed, el => el.child(smallButton(C, `tg-change-${n}`, "Change",
          (_e, cx) => { this.tg.unfold = { ...this.tg.unfold, [n]: true }; cx.notify(); })))
        .when(done && editing, el => el.child(smallButton(C, `tg-done-${n}`, "Done",
          (_e, cx) => { this.tg.unfold = { ...this.tg.unfold, [n]: false }; cx.notify(); }))))
      .when(editing, el => el.child(div().w_full().min_w(0).pl(24).pb(6).child(body)));
  }
  // Numbered how-to lines; a part is text or [label, url] for a link.
  guide(C, id, lines) {
    // A line of plain text wraps as one block; a line with a link is laid out word by word, so it wraps too.
    const words = (p, i, j) => Array.isArray(p) ? [linkText(C, `${id}-${i}-${j}`, p[0], p[1])]
      : p.split(" ").filter(Boolean).map(w => div().flex_none().child(w));
    return v_flex().w_full().gap(4).children(lines.map((parts, i) => h_flex().w_full().gap(4).items_start()
      .child(div().w(16).flex_none().text_size(12).text_color(C.dim).child(`${i + 1}.`))
      .child(parts.some(Array.isArray)
        ? h_flex().flex_1().min_w(0).flex_wrap().gap(4).text_size(12).text_color(C.muted).children(parts.flatMap((p, j) => words(p, i, j)))
        : div().flex_1().min_w(0).text_size(12).text_color(C.muted).child(parts.join(" ")))));
  }
  tgTokenStep(C, s, bot) {
    const body = v_flex().gap(8)
      .child(this.guide(C, "tg-guide-bot", [
        ["Open", ["@BotFather", "https://t.me/BotFather"], "in Telegram."],
        ["Send /newbot. Give the bot a name, then a username that ends in \"bot\"."],
        ["BotFather answers with a token like 123456789:AAH…. Copy it, paste it here and press Check."],
      ]))
      .child(h_flex().gap(8)
        .child(field(C, this.tokenInput).flex_1())
        .child(smallButton(C, "tg-token-check", "Check", (_e, cx) => this.saveToken(cx), C.accent)));
    return { title: "Bot", body, summary: s.token ? `${bot ? `@${bot.username}` : "token saved"}  …${s.token.slice(-4)}` : "" };
  }
  // Pairing: the link adds the bot to a group the person picks, as an admin with the rights it needs, and posts
  // "/start <code>" there; the bridge waits for that and fills in the group and the owner.
  pairTelegram(cx) {
    const bot = this.tg.check?.bot?.username;
    if (!bot) { this.tg.error = "Check the token first."; return cx.notify(); }
    const code = Array.from({ length: 8 }, () => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[Math.floor(Math.random() * 32)]).join("");
    const link = `https://t.me/${bot}?startgroup=${code}&admin=manage_topics+delete_messages+pin_messages`;
    return this.tgAction(cx, "Waiting for the group (5 minutes): pick it in Telegram and confirm…", async (cx) => {
      // One bot, one reader: a running bridge pauses while the code is waited for.
      const wasRunning = !!this.tg.service?.running;
      if (wasRunning) await this.service("stop");
      this.tg.pairing = { code, link };
      cx.notify();
      await exec("open", [link]).catch(() => {});
      let r;
      try { r = await bridgeJson(["--pair", code, "--json"], 300000); } finally { this.tg.pairing = null; }
      if (!r.ok) {
        if (wasRunning) await this.service("start").catch(() => {});
        throw new Error(r.error === "no group was connected in time" ? "No group was connected in 5 minutes." : r.error);
      }
      const s = this.tg.settings ?? {};
      // Another group starts with its adder as the only owner; the same group keeps its owners too.
      const kept = s.chat_id === r.chat.id ? (s.owners ?? (s.owner_ids ?? []).map(id => ({ id }))).filter(o => o.id !== r.owner.id) : [];
      const owners = [...kept, r.owner];
      await this.saveTelegram({ enabled: true, chat_id: r.chat.id, root_topic_id: undefined,
        owner_ids: owners.map(o => o.id), owners });
      this.tg.unfold = {};
      // Each step says where it is; the bridge starts first, the full check (rights, hc) follows it.
      this.tg.busy = `Connected to ${r.chat.title}. Starting the bridge…`;
      cx.notify();
      await this.loadTelegram();
      await this.service("start");
      this.tg.busy = "Checking the group…";
      cx.notify();
      this.tg.check = await bridgeJson(["--check", "--json"]);
    });
  }
  cancelPairing(cx) {
    const p = this.tg.pairing;
    if (p) exec("pkill", ["-f", `--pair ${p.code}`]).catch(() => {});
    cx.notify();
  }
  // One way in: a new group with Topics, and the bot added to it by the link.
  tgGroupStep(C, s, bot) {
    const all = this.tg.state?.chats ?? [];
    const missing = s.chat_id && this.tg.check?.group?.id === s.chat_id ? this.tg.check.rights?.missing ?? [] : [];
    const RIGHT_NAMES = { can_manage_topics: "Manage topics", can_delete_messages: "Delete messages", can_pin_messages: "Pin messages" };
    const p = this.tg.pairing;
    const body = v_flex().gap(8)
      .child(this.guide(C, "tg-guide-group", [
        ["In Telegram, make a new group: menu → New Group. Nobody else has to be in it."],
        ["Open the group's settings and turn on Topics. Without them the bot cannot connect."],
        ["Press Add the bot below. Telegram opens: pick the new group and confirm. The bot gets the admin rights it needs."],
        ["Wait here. Corral finishes by itself: you become the owner and the bot starts. It takes up to a minute."],
      ]))
      .child(h_flex().gap(8).items_center()
        .when(!p, el => el.child(smallButton(C, "tg-pair", "Add the bot", (_e, cx) => this.pairTelegram(cx), C.accent)))
        .when(!!p, el => el
          .child(smallButton(C, "tg-pair-cancel", "Cancel", (_e, cx) => this.cancelPairing(cx)))
          .child(linkText(C, "tg-pair-link", "Telegram did not open? Open the link", p.link))));
    const title = all.find(c => c.id === s.chat_id)?.title ?? String(s.chat_id);
    return { title: "Group", body,
      summary: missing.length ? `${title} — needs ${missing.map(r => RIGHT_NAMES[r] ?? r).join(", ")}` : title };
  }
  // The root topic is always the group's first topic (General, whatever it is called now): nothing to pick.
  tgTopicStep(C, s) {
    const general = (this.tg.state?.general_names ?? {})[s.chat_id] ?? "General";
    // Restore: General hidden, closed or gone from a client's list comes back, with a line in it.
    const restore = (_e, cx) => this.tgAction(cx, "Restoring the root topic…", async () => {
      const r = await bridgeJson(["--restore-general", "--json"]);
      if (!r.ok) throw new Error(r.error);
    });
    return { title: "Root topic", summary: `${general} (the group's built-in topic)`, fixed: true,
      action: smallButton(C, "tg-restore-general", "Restore", restore) };
  }
  // Owners by login: the bridge learns a login's id when that account writes in the group. The id is what the
  // bridge checks (a login can change hands); the login is kept beside it to show.
  tgOwnerStep(C, s) {
    const ids = s.owner_ids ?? [];
    const known = Object.fromEntries((s.owners ?? []).map(o => [o.id, o]));
    const people = this.tg.state?.people ?? [];
    const save = (next) => this.saveTelegram({
      owner_ids: next.length ? next.map(o => o.id) : undefined,
      owners: next.length ? next : undefined,
    }).then(() => this.restartIfRunning());
    // The name as Telegram shows it, from the settings or from what the bridge saw.
    const list = ids.map(id => ({ id, login: known[id]?.login ?? null,
      name: known[id]?.name ?? people.find(p => p.id === id)?.name ?? null }));
    const add = (_e, cx) => {
      const login = this.ownerInput.value().trim().replace(/^@/, "").toLowerCase();
      if (!/^[a-z0-9_]{4,32}$/.test(login)) { this.tg.error = "Type a Telegram login, like romant094."; return cx.notify(); }
      this.tgAction(cx, `Looking for ${login}…`, async () => {
        const find = () => (this.tg.state?.people ?? []).find(p => p.username?.toLowerCase() === login && p.chat_id === s.chat_id);
        if (!find()) {
          const r = await bridgeJson(["--discover", "--json"]);
          if (!r.ok) throw new Error(r.error);
          await this.loadTelegram();
        }
        const person = find();
        if (!person) throw new Error(`${login} has not written in the group yet: send any message there from that account, then Add again.`);
        this.ownerInput.set_value("");
        await save([...list.filter(o => o.id !== person.id), { id: person.id, login: person.username, name: person.name }]);
      });
    };
    const body = v_flex().gap(4)
      .children(list.map(o => h_flex().id(`tg-owner-${o.id}`).h(26).gap(10).items_center()
        .when(!!o.name, el => el.child(div().text_size(13).child(o.name)))
        .when(!!o.login, el => el.child(div().text_size(12).text_color(C.muted).child(`@${o.login}`)))
        .child(div().text_size(11).text_color(C.dim).font_family("Geist Mono").child(`id ${o.id}`))
        // × asks first: ✓ removes, ⊘ keeps.
        .when(this.tg.removing !== o.id, el => el.child(xButton(C, `tg-owner-rm-${o.id}`, "Remove",
          (_e, cx) => { this.tg.removing = o.id; cx.notify(); })))
        .when(this.tg.removing === o.id, el => el
          .child(glyphButton(C, `tg-owner-rm-yes-${o.id}`, "Remove", "✓", C.danger,
            (_e, cx) => { this.tg.removing = null; this.tgAction(cx, "Saving…", () => save(list.filter(x => x.id !== o.id))); }))
          .child(glyphButton(C, `tg-owner-rm-no-${o.id}`, "Keep", "⊘", C.muted,
            (_e, cx) => { this.tg.removing = null; cx.notify(); })))))
      .child(h_flex().gap(8).items_center()
        .child(div().text_size(13).text_color(C.muted).child("@"))
        .child(field(C, this.ownerInput).w(180))
        .child(smallButton(C, "tg-owner-add", "Add", add)))
      .child(div().text_size(11).text_color(C.dim).child("They control the agents on this Mac. The account must have written in the group once."));
    return { title: "Owners", body, summary: list.map(o => o.name ?? (o.login ? `@${o.login}` : `id ${o.id}`)).join(", ") };
  }
  // Export: telegram.json as it is, token included, to a file the person picks. Import: the same file back.
  async exportTelegram() {
    const r = await exec("osascript", ["-e", 'POSIX path of (choose file name with prompt "Export the Telegram settings (they hold the bot token)" default name "corral-telegram.json")'], { timeout: 600000 });
    const path = r.stdout.trim();
    if (r.code !== 0 || !path) return;
    const c = await exec("cp", [tgFiles().settings, path]);
    if (c.code !== 0) throw new Error(`Export failed: ${c.stderr.trim()}`);
    await exec("chmod", ["600", path]).catch(() => {});
    notify({ title: "Telegram settings exported", body: `${tilde(path)} — it holds the bot token, keep it to yourself.`, level: "success" });
  }
  async importTelegram() {
    const r = await exec("osascript", ["-e", 'POSIX path of (choose file with prompt "Import Telegram settings" of type {"public.json"})'], { timeout: 600000 });
    const path = r.stdout.trim();
    if (r.code !== 0 || !path) return;
    const c = await exec("cat", [path]);
    const imported = parseJson(c.stdout);
    if (!imported || typeof imported.token !== "string") throw new Error("That file is not a Corral Telegram settings file.");
    const keep = ["token", "chat_id", "owner_ids", "owners", "enabled", "fold_chars", "reply_format"];
    const f = tgFiles();
    await fs.mkdir(f.dir, { recursive: true }).catch(() => {});
    await exec("chmod", ["700", f.dir]).catch(() => {});
    const next = JSON.stringify(Object.fromEntries(keep.filter(k => k in imported).map(k => [k, imported[k]])), null, 2) + "\n";
    await writeTextFile(f.settings, next, this.tg.text ?? null);
    await exec("chmod", ["600", f.settings]).catch(() => {});
    Object.assign(this.tg, { text: next, settings: parseJson(next), check: null, unfold: {} });
    this.tg.check = await bridgeJson(["--check", "--json"]);
    await this.restartIfRunning();
  }
  // Clear all: the bridge stops and leaves launchd, and the settings and what it learned go. Topics in Telegram stay.
  async clearTelegram() {
    this.tg.confirmClear = false;
    await this.service("uninstall").catch(() => {});
    const f = tgFiles();
    await fs.unlink(f.settings).catch(() => {});
    await fs.unlink(f.state).catch(() => {});
    Object.assign(this.tg, { check: null, unfold: {}, text: null, settings: null });
    await this.loadTelegram();
  }
  // launchd's view of the bridge; null until the first answer.
  async loadService() {
    const r = await bridgeJson(["--service", "status"], 20000);
    const changed = JSON.stringify(r) !== JSON.stringify(this.tg.service);
    this.tg.service = r;
    return changed;
  }
  async service(verb) {
    const r = await bridgeJson(["--service", verb]);
    if (!r.ok) throw new Error(r.error);
    this.tg.service = r;
    await this.loadTelegram();
  }
  // A changed token, group, topic or owner list reaches a running bridge only through a restart.
  // A bridge that stopped itself on unfinished settings is still loaded in launchd: it starts again once they are done.
  async restartIfRunning() {
    if (this.tg.service?.loaded) await this.service("restart");
  }
  // Off stops the bridge and takes it out of launchd; the settings stay, so on starts it again.
  async setTelegramEnabled(on) {
    await this.saveTelegram({ enabled: on });
    const s = this.tg.settings;
    if (!on) await this.service("uninstall");
    else if (s.token && s.chat_id && s.owner_ids?.length) await this.service("start");
  }
  // A bridge started by hand (a terminal, before launchd) holds the lock; it goes before launchd starts one.
  async takeOver() {
    let pid = this.tg.state?.daemon?.pid;
    // The pid comes from a file: stop it only if it is still the bridge.
    const cmd = pid ? await exec("ps", ["-o", "command=", "-p", String(pid)]).catch(() => null) : null;
    if (!cmd?.stdout.includes("bridge.mjs")) pid = null;
    if (pid) await exec("kill", [String(pid)]).catch(() => {});
    for (let i = 0; i < 20 && pid; i++) {
      const r = await exec("kill", ["-0", String(pid)]).catch(() => ({ code: 1 }));
      if (r.code !== 0) break;
      await exec("sleep", ["0.25"]);
    }
    await this.service("start");
  }
  tgDaemonStep(C, s) {
    const t = this.tg;
    // The bridge refuses to run without these; Start says what is missing instead.
    const missing = [!s.token && "the token", !s.chat_id && "the group", !(s.owner_ids ?? []).length && "the owners"].filter(Boolean);
    const d = t.state?.daemon ?? {};
    const svc = t.service;
    const fresh = d.heartbeat_at && Date.now() - Date.parse(d.heartbeat_at) < 90000;
    const since = d.started_at ? new Date(d.started_at) : null;
    const at = since ? `${pad2(since.getHours())}:${pad2(since.getMinutes())}` : "";
    // What the person sees, from launchd and the bridge's own heartbeat.
    const [color, line] = !svc ? [C.muted, "Looking…"]
      : svc.error ? [C.danger, svc.error]
      : d.status === "error" && d.error ? [C.danger, `Error: ${d.error}`]
      : svc.running && fresh ? [theme().done, `Running as @${d.bot ?? "bot"} since ${at}`]
      : svc.running ? [theme().blocked, "Not responding"]
      : d.status === "running" && fresh ? [theme().blocked, `Running outside Corral (pid ${d.pid}), started by hand`]
      : [C.muted, "Stopped"];
    const known = !!svc && !svc.error;
    const outside = known && !svc.running && d.status === "running" && fresh;
    const act = (label, work) => (_e, cx) => this.tgAction(cx, label, work);
    // One line: status, then what can be done; launchd starts it again after a restart of the Mac until it is stopped.
    return v_flex().gap(4)
      .child(h_flex().h(30).gap(10).items_center()
        .child(div().w(14).flex_none().child(dot(color, 8)))
        .child(div().w(110).flex_none().text_size(13).child("Bridge"))
        .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(color).child(line))
        .when(known && outside, el => el.child(smallButton(C, "tg-takeover", "Run it from Corral", act("Moving the bridge…", () => this.takeOver()), C.accent)))
        .when(known && !outside && !svc.running && !missing.length, el => el.child(smallButton(C, "tg-start", "Start", act("Starting…", () => this.service("start")), C.accent)))
        .when(known && !!svc.running, el => el
          .child(smallButton(C, "tg-stop", "Stop", act("Stopping…", () => this.service("stop"))))
          .child(smallButton(C, "tg-restart", "Restart", act("Restarting…", () => this.service("restart")))))
        .child(smallButton(C, "tg-log", "Log", (_e, cx) => this.openBridgeLog(cx))))
      .when(known && !outside && !svc.running && missing.length > 0, el => el.child(div().pl(24).text_size(12).text_color(C.muted)
        .child(`To start, set ${missing.join(", ")}.`)));
  }
  // Files: the names the tree never shows. Each change saves at once.
  addIgnore(cx) {
    const p = this.ignoreInput.value().trim();
    const list = ignorePatterns();
    this.ignoreError = !p ? "Type a name or a pattern, like *.log."
      : p.includes("/") ? "A pattern matches a name, not a path: leave out the /."
      : list.includes(p) ? `${p} is already in the list.` : null;
    if (!this.ignoreError) {
      setIgnorePatterns([...list, p]);
      this.ignoreInput.set_value("");
    }
    cx.notify();
  }
  filesSection(C) {
    const list = ignorePatterns();
    const isDefault = JSON.stringify(list) === JSON.stringify(IGNORE_DEFAULTS);
    return v_flex().gap(8)
      .child(div().text_size(13).font_semibold().child("Ignored files and folders"))
      .child(div().text_size(12).text_color(C.muted)
        .child("The Files tree does not show these names. * matches any characters, ? matches one."))
      .child(v_flex().gap(2).p(6).rounded(6).bg(C.card).border(1).border_color(C.line)
        .when(!list.length, el => el.child(div().p(4).text_size(12).text_color(C.dim).child("No names: the tree shows everything.")))
        .children(list.map(p => h_flex().id(`ignore-${p}`).h(26).pl(6).gap(8).items_center().rounded(5).hover(s => s.bg(C.selected))
          .child(div().flex_1().min_w(0).truncate().font_family("Geist Mono").text_size(12).child(p))
          .child(xButton(C, `ignore-rm-${p}`, "Remove", () => { this.ignoreError = null; setIgnorePatterns(list.filter(x => x !== p)); })))))
      .child(h_flex().gap(8).items_center()
        .child(field(C, this.ignoreInput).w(220))
        .child(smallButton(C, "ignore-add", "Add", (_e, cx) => this.addIgnore(cx)))
        .child(div().flex_1())
        .when(!isDefault, el => el.child(div().id("ignore-reset").text_size(12).text_color(C.accent).cursor_pointer()
          .hover(s => s.underline()).child("Reset to defaults").on_click((_e, cx) => { this.ignoreError = null; setIgnorePatterns(IGNORE_DEFAULTS); cx.notify(); }))))
      .when(!!this.ignoreError, el => el.child(div().text_size(12).text_color(C.danger).child(this.ignoreError)));
  }
  restoreSection(C) {
    const auto = restoreAuto();
    const last = uniqueSessions(shared(RESTORE_LAST_KEY)?.agents);
    const running = new Set(Object.values(live().sessions).map(s => s.sid).filter(Boolean));
    const waiting = last.filter(e => !running.has(e.sid));
    const ui = (this.restoreUi ??= { busy: false, done: null });
    return v_flex().gap(14)
      .child(div().text_size(12).text_color(C.muted)
        .child("Corral keeps a list of the Claude sessions that run. After a restart of the computer or of Herdr, each one starts again with claude --resume, in a tab of its project's space."))
      .child(h_flex().id("restore-auto").gap(10).items_center().cursor_pointer()
        .on_click(() => setRestoreAuto(!auto))
        .child(checkBox(C, auto))
        .child(div().text_size(13).child("Restore agents when Corral starts"))
        .child(div().text_size(12).text_color(C.muted).child(auto ? "after a restart of the terminal server" : "off: use Restore now")))
      .child(h_flex().gap(10).items_center()
        .child(settingsButton(C, "restore-now", ui.busy ? "Restoring…" : "Restore now", false, (_e, cx) => {
          if (ui.busy) return;
          ui.busy = true;
          cx.notify();
          cx.spawn(async (cx) => { ui.done = await restoreAgents(cx, last); ui.busy = false; cx.notify(); });
        }))
        .child(div().text_size(12).text_color(C.muted).child(ui.done != null
          ? `Started ${ui.done} agent${ui.done === 1 ? "" : "s"}.`
          : `${last.length} session${last.length === 1 ? "" : "s"} saved at the last start, ${waiting.length} not running.`)));
  }
  updatesSection(C) {
    const u = updatesState();
    const ui = (this.updUi ??= { busy: null, linked: undefined });
    if (ui.linked === undefined) { ui.linked = null; linkedTo().then(l => { ui.linked = l || false; }); }
    const when = u.checked_at ? new Date(u.checked_at) : null;
    const checked = when ? `Checked ${when.toLocaleDateString()} ${pad2(when.getHours())}:${pad2(when.getMinutes())}` : "Not checked yet";
    // The next automatic check: an hour after the last one, 10 minutes after a failed one.
    const next = new Date((u.checked_at ?? Date.now()) + (u.error ? 600000 : UPDATE_EVERY_MS));
    const nextCheck = next <= new Date() ? "next check in a few seconds"
      : `next check ${next.toDateString() === new Date().toDateString() ? "" : `${next.toLocaleDateString()} `}at ${pad2(next.getHours())}:${pad2(next.getMinutes())}`;
    const check = (_e, cx) => {
      if (ui.busy) return;
      ui.busy = "Checking…";
      cx.notify();
      cx.spawn(async (cx) => { await checkUpdates(); ui.busy = null; cx.notify(); });
    };
    const ready = updateReady();
    const notes = u.notes.trim() || "No notes for this release.";
    // About 75 characters fit in a line of 20 px; 22 px are the padding and the border.
    const notesH = Math.min(180, 22 + 20 * notes.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 75)), 0));
    return v_flex().gap(14)
      .child(h_flex().gap(10).items_center()
        .child(div().text_size(13).child(`Corral ${VERSION}`))
        .when(ready, el => el.child(div().px(8).py(2).rounded(5).bg(wash(C.accent, C)).text_size(12).text_color(C.accent)
          .child(`${u.latest} is out`)))
        .when(!ready && !!u.checked_at && !u.error && !ui.linked, el => el.child(div().text_size(12).text_color(C.muted).child("Up to date"))))
      .when(!!ui.linked, el => el.child(div().text_size(12).text_color(C.muted)
        .child(`Linked to ${tilde(ui.linked)}: update with git pull. Corral does not check for releases here.`)))
      .when(!ui.linked && ready, el => el
        // An explicit height: with only max_h the notes are cut at it and do not scroll.
        .child(div().h(notesH).flex_none().rounded(6).bg(C.card).border(1).border_color(C.line).overflow_hidden()
          .child(v_flex().id("update-notes").size_full().overflow_y_scrollbar().p(10)
            .text_size(12).text_color(C.ink).child(div().flex_none().child(notes))))
        .child(h_flex().gap(8)
          .child(settingsButton(C, "update-now", "Update", true, (_e, cx) => this.installUpdate(cx)))
          .when(u.later !== u.latest, el => el.child(settingsButton(C, "update-later", "Later", false, () => setUpdates({ later: u.latest }))))))
      .when(!ui.linked, el => el
        .child(h_flex().gap(10).items_center()
          .child(settingsButton(C, "update-check", "Check now", false, check))
          .child(div().text_size(12).text_color(C.muted).child(ui.busy ?? checked)))
        .child(h_flex().id("update-auto").gap(10).items_center().cursor_pointer()
          .on_click(() => setUpdates({ auto: !u.auto }))
          .child(checkBox(C, u.auto))
          .child(div().text_size(13).child("Check automatically"))
          .child(div().text_size(12).text_color(C.muted).child(u.auto ? nextCheck : "off sends nothing")))        // Installing needs the checks: with them off, the box is locked.
        .child(h_flex().id("update-install").gap(10).items_center()
          .when(u.auto, el => el.cursor_pointer().on_click(() => setUpdates({ install: !u.install })))
          .child(div().when(!u.auto, el => el.opacity(0.4)).child(checkBox(C, u.auto && !!u.install)))
          .child(div().text_size(13).text_color(u.auto ? C.ink : C.dim).child("Install automatically"))
          .child(div().text_size(12).text_color(C.muted).child(u.auto ? "a new release goes in as soon as it is found" : "needs Check automatically"))))
      .when(!!u.error, el => el.child(div().text_size(12).text_color(C.danger).child(`Last check failed: ${u.error}`)))
      .when(!!ui.error, el => el.child(div().text_size(12).text_color(C.danger).child(ui.error)));
  }
  // Downloads the release, checks it is Corral at that version, and runs its install.sh into this mod's own
  // folder. The install replaces main.js, so Herdr reloads the mod in the middle: the new copy reports success.
  installUpdate(cx) {
    if (updateReady()) this.installRelease(cx, this.updUi, updatesState().latest);
  }
  // A gallery install copies the layout and the mod only: the bridge comes from this version's release.
  installBridge(cx) {
    this.installRelease(cx, (this.bridgeUi ??= { busy: null, error: null }), VERSION);
  }
  installRelease(cx, ui, version) {
    if (ui.busy || !/^\d+\.\d+\.\d+$/.test(version)) return;
    // GitHub's tarball of the tag; it redirects to codeload.github.com, over HTTPS only.
    const u = { latest: version, tarball: `https://api.github.com/repos/${REPO}/tarball/v${version}` };
    Object.assign(ui, { busy: `Downloading ${u.latest}…`, error: null });
    cx.notify();
    cx.spawn(async (cx) => {
      let tmp = null;
      try {
        const run = async (cmd, args, what, timeout = 120000) => {
          const r = await exec(cmd, args, { timeout });
          if (r.code !== 0) throw new Error(`${what}: ${(r.stderr || r.stdout).trim().split("\n").pop() || `exit ${r.code}`}`);
          return r.stdout.trim();
        };
        tmp = await run("mktemp", ["-d", "-t", "corral-update"], "temp folder");
        const src = `${tmp}/src`;
        await run("mkdir", [src], "temp folder");
        await run("curl", ["-fsSL", "--proto", "=https", "--proto-redir", "=https", "--max-time", "120",
          "-o", `${tmp}/release.tgz`, "--", u.tarball], "download");
        await run("tar", ["-xzf", `${tmp}/release.tgz`, "-C", src, "--strip-components", "1"], "unpack");
        const main = await readTextFile(`${src}/mods/corral/main.js`);
        if (!main || (await readTextFile(`${src}/install.sh`)) == null) throw new Error("the release has no Corral in it");
        if (!main.includes(`const VERSION = "${u.latest}";`)) throw new Error(`the release is not Corral ${u.latest}`);
        ui.busy = `Installing ${u.latest}…`;
        cx.notify();
        if (u.latest !== VERSION) setUpdates({ installing: u.latest });
        await run("/usr/bin/env", [`HERDR_APP_HOME=${appHome()}`, "/bin/bash", `${src}/install.sh`, "--name", MOD], "install", 300000);
      } catch (err) {
        if (u.latest !== VERSION) setUpdates({ installing: null });
        ui.error = u.latest !== VERSION ? `Update failed, ${VERSION} stays: ${err?.message ?? err}` : `Install failed: ${err?.message ?? err}`;
        // A toast too: an automatic install has no dialog open to show the error in. Success toasts from the new copy.
        notify({ title: u.latest !== VERSION ? `Corral ${u.latest} was not installed` : "Install failed", body: ui.error,
          level: "error", action: { name: `${MOD}.settings-updates` } });
      }
      if (tmp) await exec("rm", ["-rf", tmp]).catch(() => {});
      ui.busy = null;
      cx.notify();
    });
  }
  // + Agent: Claude at the right end of the shown tab (right of its last pane), else in a new tab; at the project root.
  async newAgent(active) {
    const tab = active?.tabs.find(t => t.active);
    const inTab = panes().filter(p => p.tab === tab?.id && p.terminal);
    const pane = inTab.at(-1);
    if (pane) return splitPane(pane.pane, "right", ["claude"]);
    const folder = active && await spaceStart(active);
    run("tab.new", active
      ? { space: active.id, ...(folder ? { folder } : {}), name: "claude", argv: ["claude"] }
      : { name: "claude", argv: ["claude"] });
  }
  // Merge and split the shown space's tabs, beside + Agent.
  tabButtons(C, active) {
    const tab = active?.tabs.find(t => t.active);
    const merge = (active?.tabs.length ?? 0) > 1;
    const split = !!tab && panes().filter(p => p.terminal && p.tab === tab.id).length > 1;
    // Both stay in place, dimmed when there is nothing to do, so the row doesn't move.
    const button = (id, on, tip, off, file, onClick) => on
      ? iconButton(C, id, tip, file, onClick)
      : div().id(id).size(22).flex().flex_none().items_center().justify_center().text_color(C.dim).opacity(0.5).tooltip(off)
        .child(svg(`mods/${MOD}/icons/${file}.svg`).size(14));
    return h_flex().gap(2).items_center().flex_none()
      .child(button("merge-tabs", merge, "Merge tabs: every terminal of this space side by side in this tab",
        "Merge tabs: this space has one tab", "split-right", () => queuePaneJob({ kind: "merge", space: active.id })))
      .child(button("split-tab", split, "Split tabs: every terminal of this tab but the first into a tab of its own",
        "Split tabs: this tab has one terminal", "unmerge", () => queuePaneJob({ kind: "split", tab: tab.id })));
  }
  filesBar(C) {
    const g = gitState();
    const hidden = showHidden();
    return h_flex().h(28).gap(10).items_center()
      .child(this.worktreePicker(C))
      .child(div().font_family("Geist Mono").text_size(11).text_color(C.muted).truncate().child(tilde(viewFolder() ?? "")))
      .child(div().flex_1())
      .child(chip(C, "hidden-files", hidden ? "Hidden files: shown" : "Hidden files: off", hidden,
        () => setShared(HIDDEN_KEY, !hidden)))
      .when(g.files.length > 0, el => el.child(h_flex().gap(6).items_center().flex_none().text_size(11).text_color(C.muted)
        .child(dot(theme().blocked, 6)).child(`${g.files.length} changed`)));
  }
  changesBar(C) {
    const g = gitState();
    const add = g.files.reduce((n, f) => n + f.add, 0);
    const del = g.files.reduce((n, f) => n + f.del, 0);
    const num = monoNum;
    return h_flex().h(28).gap(10).items_center()
      .child(this.worktreePicker(C))
      .child(div().font_family("Geist Mono").text_size(11).text_color(C.dim).truncate().child(tilde(g.root ?? viewFolder() ?? "")))
      .child(div().flex_1())
      .when(!!g.root, el => el
        .child(chip(C, "group-by-dir", "Group by directory", changeTree(),
          () => setChangeTree(!changeTree())))
        .child(div().text_size(12).text_color(C.muted).flex_none().child(`${g.files.length} file${g.files.length === 1 ? "" : "s"}`))
        .child(num(`+${add}`, theme().done)).child(num(`−${del}`, C.danger)));
  }
  // Changed files grouped by folder. A folder holding only one folder joins it in one row ("apps/extension/src").
  changeTree(files, collapsed = (this.changeCollapsed ??= new Set())) {
    const node = () => ({ dirs: new Map(), files: [] });
    const root = node();
    for (const f of files) {
      let n = root;
      for (const part of f.path.split("/").slice(0, -1)) {
        if (!n.dirs.has(part)) n.dirs.set(part, node());
        n = n.dirs.get(part);
      }
      n.files.push(f);
    }
    const count = (n) => n.files.length + [...n.dirs.values()].reduce((sum, d) => sum + count(d), 0);
    const rows = [];
    const walk = (n, prefix, depth) => {
      for (const [name, first] of [...n.dirs].sort((x, y) => x[0].localeCompare(y[0]))) {
        let d = first, label = name, path = prefix + name;
        while (d.files.length === 0 && d.dirs.size === 1) {
          const [[next, inner]] = [...d.dirs];
          label += "/" + next;
          path += "/" + next;
          d = inner;
        }
        rows.push({ dir: true, path, label, depth, count: count(d) });
        if (!collapsed.has(path)) walk(d, path + "/", depth + 1);
      }
      for (const f of [...n.files].sort((x, y) => x.path.localeCompare(y.path))) rows.push({ dir: false, file: f, depth });
    };
    walk(root, "", 0);
    return rows;
  }
  // The log of the shown repository: its refs for the tree and every commit of every branch (or of the filters),
  // each with its graph row. Checked every LOG_MS: the history is read again only when a ref has moved.
  loadLog(cx) {
    const root = gitState().root;
    if (!root) { this.log = null; return; }
    const f = logFilter();
    const key = `${root}|${f.refs.join(",")}|${f.since ?? ""}|${f.paths.join(",")}`;
    const bump = shared(GIT_BUMP_KEY) ?? 0;
    if (this.log?.key === key && Date.now() - this.log.at < LOG_MS && this.log.bump === bump) return;
    if (this.logLoading === key) return;
    this.logLoading = key;
    if (this.log?.key !== key) {
      this.log = { key, at: 0, text: null, commits: null, rows: [], refs: this.log?.refs ?? [] };
      this.logSel = null;
      this.commit = null;
    }
    cx.spawn(async (cx) => {
      const git = (args) => exec("git", args, { cwd: root, timeout: 60000 }).catch(() => null);
      const refsOut = await git(["for-each-ref", "--format=%(refname)%1f%(HEAD)%1f%(upstream:short)%1f%(upstream:track,nobracket)%1f%(objectname)",
        "refs/heads", "refs/remotes", "refs/tags"]);
      const headOut = await git(["rev-parse", "HEAD"]);
      if (this.log?.key !== key) { if (this.logLoading === key) this.logLoading = null; return; }
      this.log.at = Date.now();
      this.log.bump = bump;
      this.log.refs = (refsOut?.stdout ?? "").split("\n").filter(Boolean)
        .map(l => { const [name, head, upstream, track] = l.split("\x1f"); return { name, head: head === "*", upstream, ...trackCounts(track) }; })
        .filter(r => !r.name.endsWith("/HEAD"));
      this.log.remotes = new Set(this.log.refs.filter(r => r.name.startsWith("refs/remotes/")).map(r => shortRef(r.name)));
      // The folders on the way to HEAD's branch, and origin, start open.
      if (!this.refOpen) {
        this.refOpen = new Set(["Remote/origin"]);
        const head = this.log.refs.find(r => r.head);
        const parts = head ? shortRef(head.name).split("/").slice(0, -1) : [];
        parts.forEach((_p, i) => this.refOpen.add(`Local/${parts.slice(0, i + 1).join("/")}`));
      }
      const fp = `${refsOut?.stdout ?? ""}|${headOut?.stdout ?? ""}`;
      if (fp !== this.log.fp || !this.log.full) {
        const args = (n) => ["log", "--date-order", `-n${n}`, "--format=%H%x1f%P%x1f%an%x1f%at%x1f%D%x1f%s",
          ...(f.since ? [`--since=${f.since}`] : []),
          ...(f.refs.length ? f.refs : ["--branches", "--remotes", "--tags", "HEAD"]), "--", ...f.paths];
        // A first look: the newest commits only, then the whole history in place of them.
        if (!this.log.commits) {
          const first = await git(args(LOG_FIRST));
          if (this.log?.key !== key) { if (this.logLoading === key) this.logLoading = null; return; }
          this.applyLog(first?.stdout ?? "", cx);
          cx.notify();
        }
        const out = await git(args(LOG_MAX));
        if (this.log?.key !== key) { if (this.logLoading === key) this.logLoading = null; return; }
        this.applyLog(out?.stdout ?? "", cx);
        this.log.fp = fp;
        this.log.full = true;
      }
      if (this.logLoading === key) this.logLoading = null;
      const meta = { refs: this.log.refs.map(r => r.name), authors: [...new Set((this.log.commits ?? []).map(c => c.author))].sort() };
      if (JSON.stringify(meta) !== JSON.stringify(shared(LOG_META_KEY))) setShared(LOG_META_KEY, meta);
      cx.notify();
    });
  }
  applyLog(text, cx) {
    if (text === this.log.text) return;
    const commits = text.split("\n").filter(Boolean).map(line => {
      const [hash, parents, author, at, refs, ...subject] = line.split("\x1f");
      return { hash, parents: parents ? parents.split(" ") : [], author, time: Number(at),
        refs: refs ? refs.split(", ") : [], subject: subject.join("\x1f") };
    });
    // Commits reachable from HEAD get a tint; HEAD's own dot is drawn as a ring.
    const byHash = new Map(commits.map(c => [c.hash, c]));
    const head = commits.find(c => c.refs.some(r => r === "HEAD" || r.startsWith("HEAD -> ")))?.hash ?? null;
    const onHead = new Set();
    for (const stack = head ? [head] : []; stack.length;) {
      const h = stack.pop();
      if (onHead.has(h) || !byHash.has(h)) continue;
      onHead.add(h);
      stack.push(...byHash.get(h).parents);
    }
    const rows = layoutGraph(commits);
    let maxWidth = 1;
    for (const r of rows) if (r.width > maxWidth) maxWidth = r.width;
    // index: hash → position, so a click or a jump finds its commit without scanning the history.
    const index = new Map(commits.map((c, i) => [c.hash, i]));
    Object.assign(this.log, { text, commits, rows, head, onHead, maxWidth, index });
    if (!this.logSel && commits[0]) this.selectCommit(commits[0].hash, cx);
  }
  // A click on a ref in the tree selects its newest commit and scrolls to it; the list stays as it is.
  jumpToRef(r, cx) {
    const commits = this.log?.commits ?? [];
    const short = r.key === "HEAD" ? null : shortRef(r.ref);
    const names = r.key === "HEAD" ? null
      : r.ref.startsWith("refs/tags/") ? [`tag: ${short}`] : [short, `HEAD -> ${short}`];
    const hash = r.key === "HEAD" ? this.log?.head : commits.find(c => c.refs.some(x => names.includes(x)))?.hash;
    if (!hash) {
      notify({ title: "Not in the history shown", body: `${short ?? "HEAD"} has no commit in the list.`, level: "info", timeout: 3000 });
      return;
    }
    const k = this.shownAt(hash);
    this.selectCommit(hash, cx);
    if (k >= 0) this.logScroll?.scroll_to_item(k, "center");
  }
  // Where a commit sits in the list as filtered now, or -1.
  shownAt(hash) {
    const i = this.log?.index?.get(hash);
    return i == null ? -1 : this.logShownPos?.get(i) ?? -1;
  }
  commitAt(hash) {
    const i = this.log?.index?.get(hash);
    return i == null ? null : this.log.commits[i];
  }
  jumpToHash(hash, cx) {
    const k = this.shownAt(hash);
    this.selectCommit(hash, cx);
    if (k >= 0) this.logScroll?.scroll_to_item(k, "center");
  }
  // Message, author and changed files of one commit, against its first parent.
  // Another commit starts with its folders open and no file picked.
  selectCommit(hash, cx) {
    if (this.logSel !== hash) { this.commitCollapsed = new Set(); this.commitFile = null; }
    this.logSel = hash;
    const root = gitState().root;
    const c = this.commitAt(hash);
    if (!c || !root) return;
    if (this.commit?.hash === hash) return;
    this.commit = { hash, files: null };
    cx.spawn(async (cx) => {
      const git = (args) => exec("git", args, { cwd: root, timeout: 20000 }).catch(() => null);
      const range = c.parents[0] ? [c.parents[0], hash] : ["--root", hash];
      const meta = await git(["show", "-s", "--format=%ae%x1f%B", hash]);
      const nums = await git(["diff-tree", "-r", "-M", "--no-commit-id", "--numstat", ...range]);
      const names = await git(["diff-tree", "-r", "-M", "--no-commit-id", "--name-status", ...range]);
      if (this.logSel !== hash) return;
      const [email, ...body] = (meta?.stdout ?? "").split("\x1f");
      const counts = numstatCounts(nums?.stdout ?? "");
      const files = (names?.stdout ?? "").split("\n").filter(Boolean).map(line => {
        const [status, ...paths] = line.split("\t");
        const path = paths[paths.length - 1];
        return { path, mark: status[0], add: 0, del: 0, ...counts[path] };
      });
      this.commit = { hash, email, body: body.join("\x1f").trim(), files };
      cx.notify();
    });
  }
  // The diff of one file in the selected commit, for the panel right of the details.
  openCommitFile(f, cx) {
    const c = this.commitAt(this.logSel);
    const root = gitState().root;
    if (!c || !root) return;
    this.commitFile = { hash: c.hash, path: f.path, mark: f.mark, add: f.add, del: f.del, bin: f.bin, lines: null, sides: null, note: null };
    cx.spawn(async (cx) => {
      let next;
      // A failure says so: a git call that throws must not leave "Loading…" for ever.
      try {
        const parent = c.parents[0];
        if (f.bin) {
          next = { sides: await this.loadSides(root, f.path, parent && f.mark !== "A" ? { blob: `${parent}:${f.path}` } : null,
            f.mark === "D" ? null : { blob: `${c.hash}:${f.path}` }) };
        } else {
          const args = parent ? ["diff", "-M", parent, c.hash, "--", f.path] : ["show", "--format=", c.hash, "--", f.path];
          const r = await exec("git", args, { cwd: root, timeout: 20000 }).catch(() => null);
          next = { lines: parseDiff(r?.stdout ?? "") };
        }
      } catch { next = { note: "Can't show this diff." }; }
      if (this.commitFile?.hash !== c.hash || this.commitFile.path !== f.path) return;
      Object.assign(this.commitFile, next);
      cx.notify();
    });
  }
  // One row of the graph: the lines through this commit's row and its dot, in lane colors.
  graphCell(row, lanes, isHead) {
    const colors = laneColors();
    const color = (j) => colors[j % colors.length];
    const x = (j) => 9 + j * LANE_W;
    const mid = LOG_ROW / 2;
    const paint = (path, fill) => window.paint_path(path, fill).absolute().top(0).left(0).size_full();
    const seg = ([a, b, k], y0, y1) => {
      if (a >= lanes || b >= lanes) return null;
      const p = PathBuilder.stroke(1.5).move_to(x(a), y0);
      if (a === b) p.line_to(x(b), y1);
      else p.cubic_bezier_to(x(b), y1, x(a), (y0 + y1) / 2, x(b), (y0 + y1) / 2);
      return paint(p.build(), color(k));
    };
    const cx0 = x(row.lane);
    const circle = (builder, r) => builder.move_to(cx0 + r, mid)
      .arc_to(r, r, 0, false, true, cx0 - r, mid).arc_to(r, r, 0, false, true, cx0 + r, mid).close().build();
    const dot = circle(PathBuilder.fill(), isHead ? 2.2 : row.merge ? 4 : 3.5);
    const ring = isHead ? circle(PathBuilder.stroke(1.5), 5.2) : null;
    // A cut edge ends in this row's upper half with a down arrow; a lane rising here starts under an up arrow.
    const head = (tx, ty, dir) => PathBuilder.stroke(1.8).move_to(tx - 5, ty - dir * 5.5).line_to(tx, ty).line_to(tx + 5, ty - dir * 5.5).build();
    const arrows = [];
    for (const [j, k] of row.tips) {
      if (j >= lanes) continue;
      arrows.push(paint(PathBuilder.stroke(1.5).move_to(x(j), 0).line_to(x(j), mid + 2).build(), color(k)));
      arrows.push(paint(head(x(j), mid + 2, 1), color(k)));
    }
    if (row.rise && row.rise[0] < lanes) {
      const [j, k] = row.rise;
      arrows.push(paint(PathBuilder.stroke(1.5).move_to(x(j), LOG_ROW).line_to(x(j), mid - 2).build(), color(k)));
      arrows.push(paint(head(x(j), mid - 2, -1), color(k)));
    }
    return div().relative().flex_none().w(6 + lanes * LANE_W).h(LOG_ROW)
      .children([
        ...arrows,
        ...row.top.map(s => seg(s, 0, mid)),
        ...row.bottom.map(s => seg(s, mid, LOG_ROW)),
        row.lane < lanes ? paint(dot, color(row.col)) : null,
        ring && row.lane < lanes ? paint(ring, color(row.col)) : null,
      ].filter(Boolean));
  }
  // Ref kinds as IntelliJ colors them: HEAD yellow, local branches green, remote ones purple, tags teal.
  refKinds(refs) {
    const remotes = this.log?.remotes ?? new Set();
    const out = [];
    // A remote's HEAD only says which branch it points at: left out, as IntelliJ does.
    for (const ref of refs.filter(r => !/^[^/\s]+\/HEAD$/.test(r))) {
      if (ref === "HEAD") out.push({ kind: "head", name: "HEAD" });
      else if (ref.startsWith("HEAD -> ")) { out.push({ kind: "head", name: "HEAD" }); out.push({ kind: "local", name: ref.slice(8) }); }
      else if (ref.startsWith("tag: ")) out.push({ kind: "tag", name: ref.slice(5) });
      else out.push({ kind: remotes.has(ref) ? "remote" : "local", name: ref });
    }
    return out;
  }
  // Tags pointing left in a stack: HEAD in front on the right, then local, remote and tag ones behind it to the left,
  // each filled with the row's background so the front one hides the ones behind.
  tagStack(C, kinds, bg) {
    const paint = (path, fill) => window.paint_path(path, fill).absolute().top(0).left(0).size_full();
    // IntelliJ's tag: a square corner up right with a hole, the point down left (a 24-unit outline, scaled).
    const k = 0.58;
    const shape = (builder, dx) => builder.add_polygon([[21, 12], [21, 3], [12, 3], [3, 12], [12, 21]].map(([x, y]) => [dx + x * k, y * k]), true).build();
    const hole = (dx) => PathBuilder.fill().move_to(dx + 16.4 * k + 1.3, 7.6 * k)
      .arc_to(1.3, 1.3, 0, false, true, dx + 16.4 * k - 1.3, 7.6 * k).arc_to(1.3, 1.3, 0, false, true, dx + 16.4 * k + 1.3, 7.6 * k).close().build();
    // The fill must be opaque, or the tags behind show through; a tinted row background is flattened first.
    const fill = opaque(bg, C.card);
    const paths = [];
    const order = ["head", "local", "remote", "tag"];
    const sorted = [...kinds].sort((a, b) => order.indexOf(a) - order.indexOf(b));
    const last = sorted.length - 1;
    for (let n = last; n >= 0; n--) {
      paths.push(paint(shape(PathBuilder.fill(), (last - n) * 5), fill));
      paths.push(paint(shape(PathBuilder.stroke(1.3), (last - n) * 5), this.refColor(C, sorted[n])));
      paths.push(paint(hole((last - n) * 5), this.refColor(C, sorted[n])));
    }
    return div().relative().flex_none().w(14 + (kinds.length - 1) * 5).h(14).children(paths);
  }
  refColor(C, kind) {
    const t = theme();
    return { head: t.blocked, local: t.done, remote: t.ansi5, tag: t.ansi6 }[kind] ?? C.muted;
  }
  refPill(C, ref) {
    const [k] = this.refKinds([ref]).filter(x => x.kind !== "head" || ref === "HEAD");
    if (!k) return null;
    const color = this.refColor(C, k.kind);
    return h_flex().flex_none().max_w(200).h(18).px(6).gap(4).items_center().rounded(4).bg(wash(color, C))
      .text_size(10).text_color(color)
      .child(svg(`mods/${MOD}/icons/tag.svg`).size(10).flex_none())
      .child(div().min_w(0).truncate().when(ref.startsWith("HEAD"), el => el.font_semibold()).child(k.name));
  }
  // The refs of a commit row, as IntelliJ shows them: stacked colored tags and the names in grey, a branch and its
  // remote twin as one "origin & develop"; the tooltip lists them all.
  refLabel(C, id, refs, bg) {
    const kinds = this.refKinds(refs);
    const local = kinds.filter(k => k.kind === "local").map(k => k.name);
    const remote = kinds.filter(k => k.kind === "remote").map(k => k.name);
    const parts = [];
    const paired = new Set();
    for (const name of local) {
      const twin = remote.find(r => r.slice(r.indexOf("/") + 1) === name);
      if (twin) { paired.add(twin); parts.push(`${twin.slice(0, twin.indexOf("/"))} & ${name}`); }
      else parts.push(name);
    }
    parts.push(...remote.filter(r => !paired.has(r)), ...kinds.filter(k => k.kind === "tag").map(k => k.name));
    const icons = [...new Set(kinds.map(k => k.kind))];
    // Narrow, so a long branch name never squeezes the subject; the tooltip has the full names.
    return h_flex().id(id).flex_none().max_w(170).gap(5).items_center().tooltip(kinds.map(k => k.name).join("\n"))
      .child(this.tagStack(C, icons, bg))
      .child(div().min_w(0).truncate().text_size(12).text_color(C.muted).child(parts.join(", ") || "HEAD"));
  }
  trackCount(C, id, text, color, tip, range) {
    return div().id(id).flex_none().px(3).rounded(4).font_family("Geist Mono").text_size(11).text_color(color).cursor_pointer()
      .hover(s => s.bg(wash(color, C))).tooltip(tip)
      .on_click((_e, cx) => { cx.stop_propagation(); setLogFilter({ refs: [range] }); })
      .child(text);
  }
  // Right-click menu of a branch in the Log tree. Remote branches only branch off.
  branchMenu(C) {
    const { name, ref, repo, current, local, upstream, root, overlay } = props();
    const remoteName = upstream.split("/")[0];
    const remoteBranch = upstream.slice(remoteName.length + 1);
    const dialog = (kind, height) => () => {
      closeOverlay(overlay);
      openOverlay({ mod: MOD, kind: "dialog", modal: true, width: 460, height,
        props: { role: "gitdialog", kind, name, current, local, root, upstream } });
    };
    // Push, update and checkout show as busy beside the branch until git returns.
    const act = (args, done, label) => () => {
      closeOverlay(overlay);
      queueGit({ root, args, done, name, label });
    };
    const fav = (favorites({ worktrees: [{ path: repo }] })).includes(ref);
    const favItem = { label: fav ? "Remove from Favorites" : "Add to Favorites", run: () => { closeOverlay(overlay); toggleFavorite(repo, ref); } };
    const items = [
      { label: `New Branch from '${name}'…`, run: dialog("branch", 190) },
      { label: `New Worktree from '${name}'…`, run: dialog("worktree", 250) },
    ];
    // Checkout switches the shown worktree's folder to that branch; a remote one gets a local tracking branch.
    if (!current) items.push({ label: `Checkout '${name}'`,
      run: local ? act(["checkout", name], `Checked out ${name}`, "Checking out…")
        : act(["checkout", "--track", name], `Checked out ${name.replace(/^[^/]+\//, "")}`, "Checking out…") });
    if (!local) items.push(null, favItem, null, { label: `Delete '${name}' on the remote…`, danger: true, run: dialog("delete", 190) });
    if (local) items.push(
      null,
      { label: "Update", disabled: !upstream, tip: upstream ? `Fast-forward from ${upstream}` : "No tracked branch",
        run: current ? act(["pull", "--ff-only"], `Updated ${name}`, "Updating…")
          : act(["fetch", remoteName, `${remoteBranch}:${name}`], `Updated ${name}`, "Updating…") },
      { label: upstream ? `Push to '${upstream}'` : "Push…",
        run: upstream ? act(["push", remoteName, `${name}:${remoteBranch}`], `Pushed ${name}`, "Pushing…")
          : act(["push", "-u", "origin", name], `Pushed ${name} to origin`, "Pushing…") },
      null,
      { label: "Rename…", run: dialog("rename", 190) },
      ...(current ? [] : [{ label: "Delete", danger: true, run: dialog("delete", 170) }]),
      null,
      favItem);
    return v_flex().w_full().p(6).gap(1).bg(C.bg).text_color(C.ink)
      .children(items.map((it, i) => it == null
        ? div().flex_none().h(1).mx(6).my(3).bg(C.line)
        : h_flex().id(`branch-item-${i}`).flex_none().h(30).px(10).items_center().rounded(5).text_size(13)
          .text_color(it.disabled ? C.dim : it.danger ? C.danger : C.ink)
          .when(!!it.tip, el => el.tooltip(it.tip))
          .when(!it.disabled, el => el.cursor_pointer().hover(s => s.bg(C.sel)).on_click(it.run))
          .child(div().truncate().child(it.label))));
  }
  // Name prompts and the delete confirmation for the branch menu. Errors stay in the dialog.
  gitDialog(C) {
    const { kind, name, root, local, overlay } = props();
    // A remote branch is deleted on its remote: "origin/feat/x" is `git push origin --delete feat/x`.
    const remote = kind === "delete" && local === false;
    const g = gitState();
    const title = { branch: `New branch from '${name}'`, worktree: `New worktree from '${name}'`,
      rename: `Rename '${name}'`, delete: remote ? `Delete '${name}' on the remote?` : `Delete '${name}'?` }[kind];
    // The board copy runs the command: a dialog does not get to finish work it waits on. It closes the dialog on
    // success; a failure comes back through the shared results.
    const result = this.jobId ? (shared(GIT_RESULTS_KEY) ?? {})[this.jobId] : null;
    const busy = !!this.jobId && !result;
    const error = result && !result.ok ? result.message || "git failed without a message." : null;
    const canForce = !!error && kind === "delete" && !remote;
    const go = (force) => {
      const value = this.nameInput?.value().trim();
      if (busy || (kind !== "delete" && !value)) return;
      // Only this dialog's command is built: the others read fields a delete dialog doesn't have.
      const args = {
        branch: () => ["branch", value, name],
        worktree: () => ["worktree", "add", "-b", value, this.pathInput?.value().trim() || worktreePath(g, value), name],
        rename: () => ["branch", "-m", name, value],
        delete: () => remote ? ["push", name.split("/")[0], "--delete", name.slice(name.indexOf("/") + 1)] : ["branch", force ? "-D" : "-d", name],
      }[kind]();
      const done = { branch: `Created ${value}`, worktree: `Created worktree ${value}`, rename: `Renamed to ${value}`, delete: `Deleted ${name}` }[kind];
      this.jobId = `${Date.now()}-${Math.random()}`;
      queueGit({ id: this.jobId, root, args, done, name, label: kind === "delete" ? "Deleting…" : "Working…", overlay });
    };
    const button = (id, label, primary, onClick) => h_flex().id(id).h(30).px(14).items_center().rounded(6).cursor_pointer()
      .text_size(12).font_semibold()
      .bg(primary ? (kind === "delete" ? C.danger : C.accent) : C.card).text_color(primary ? C.card : C.ink)
      .when(!primary, el => el.border(1).border_color(C.line))
      .hover(s => s.opacity(0.85)).on_click(onClick).child(label);
    const field = (label, state) => v_flex().gap(4)
      .child(div().text_size(11).text_color(C.muted).child(label))
      .child(div().h(32).px(10).flex().items_center().rounded(6).bg(C.card).border(1).border_color(C.input).text_size(13)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Input.new(state)));
    return v_flex().size_full().p(18).gap(12).bg(C.bg).text_color(C.ink)
      .child(div().text_size(14).font_semibold().child(title))
      .when(kind === "delete", el => el.child(div().text_size(12).text_color(C.muted)
        .child(remote ? "The branch goes from the remote for everyone; local branches stay."
          : "Only the local branch goes; a branch with unmerged commits asks again.")))
      .when(!!this.nameInput, el => el.child(field(kind === "rename" ? "New name" : "Branch name", this.nameInput)))
      .when(!!this.pathInput, el => el.child(field("Folder", this.pathInput)))
      .when(!!error, el => el.child(div().text_size(11).text_color(C.danger).child(error)))
      .child(div().flex_1())
      .child(h_flex().gap(8).justify_end()
        .child(button("git-cancel", "Cancel", false, () => closeOverlay(overlay)))
        .when(canForce, el => el.child(button("git-force", busy ? "Working…" : "Delete anyway", true, (_e, cx) => { go(true); cx.notify(); })))
        .when(!canForce, el => el.child(button("git-ok", busy ? "Working…" : { branch: "Create", worktree: "Create", rename: "Rename", delete: "Delete" }[kind],
          true, (_e, cx) => { go(false); cx.notify(); }))));
  }
  // The ref tree: all branches, HEAD, then Local, Remote and Tags, grouped by "/" folders.
  // The ref tree: HEAD, then Local, Remote and Tags in "/" folders. Starred refs come first in their folder.
  refRows() {
    const refs = this.log?.refs ?? [];
    const q = (this.refSearch?.value() ?? "").trim().toLowerCase();
    this.refCollapsed ??= new Set(["Tags"]);
    this.refOpen ??= new Set(["Remote/origin"]);
    const favs = favorites(gitState());
    const rows = [];
    if (refs.some(r => r.head) && !q) rows.push({ kind: "ref", key: "HEAD", ref: "HEAD", label: "HEAD (Current Branch)", depth: 0, icon: null });
    for (const [title, prefix] of [["Local", "refs/heads/"], ["Remote", "refs/remotes/"], ["Tags", "refs/tags/"]]) {
      const iconOf = (r) => favs.includes(r.name) ? "star" : title === "Tags" ? "tag" : "branch";
      const make = (r, label, depth) => ({ kind: "ref", key: r.name, ref: r.name, label, short: r.short, depth, head: r.head, icon: iconOf(r),
        local: title === "Local", remote: title === "Remote", upstream: r.upstream, ahead: r.ahead, behind: r.behind });
      const list = refs.filter(r => r.name.startsWith(prefix)).map(r => ({ ...r, short: r.name.slice(prefix.length) }))
        .filter(r => matches(q, r.short));
      if (!list.length) continue;
      rows.push({ kind: "group", key: title, label: title, depth: 0 });
      if (q) {
        for (const r of list) rows.push(make(r, r.short, 1));
        continue;
      }
      if (this.refCollapsed.has(title)) continue;
      const node = () => ({ dirs: new Map(), refs: [] });
      const root = node();
      for (const r of list) {
        const parts = r.short.split("/");
        let n = root;
        for (const part of parts.slice(0, -1)) {
          if (!n.dirs.has(part)) n.dirs.set(part, node());
          n = n.dirs.get(part);
        }
        n.refs.push({ ...r, leaf: parts[parts.length - 1] });
      }
      const byName = (x, y) => x.leaf.localeCompare(y.leaf);
      const walk = (n, path, depth) => {
        for (const r of n.refs.filter(r => favs.includes(r.name)).sort(byName)) rows.push(make(r, r.leaf, depth));
        for (const [name, d] of [...n.dirs].sort((x, y) => x[0].localeCompare(y[0]))) {
          const key = `${title}/${path}${name}`;
          rows.push({ kind: "group", key, label: name, depth, folder: true });
          if (this.refOpen.has(key)) walk(d, `${path}${name}/`, depth + 1);
        }
        for (const r of n.refs.filter(r => !favs.includes(r.name)).sort(byName)) rows.push(make(r, r.leaf, depth));
      };
      walk(root, "", 1);
    }
    return rows;
  }
  commitPanel(C) {
    const c = this.commitAt(this.logSel);
    if (!c) return this.empty(C, "Select a commit to see its changes.");
    const d = this.commit?.hash === c.hash ? this.commit : null;
    const g = gitState();
    this.commitCollapsed ??= new Set();
    const more = d?.body ? d.body.split("\n").slice(1).join("\n").trim() : "";
    const open = this.commitFile?.hash === c.hash ? this.commitFile.path : null;
    const sel = C.sel;
    // A virtual list: a commit can change thousands of files, and drawing each row overran the render.
    // Its rows take no handlers of their own; the list reports the key of the row pressed.
    const fileRow = (f, depth) => h_flex().h(COMMIT_ROW - 1).pl(8 + depth * TREE_STEP + TREE_FILE).pr(8).gap(8)
      .items_center().rounded(5).cursor_pointer().bg(open === f.path ? sel : C.card).hover(s => s.bg(open === f.path ? sel : C.bar))
      .child(div().w(14).flex_none().font_family("Geist Mono").text_size(11).font_semibold().text_color(markColor(f.mark)).child(f.mark))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(C.ink).child(f.path.split("/").pop()))
      .children(fileCounts(C, f));
    const dirRow = (r) => h_flex().h(COMMIT_ROW - 1).pl(8 + r.depth * TREE_STEP).pr(8).gap(6).items_center()
      .rounded(5).cursor_pointer().hover(s => s.bg(C.bar)).text_size(12)
      .child(svg(`mods/${MOD}/icons/${this.commitCollapsed.has(r.path) ? "chevron-right" : "chevron-down"}.svg`)
        .size(11).text_color(C.dim).flex_none())
      .child(svg(`mods/${MOD}/icons/folder.svg`).size(13).text_color(C.accent).flex_none())
      .child(div().flex_shrink(1).min_w(0).truncate().text_color(C.ink).child(r.label))
      .child(div().flex_none().text_size(11).text_color(C.muted).child(`${r.count} file${r.count === 1 ? "" : "s"}`));
    return v_flex().size_full()
      .child(v_flex().flex_none().p(14).gap(8).border_b(1).border_color(C.line)
        .child(div().text_size(13).font_semibold().text_color(C.ink).child(c.subject))
        .when(!!more, el => el.child(div().text_size(12).text_color(C.muted).child(more)))
        .child(h_flex().gap(8).items_center().text_size(12)
          .child(div().id("commit-hash").flex_none().font_family("Geist Mono").text_color(C.accent).cursor_pointer()
            .tooltip("Copy the full hash").on_click((_e, cx) => cx.write_to_clipboard(c.hash)).child(c.hash.slice(0, 8)))
          .child(div().flex_none().text_color(C.ink).child(c.author))
          .when(!!d?.email, el => el.child(div().min_w(0).truncate().text_color(C.muted).child(`<${d.email}>`))))
        .child(div().text_size(12).text_color(C.muted).child(logDate(c.time)))
        .when(this.refKinds(c.refs).length > 0, el => el.child(h_flex().flex_wrap().gap(4)
          .children(c.refs.map(r => this.refPill(C, r)).filter(Boolean)))))
      .child(v_flex().flex_1().min_h(0).p(6).gap(1)
        .when(!d?.files, el => el.child(div().p(8).text_size(12).text_color(C.muted).child("Loading…")))
        .when(!!d?.files, el => {
          const rows = this.changeTree(d.files, this.commitCollapsed);
          const keyOf = (r) => r.dir ? `d\t${r.path}` : `f\t${r.file.path}`;
          const byKey = new Map(rows.map(r => [keyOf(r), r]));
          return el
            .child(div().flex_none().px(8).py(4).text_size(11).text_color(C.muted).child(`${d.files.length} file${d.files.length === 1 ? "" : "s"} changed`))
            .child(v_virtual_list("commit-files", rows.length, COMMIT_ROW, (k) => keyOf(rows[k]),
              (range) => rows.slice(range.start, range.end).map(r => r.dir ? dirRow(r) : fileRow(r.file, r.depth)))
              .flex_1()
              .on_item_click((key, cx) => {
                const r = byKey.get(key);
                if (!r) return;
                if (!r.dir) this.openCommitFile(r.file, cx);
                else if (this.commitCollapsed.has(r.path)) this.commitCollapsed.delete(r.path);
                else this.commitCollapsed.add(r.path);
                cx.notify();
              })
              .on_item_secondary_click((key, e, cx) => {
                const r = byKey.get(key);
                if (r && !r.dir) this.openPathMenu(e, `${g.root}/${r.file.path}`, cx);
              }));
        }));
  }
  logView(C) {
    const g = gitState();
    if (!this.folder) return this.empty(C, "No agent folder yet. Focus an agent, or pick one above.");
    if (g.folder !== this.folder) return this.loading(C);
    if (!g.root) return this.empty(C, `${tilde(this.folder)} is not a git repository.`);
    const log = this.log;
    const all = log?.commits ?? [];
    const f = logFilter();
    // Text, author and path filters show the matching commits without the graph: their lanes would not join up.
    const text = (this.logSearch?.value() ?? "").trim();
    let test = null;
    if (text && f.regex) { try { const re = new RegExp(text, f.cs ? "" : "i"); test = (s) => re.test(s); } catch { test = () => false; } }
    else if (text) { const t = f.cs ? text : text.toLowerCase(); test = (s) => (f.cs ? s : s.toLowerCase()).includes(t); }
    // The filtered list is kept until the history or a filter changes, not rebuilt on every render.
    const memo = `${text}|${f.regex}|${f.cs}|${f.users.join(",")}`;
    if (this.logShownFor !== all || this.logShownKey !== memo) {
      const hash = text.toLowerCase();
      const users = new Set(f.users);
      this.logShown = all.flatMap((c, i) =>
        (!test || test(c.subject) || c.hash.startsWith(hash)) && (!users.size || users.has(c.author)) ? [i] : []);
      this.logShownPos = new Map(this.logShown.map((i, k) => [i, k]));
      this.logShownFor = all;
      this.logShownKey = memo;
    }
    const shown = this.logShown;
    const graph = !text && !f.users.length && !f.paths.length;
    // One width for the whole list, so the subjects don't move while scrolling.
    const lanesWide = graph ? Math.min(10, log?.maxWidth ?? 1) : 0;
    const sel = C.sel;
    const onHead = wash(C.accent, C, "12");
    const row = (i, lanes) => {
      const c = all[i];
      const selected = this.logSel === c.hash;
      const tint = selected ? sel : log.onHead?.has(c.hash) ? onHead : C.card;
      // A row with an arrow lights its graph under the pointer, to show the arrow can be followed.
      const arrow = lanes && log.rows[i].arrow && log.rows[i].arrow.lane < lanes ? log.rows[i].arrow : null;
      return h_flex().h(LOG_ROW).pr(10).gap(8).items_center().rounded(4)
        .bg(tint).hover(s => s.bg(selected ? sel : C.bar))
        .child(lanes
          ? div().relative().flex_none()
            .child(this.graphCell(log.rows[i], lanes, c.hash === log.head))
            .when(!!arrow, el => el.child(div().id(`arrow-${c.hash}`).absolute().top(1).bottom(1).left(9 + arrow.lane * LANE_W - 8).w(16).rounded(4)
              .cursor_pointer().hover(s => s.bg(wash(C.accent, C, "33"))).tooltip("Go to the linked commit")))
          : div().w(10).flex_none())
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(c.parents.length > 1 ? C.muted : C.ink).child(c.subject))
        .when(this.refKinds(c.refs).length > 0, el => el.child(this.refLabel(C, `refs-${c.hash}`, c.refs, tint)))
        .child(div().w(140).flex_none().truncate().text_size(12).text_color(C.muted).child(c.author))
        .child(div().w(150).flex_none().text_size(12).text_color(C.muted).child(logDate(c.time)));
    };
    const busy = shared(GIT_BUSY_KEY) ?? {};
    const refRow = (r) => {
      const selected = this.refSel === r.key;
      const open = r.kind === "group" && (r.folder ? this.refOpen.has(r.key) : !this.refCollapsed.has(r.key));
      return h_flex().id(`ref-${r.kind}-${r.key}`).h(24).flex_none().pl(8 + r.depth * 14).pr(8).gap(6).items_center()
        .rounded(5).cursor_pointer().bg(selected ? sel : C.card).hover(s => s.bg(selected ? sel : C.bar))
        .text_size(12).text_color(r.kind === "group" && !r.folder ? C.muted : C.ink)
        .on_click((_e, cx) => {
          if (r.kind === "group") {
            const set = r.folder ? this.refOpen : this.refCollapsed;
            (r.folder ? open : !open) ? set.delete(r.key) : set.add(r.key);
          } else { this.refSel = r.key; this.jumpToRef(r, cx); }
          cx.notify();
        })
        // A double click filters the log to that ref, as the Branch filter does.
        .when(r.kind === "ref" && r.key !== "HEAD", el => el.on_mouse_down("left", (e) => { if (e.click_count === 2) setLogFilter({ refs: [r.ref] }); }))
        .child(r.kind === "group"
          ? svg(`mods/${MOD}/icons/${open ? "chevron-down" : "chevron-right"}.svg`).size(11).text_color(C.dim).flex_none()
          : div().size(11).flex_none())
        .when(r.kind === "group" && !!r.folder, el => el.child(svg(`mods/${MOD}/icons/folder.svg`).size(13).text_color(C.accent).flex_none()))
        .when(r.kind === "ref" && !!r.icon, el => el.child(svg(`mods/${MOD}/icons/${r.icon}.svg`).size(12)
          .text_color(r.icon === "star" ? theme().blocked : r.head ? C.accent : C.muted).flex_none()))
        // The name keeps its room; the tracked branch on the right gives way first.
        .child(div().flex_shrink(0).max_w(220).truncate().when(!!r.head, el => el.font_semibold()).child(r.label))
        .child(div().flex_1())
        .when(r.kind === "ref" && !!busy[r.short], el => el.child(div().flex_none().text_size(11).text_color(C.accent)
          .loop("opacity", { from: 0.35, to: 1, period: 900 }).child(busy[r.short])))
        // Commits to push (↗, green) and to pull (↙, blue); a click shows just those commits.
        .when(!!r.ahead && !busy[r.short], el => el.child(this.trackCount(C, `ahead-${r.key}`, `↗${r.ahead}`, theme().done,
          `${r.ahead} commit${r.ahead === 1 ? "" : "s"} to push`, `${r.upstream}..${r.ref}`)))
        .when(!!r.behind && !busy[r.short], el => el.child(this.trackCount(C, `behind-${r.key}`, `↙${r.behind}`, C.accent,
          `${r.behind} commit${r.behind === 1 ? "" : "s"} to pull`, `${r.ref}..${r.upstream}`)))
        .when(!!r.upstream, el => el.child(div().flex_shrink(1).min_w(0).truncate().text_size(11).text_color(C.dim).child(r.upstream)))
        .when(r.kind === "ref" && (r.local || r.remote), el => el.on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          const g = gitState();
          // Items and separators as branchMenu builds them: 31 and 7 px each.
          const [items, seps] = r.local ? (r.head ? [6, 3] : [8, 3]) : [5, 2];
          openOverlay({ mod: MOD, kind: "popup", at: "pointer", width: 320, height: items * 31 + seps * 7 + 12,
            props: { role: "branchmenu", name: r.short, ref: r.ref, repo: repoKey(g), current: !!r.head, local: !!r.local, upstream: r.upstream ?? "",
              root: g.root } });
        }));
    };
    const tree = this.panel(C).size_full().p(6).gap(2)
      .child(searchField(C, this.refSearch))
      .child(v_flex().id("refs").flex_1().min_h(0).overflow_y_scrollbar().gap(1).children(this.refRows().map(refRow)));
    const toggle = (id, label, on, tip, change) => div().id(id).flex_none().px(4).rounded(4).font_family("Geist Mono").text_size(11)
      .cursor_pointer().tooltip(tip).text_color(on ? C.accent : C.muted).bg(on ? wash(C.accent, C) : C.card)
      .hover(s => s.text_color(C.ink)).on_click(() => setLogFilter(change)).child(label);
    const chipFor = (field, label, value, clear) => h_flex().id(`log-filter-${field}`).flex_none().h(26).px(8).gap(4).items_center()
      .rounded(5).cursor_pointer().text_size(12).hover(s => s.bg(C.bar))
      .on_click(() => {
        const height = field === "date" ? 210 : 380;
        openDropdown({ mod: MOD, kind: "popup", at: "pointer", width: 320, height, props: { role: "logfilter", field, height } });
      })
      .child(div().text_color(C.muted).child(value ? `${label}:` : label))
      .when(!!value, el => el.child(div().max_w(180).truncate().text_color(C.ink).child(value))
        .child(xButton(C, `log-filter-clear-${field}`, `Clear the ${label.toLowerCase()} filter`, () => setLogFilter(clear), 18)))
      .when(!value, el => el.child(div().text_size(10).text_color(C.muted).child("▾")));
    const toolbar = h_flex().flex_none().h(36).px(4).gap(4).items_center()
      .child(h_flex().w(280).flex_none().h(28).px(8).gap(6).items_center().rounded(6).bg(C.card).border(1).border_color(C.input)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(svg(`mods/${MOD}/icons/search.svg`).size(13).text_color(C.muted).flex_none())
        .child(div().flex_1().min_w(0).text_size(12).when(!!this.logSearch, el => el.child(Input.new(this.logSearch))))
        .child(toggle("log-regex", ".*", f.regex, "Regular expression", { regex: !f.regex }))
        .child(toggle("log-case", "Cc", f.cs, "Match case", { cs: !f.cs })))
      .child(chipFor("branch", "Branch", f.refs.length === 1 ? shortRef(f.refs[0]) : f.refs.length ? `${f.refs.length} branches` : null, { refs: [] }))
      .child(chipFor("user", "User", f.users.length === 1 ? f.users[0] : f.users.length ? `${f.users.length} users` : null, { users: [] }))
      .child(chipFor("date", "Date", SINCE.find(([v]) => v === f.since)?.[1] ?? null, { since: null }))
      .child(chipFor("paths", "Paths", f.paths.length === 1 ? f.paths[0] : f.paths.length ? `${f.paths.length} paths` : null, { paths: [] }))
      .child(div().flex_1())
      .child(iconButton(C, "git-fetch", this.fetching ? "Fetching…" : "Fetch all remotes", "fetch", (_e, cx) => this.fetchAll(g.root, cx)));
    // Up and Down move the selection a commit at a time, as a click does, and keep it in view.
    const step = (by, cx) => {
      if (!shown.length) return;
      const k = Math.max(0, Math.min(shown.length - 1, this.shownAt(this.logSel) < 0 ? 0 : this.shownAt(this.logSel) + by));
      this.selectCommit(all[shown[k]].hash, cx);
      this.logScroll?.scroll_to_item(k);
      cx.notify();
    };
    const commits = this.panel(C).size_full().p(4)
      .when(!!this.treeFocus, el => el.track_focus(this.treeFocus))
      .on_key_down((e, cx) => {
        const by = { up: -1, down: 1, pageup: -LOG_PAGE, pagedown: LOG_PAGE }[e.keystroke];
        if (!by) return;
        cx.stop_propagation();
        step(by, cx);
      })
      .child(toolbar)
      .child(!log?.commits
        ? this.empty(C, "Loading…")
        : shown.length === 0
          ? this.empty(C, text || f.users.length || f.paths.length || f.refs.length || f.since ? "No commit matches." : "No commits yet.")
          // A press in the graph of a row with an arrow follows the arrow to the commit at its other end. The press is
          // caught on a wrapper: Herdr wires pointer handlers on plain elements, not on the list itself.
          : v_flex().flex_1().min_h(0).on_mouse_down("left", (e) => { this.logPressX = e.local_position?.x ?? 999; })
            .child(v_virtual_list("log", shown.length, LOG_ROW, (k) => all[shown[k]].hash, (range) => {
            return shown.slice(range.start, range.end).map(i => row(i, lanesWide));
          })
            .flex_1().when(!!this.logScroll, el => el.track_scroll(this.logScroll))
            .on_item_click((hash, cx) => {
              this.treeFocus?.focus();
              const i = log.index.get(hash);
              const a = lanesWide ? log.rows[i]?.arrow : null;
              const target = a && Math.abs((this.logPressX ?? 999) - (9 + a.lane * LANE_W)) <= 8 ? a.to : null;
              if (target && log.index.has(target)) this.jumpToHash(target, cx);
              else this.selectCommit(hash, cx);
              cx.notify();
            })))
      .when(all.length >= LOG_MAX || !log?.full, el => el.child(div().flex_none().px(8).py(4).text_size(11).text_color(C.muted)
        .child(log?.full ? `Showing the latest ${LOG_MAX} commits.` : `Loading the whole history… ${all.length} commits so far.`)));
    const key = targetAgent()?.address ?? "none";
    const saved = (shared(WIDTHS_KEY) ?? {})[key]?.log ?? {};
    // A file picked in the details opens its diff in a fourth panel; the group gets its own id, so both layouts keep their sizes.
    const file = this.commitFile?.hash === this.logSel ? this.commitFile : null;
    const details = this.panel(C).size_full().child(this.commitPanel(C));
    const diff = file && this.panel(C).size_full()
      .child(this.panelHeader(C, `${g.root}/${file.path}`, [badge(file.mark), ...fileCounts(C, file)])
        .child(xButton(C, "commit-diff-close", "Close the diff", (_e, cx) => { this.commitFile = null; cx.notify(); })))
      .child(file.lines ? this.diffList(C, "commit-diff", file.lines) : file.sides ? this.sidesView(C, file.sides) : this.empty(C, file.note ?? "Loading…"));
    const panel = (size, min, max, child, pad) => {
      const p = size == null ? resizable_panel() : resizable_panel().size(size).size_range(min, max);
      return p.child(div().size_full().when(pad === "r", el => el.pr(6)).when(pad === "x", el => el.px(6)).when(pad === "l", el => el.pl(6)).child(child));
    };
    const keep = (name) => (sizes) => saveWidth(key, name, name === "log"
      ? { left: Math.round(sizes[0]), right: Math.round(sizes[2]) }
      : { left: Math.round(sizes[0]), right: Math.round(sizes[2]), diff: Math.round(sizes[3]) });
    const saved4 = (shared(WIDTHS_KEY) ?? {})[key]?.logDiff ?? {};
    return v_flex().size_full().px(24).pt(14).pb(16).bg(C.bg)
      .child(file
        ? h_resizable(`log-diff-${key}`).flex_1().min_h(0).on_resize(keep("logDiff"))
          .child(panel(saved4.left ?? 220, 140, 600, tree, "r"))
          .child(panel(null, 0, 0, commits, "x"))
          .child(panel(saved4.right ?? 320, 220, 900, details, "x"))
          .child(panel(saved4.diff ?? 560, 280, 1400, diff, "l"))
        : h_resizable(`log-${key}`).flex_1().min_h(0).on_resize(keep("log"))
          .child(panel(saved.left ?? 260, 160, 600, tree, "r"))
          .child(panel(null, 0, 0, commits, "x"))
          .child(panel(saved.right ?? 380, 240, 900, details, "l")));
  }
  // `git fetch --all --prune`, one at a time. The button toasts the outcome; the fetch on opening Log is quiet.
  fetchAll(root, cx, quiet = false) {
    if (this.fetching || !root) return;
    this.fetching = true;
    cx.notify();
    cx.spawn(async (cx) => {
      await gitRun(root, ["fetch", "--all", "--prune"], quiet ? null : "Fetched", quiet);
      this.fetching = false;
      cx.notify();
    });
  }
  // Row two of the header on Log: the worktree and the repository path. The filters sit over the commit list.
  logBar(C) {
    const g = gitState();
    return h_flex().h(28).gap(10).items_center()
      .child(this.worktreePicker(C))
      .child(div().font_family("Geist Mono").text_size(11).text_color(C.dim).truncate().child(tilde(g.root ?? viewFolder() ?? "")));
  }
  // The popups of the Log filters: any refs, any authors, one start date, any top-level paths.
  logFilterPopup(C) {
    const { field, overlay, height } = props();
    const f = logFilter();
    const meta = shared(LOG_META_KEY) ?? { refs: [], authors: [] };
    const q = (this.filterSearch?.value() ?? "").trim().toLowerCase();
    const sel = C.sel;
    const box = (checked) => checkBox(C, checked);
    const row = (id, onClick, selected) => h_flex().id(id).flex_none().h(30).px(10).gap(8).items_center().rounded(5).cursor_pointer()
      .text_size(12).bg(selected ? sel : C.bg).hover(s => s.bg(selected ? sel : C.selected)).on_click(onClick);
    const toggleIn = (list, v) => list.includes(v) ? list.filter(x => x !== v) : [...list, v];
    let items = [];
    if (field === "branch") {
      items = meta.refs.filter(r => matches(q, shortRef(r))).slice(0, 300).map(r => row(`f-${r}`, () => setLogFilter({ refs: toggleIn(f.refs, r) }), false)
        .child(box(f.refs.includes(r)))
        .child(svg(`mods/${MOD}/icons/${r.startsWith("refs/tags/") ? "tag" : "branch"}.svg`).size(12).text_color(C.muted).flex_none())
        .child(div().flex_1().min_w(0).truncate().child(shortRef(r))));
    } else if (field === "user") {
      items = meta.authors.filter(a => matches(q, a)).map(a => row(`f-${a}`, () => setLogFilter({ users: toggleIn(f.users, a) }), false)
        .child(box(f.users.includes(a))).child(div().flex_1().min_w(0).truncate().child(a)));
    } else if (field === "date") {
      items = [[null, "Any time"], ...SINCE].map(([v, label]) => row(`f-${label}`, () => { setLogFilter({ since: v }); closeOverlay(overlay); }, f.since === v)
        .child(div().flex_1().child(label)));
    } else {
      // No search: the picked paths deeper down first, so they can be unpicked, then the top level.
      // A search: every tracked folder and file whose path has it, folders first.
      const top = this.pathEntries ?? [];
      const shown = q
        ? (this.pathAll ?? top).filter(e => matches(q, e.name)).slice(0, 300)
        : [...f.paths.filter(p => !top.some(e => e.name === p)).map(name => ({ name, dir: !!this.pathAll?.some(e => e.dir && e.name === name) })), ...top];
      items = shown.map(e => row(`f-${e.name}`, () => setLogFilter({ paths: toggleIn(f.paths, e.name) }), false)
        .child(box(f.paths.includes(e.name)))
        .child(svg(`mods/${MOD}/icons/${e.dir ? "folder" : "file"}.svg`).size(12).text_color(e.dir ? C.accent : C.muted).flex_none())
        .child(div().flex_1().min_w(0).truncate().child(e.name)));
    }
    // An explicit height: without one the scroll list (flex_1) collapses to nothing.
    return v_flex().w_full().h(height ?? 380).p(6).gap(2).bg(C.bg).text_color(C.ink)
      .when(!!this.filterSearch, el => el.child(searchField(C, this.filterSearch).mt(4)))
      .child(v_flex().id("filter-items").flex_1().min_h(0).overflow_y_scrollbar().gap(1)
        .when(!items.length, el => el.child(div().px(10).py(10).text_size(12).text_color(C.muted)
          .child(field === "paths" && !this.pathEntries ? "Loading…" : "Nothing matches.")))
        .children(items));
  }
  // Branch of the shown folder; with more than one worktree it opens a list of them.
  worktreePicker(C) {
    const g = gitState();
    if (!g.root) return div().flex_none();
    const many = g.worktrees.length > 1;
    return h_flex().id("worktree-picker").h(28).px(10).gap(6).items_center().rounded(6).flex_none()
      .bg(C.card).border(1).border_color(C.line).font_family("Geist Mono").text_size(11).text_color(C.ink)
      .when(many, el => el.cursor_pointer().hover(s => s.border_color(C.input)).tooltip("Switch worktree")
        .on_click(() => openDropdown({ mod: MOD, props: { role: "worktrees" }, kind: "popup", width: 520,
          height: worktreesPopupHeight(), at: { x: 24, y: row2Y() } })))
      .child(svg(`mods/${MOD}/icons/branch.svg`).size(12).text_color(C.muted))
      .child(g.branch || "detached")
      .when(many, el => el.child(div().font_family("Geist").text_color(C.muted).child(`${g.worktrees.length} worktrees ▾`)));
  }
  worktreesPopup(C) {
    const overlay = props().overlay;
    const a = targetAgent();
    const g = gitState();
    const own = agentFolder(a);
    const q = (this.wtSearch?.value() ?? "").trim().toLowerCase();
    const shown = g.worktrees.filter(w => !q || w.branch.toLowerCase().includes(q) || w.path.toLowerCase().includes(q));
    return v_flex().w_full().h(worktreesPopupHeight()).p(6).gap(2).bg(C.bg).text_color(C.ink)
      .child(h_flex().flex_none().px(10).pt(6).pb(2).items_center().text_size(10).text_color(C.muted)
        .child(div().flex_1().child("WORKTREES")).child(q ? `${shown.length} of ${g.worktrees.length}` : String(g.worktrees.length)))
      .when(!!this.wtSearch, el => el.child(searchField(C, this.wtSearch)))
      .child(v_flex().id("worktree-list").flex_1().min_h(0).overflow_y_scrollbar().gap(2)
      .when(shown.length === 0, el => el.child(div().px(10).py(12).text_size(12).text_color(C.muted).child("No worktree matches.")))
      .children(shown.map(w => {
        const selected = w.path === g.root;
        return h_flex().id(`wt-${w.path}`).h(48).flex_none().px(10).gap(10).items_center().rounded(6).cursor_pointer()
          .bg(selected ? C.selected : C.bg).hover(s => s.bg(C.selected))
          .on_click(() => {
            // Back to the agent's own worktree drops the pick.
            const mine = own && (own === w.path || own.startsWith(w.path + "/"));
            setShared(WORKTREE_KEY, mine || !a ? null : { address: a.address, path: w.path });
            closeOverlay(overlay);
          })
          .child(svg(`mods/${MOD}/icons/branch.svg`).size(13).text_color(C.accent).flex_none())
          .child(v_flex().flex_1().min_w(0).gap(2)
            .child(div().font_family("Geist Mono").text_size(12).font_semibold().child(w.branch || "detached"))
            .child(div().font_family("Geist Mono").text_size(11).text_color(C.muted).truncate().child(tilde(w.path))))
          .when(!!own && (own === w.path || own.startsWith(w.path + "/")), el => el.child(div().text_size(10).text_color(C.accent).flex_none().child("AGENT")))
          .when(selected, el => el.child(div().text_size(13).text_color(C.accent).child("✓")));
      })));
  }
  viewSwitch(C) {
    const v = view();
    const changed = gitState().files.length;
    // The count sits on the corner of Changes, partly over the word, so the switch never changes width.
    const tab = (key, label, file) => h_flex().id(`view-${key}`).relative().h(28).pl(12).pr(key === "changes" ? 16 : 12)
      .gap(6).items_center().rounded(5)
      .bg(v === key ? C.selected : C.bg).text_size(12).font_medium().text_color(v === key ? C.accent : C.muted)
      .cursor_pointer().hover(s => s.text_color(v === key ? C.accent : C.ink))
      .on_click(() => setShared(VIEW_KEY, key))
      .child(svg(`mods/${MOD}/icons/${file}.svg`).size(13)).child(label)
      .when(key === "changes" && changed > 0, el => el.child(div().absolute().top(1).right(2).h(13).px(3).rounded(7)
        .flex().items_center().bg(wash(theme().blocked, C, "40")).font_family("Geist Mono").text_size(9).font_semibold()
        .text_color(theme().blocked).child(changed > 99 ? "99+" : String(changed))));
    return h_flex().p(3).gap(2).items_center().rounded(8).bg(C.bg).border(1).border_color(C.line).flex_none()
      .child(tab("board", "Board", "view-board"))
      .child(tab("files", "Files", "folder"))
      .child(tab("log", "Log", "commit"))
      .child(tab("changes", "Changes", "branch"));
  }
  projectFilterLabel(withAgents = agentProjects()) {
    const picked = filter().projects;
    if (!picked) return "All projects";
    const names = withAgents.filter(r => picked.includes(r.folder)).map(r => r.name);
    return names.length === 0 ? "No projects" : names.length === 1 ? names[0] : `${names.length} projects`;
  }
  projectFilterPopup(C) {
    return this.checkList(C, "PROJECTS WITH AGENTS", "projects",
      agentProjects().map(r => ({ key: r.folder, name: r.name, sub: tilde(r.folder) || "~", count: r.agents.length })));
  }
  // A filter list with a checkbox per item. Checking every item goes back to "all", so new items show too.
  checkList(C, title, field, list) {
    const picked = filter()[field];
    const on = (key) => !picked || picked.includes(key);
    const allOn = list.every(i => on(i.key));
    const box = (checked) => checkBox(C, checked);
    const row = (id, onClick) => h_flex().id(id).flex_none().h(44).px(10).gap(10).items_center().rounded(6).cursor_pointer()
      .hover(st => st.bg(C.selected)).on_click(onClick);
    const toggle = (key) => {
      const next = list.map(i => i.key).filter(x => x === key ? !on(x) : on(x));
      setFilter({ [field]: next.length === list.length ? null : next });
    };
    return v_flex().w_full().h(checkListHeight(list.length)).p(6).gap(2).bg(C.bg).text_color(C.ink)
      .child(div().flex_none().px(10).pt(6).pb(4).text_size(10).text_color(C.muted).child(title))
      .child(row(`${field}-all`, () => setFilter({ [field]: allOn ? [] : null }))
        .child(box(allOn)).child(div().flex_1().text_size(13).font_semibold().child("Select all")))
      .child(div().flex_none().h(1).mx(4).my(2).bg(C.line))
      .child(v_flex().id(`${field}-list`).flex_1().min_h(0).overflow_y_scrollbar().gap(2)
        .children(list.map(i => row(`${field}-${i.key}`, () => toggle(i.key))
          .child(box(on(i.key)))
          .when(!!i.color, el => el.child(dot(i.color, 8)))
          .child(v_flex().flex_1().min_w(0)
            .child(div().text_size(13).font_semibold().truncate().child(i.name))
            .when(!!i.sub, el => el.child(div().font_family("Geist Mono").text_size(11).text_color(C.muted).truncate().child(i.sub))))
          .child(div().flex_none().text_size(11).text_color(C.muted).child(`${i.count} agent${i.count === 1 ? "" : "s"}`)))));
  }
  agentLabel(a) {
    const info = live().sessions[a.address];
    const folder = agentFolder(a);
    const project = folder && projects().find(p => p.folder === folder);
    return { info, model: info?.model || a.program.name, sid: info?.sid ? info.sid.slice(0, 8) : a.address,
      place: project?.name ?? (folder ? baseName(folder) : a.space_name) };
  }
  // Files, Log and Changes: the project of the target agent. Picking one picks its first agent.
  projectPicker(C) {
    const row = targetProject();
    return h_flex().id("agent-project-picker").h(34).pl(12).pr(10).gap(8).items_center().rounded(7).flex_none()
      .bg(C.bg).border(1).border_color(C.line).cursor_pointer().hover(s => s.border_color(C.input)).tooltip("Pick a project")
      .on_click(() => openDropdown({ mod: MOD, props: { role: "agentprojects" }, kind: "popup", width: 420,
        height: agentProjectsHeight(), at: { x: PICKER_X, y: spacesY() } }))
      .child(dot(row ? statusCounts(row.agents)[0]?.color ?? C.dim : C.dim, 8))
      .child(div().text_size(14).font_semibold().text_color(row ? C.ink : C.muted).child(row?.name ?? "No projects"))
      .child(div().text_size(11).text_color(C.muted).child("▾"));
  }
  agentProjectsPopup(C) {
    const overlay = props().overlay;
    const current = targetProject();
    const rows = agentProjects();
    return v_flex().w_full().h(agentProjectsHeight()).p(6).gap(2).bg(C.bg).text_color(C.ink)
      .child(div().px(10).pt(6).pb(2).text_size(10).text_color(C.muted).child("PROJECTS WITH AGENTS"))
      .child(v_flex().id("agent-project-list").flex_1().min_h(0).overflow_y_scrollbar().gap(2)
        .children(rows.map(r => {
          const counts = statusCounts(r.agents);
          const selected = current?.folder === r.folder;
          return h_flex().id(`agent-project-${r.folder}`).flex_none().h(PROJECT_ROW_H - 4).px(10).gap(10).items_center().rounded(6)
            .cursor_pointer().bg(selected ? C.selected : C.bg).hover(s => s.bg(C.selected))
            .on_click(() => {
              if (!selected) {
                const a = r.agents[0];
                setShared(TARGET_KEY, { address: a.address, focus: a.address });
                run("agent.focus", { terminal: a.address });
              }
              closeOverlay(overlay);
            })
            .child(dot(counts[0]?.color ?? C.dim, 8))
            .child(v_flex().flex_1().min_w(0).gap(2)
              .child(div().text_size(13).font_semibold().truncate().child(r.name))
              .child(div().font_family("Geist Mono").text_size(11).text_color(C.muted).truncate().child(tilde(r.folder) || "~")))
            .child(div().flex_none().text_size(11).text_color(C.muted).child(`${r.agents.length} agent${r.agents.length === 1 ? "" : "s"}`))
            .when(selected, el => el.child(div().text_size(13).text_color(C.accent).child("✓")));
        }))
        .when(!rows.length, el => el.child(div().px(10).py(12).text_size(12).text_color(C.muted).child("No agents run."))));
  }
  // Right of the project picker; it lists the agents of that project only.
  agentPicker(C) {
    const a = targetAgent();
    const l = a && this.agentLabel(a);
    const n = projectAgents().length;
    // Where the button starts: after the project picker, whose width follows its name (14 px semibold, about 8 px a letter).
    const x = PICKER_X + 54 + Math.round((targetProject()?.name ?? "No projects").length * 8) + 12;
    return h_flex().id("agent-picker").h(34).pl(12).pr(10).gap(8).items_center().rounded(7).flex_none()
      .bg(C.bg).border(1).border_color(C.line).cursor_pointer().hover(s => s.border_color(C.input)).tooltip("Pick an agent")
      .on_click(() => openDropdown({ mod: MOD, props: { role: "agents" }, kind: "popup", width: 520,
        height: 40 + Math.max(1, n) * 73 + 46, at: { x, y: spacesY() } }))
      .child(dot(a ? states().find(s => s.key === a.status)?.color ?? C.dim : C.dim, 8))
      .when(!!a, el => el
        .child(div().text_size(14).font_semibold().text_color(C.ink).child(l.model))
        .child(div().font_family("Geist Mono").text_size(12).text_color(C.muted).child(l.sid))
        .child(div().text_color(C.dim).child("·"))
        .child(div().text_size(13).font_medium().text_color(C.ink).child(l.place)))
      .when(!a, el => el.child(div().text_size(13).text_color(C.muted).child("No agents")))
      .child(div().text_size(11).text_color(C.muted).child("▾"));
  }
  agentsPopup(C) {
    const overlay = props().overlay;
    const current = targetAgent();
    return v_flex().size_full().p(6).gap(2).bg(C.bg).text_color(C.ink)
      .child(div().px(10).pt(6).pb(2).text_size(10).text_color(C.muted).child("ACTIVE AGENTS"))
      // A thin line between agents, so the rows don't run together.
      .children(projectAgents().flatMap((a, i) => {
        const l = this.agentLabel(a);
        const st = states().find(s => s.key === a.status);
        const selected = current?.address === a.address;
        const line = div().flex_none().h(1).mx(10).bg(C.line);
        const row = h_flex().id(`pick-${a.address}`).flex_none().h(66).px(10).gap(10).items_center().rounded(6).cursor_pointer()
          .bg(selected ? C.selected : C.bg).hover(s => s.bg(C.selected))
          .on_click(() => {
            setShared(TARGET_KEY, { address: a.address, focus: a.address });
            run("agent.focus", { terminal: a.address });
            closeOverlay(overlay);
          })
          .child(dot(st?.color ?? C.dim, 8))
          .child(v_flex().flex_1().min_w(0).gap(2)
            .child(h_flex().gap(8).items_center()
              .child(div().text_size(13).font_semibold().child(l.model))
              .child(div().font_family("Geist Mono").text_size(11).text_color(C.muted).child(l.sid))
              .child(div().text_size(11).text_color(st?.color ?? C.muted).child(st?.label ?? "")))
            .child(div().text_size(12).text_color(C.ink).truncate().child(l.info?.title || a.tab_name))
            .child(h_flex().gap(6).items_center().text_size(11).text_color(C.muted)
              .child(svg(`mods/${MOD}/icons/folder.svg`).size(11).text_color(C.accent))
              .child(div().text_color(C.ink).truncate().child(l.place))
              .child(div().flex_none().child(`· space ${a.space_name}`))))
          .when(!!l.info, el => el.child(div().font_family("Geist Mono").text_size(11)
            .text_color(ctxColor(C, l.info.ctx)).child(`${l.info.ctx}%`)))
          .when(selected, el => el.child(div().text_size(13).text_color(C.accent).child("✓")));
        return i ? [line, row] : [row];
      }))
      .child(div().h(1).mx(4).my(4).bg(C.line))
      .child(div().px(10).pb(4).text_size(11).text_color(C.muted)
        .child("Picking an agent also focuses its terminal below."));
  }
  // One list of projects. A row goes to its agent, else to its open space, else opens a space with Claude.
  spacesPopup(C) {
    const overlay = props().overlay;
    const active = spaces().find(s => s.active);
    const row = (id, onClick) => h_flex().id(id).flex_none().gap(10).items_center().px(10).py(8).rounded(6).cursor_pointer()
      .hover(st => st.bg(C.selected)).on_click(onClick);
    const details = (name, folder) => v_flex().flex_1().min_w(0).gap(2)
      .child(div().text_size(13).font_semibold().truncate().child(name))
      .child(div().font_family("Geist Mono").text_size(11).text_color(C.muted).truncate().child(tilde(folder) || "~"));
    // A project without agents: a circle when its space is open, a square when not.
    const emptyMark = (open, size = 8) => div().size(size).rounded(open ? size : 2).border_1().border_color(C.dim).flex_none();
    const legendItem = (mark, label) => h_flex().gap(4).items_center().child(mark).child(label);
    const q = (this.spaceSearch?.value() ?? "").trim().toLowerCase();
    const rows = projectRows(agents()).filter(r => matches(q, r.name, r.folder, tilde(r.folder), r.space?.name));
    return v_flex().w_full().h(projectsPopupHeight()).p(6).gap(2).bg(C.bg).text_color(C.ink)
      .when(!!this.spaceSearch, el => el.child(searchField(C, this.spaceSearch).mt(4)))
      .child(v_flex().id("project-list").flex_1().min_h(0).overflow_y_scrollbar().gap(2)
        .child(div().px(10).pt(6).pb(2).text_size(10).text_color(C.muted).child("PROJECTS"))
        .children(rows.map(r => {
          const n = r.agents.length;
          const counts = statusCounts(r.agents);
          return row(`project-${r.folder}`, () => {
            if (n) run("agent.focus", { terminal: r.agents[0].address });
            else if (r.space) run("space.select", { id: r.space.id });
            else openProject(r);
            closeOverlay(overlay);
          })
            .on_mouse_down("right", (e) => {
              // "pointer" is where the window last saw the pointer, not this press: place the menu by the
              // press. A popup may report it from its own corner; the row's bounds tell which.
              const local = (e.bounds?.x ?? PICKER_X) < PICKER_X;
              const at = { x: Math.round(e.position.x + (local ? PICKER_X : 0)), y: Math.round(e.position.y + (local ? spacesY() : 0)) };
              openOverlay({ mod: MOD, kind: "popup", at, width: 240, height: PROJECT_MENU_H,
                props: { role: "projectmenu", name: r.name, folder: r.folder, list: overlay } });
            })
            .when(!!active && r.space?.id === active.id, el => el.bg(C.selected))
            .tooltip(n ? "Go to its agent" : r.space ? "Go to its space" : "Open a space here and start Claude")
            // The most urgent status; a project without agents is a gray outline.
            .child(n ? dot(counts[0].color, 8) : emptyMark(!!r.space))
            .child(details(r.name, r.folder))
            .child(n
              ? h_flex().id(`counts-${r.folder}`).gap(8).items_center().flex_none().text_size(11).text_color(C.muted)
                .tooltip(counts.map(s => `${s.n} ${s.label}`).join(" · "))
                .children(counts.map(s => h_flex().gap(4).items_center().child(dot(s.color, 6)).child(String(s.n))))
              : div().text_size(11).text_color(C.muted).flex_none().child(r.space ? "open" : "not open"))
            .when(r.saved && !n && !r.space,
              el => el.child(xButton(C, `remove-${r.folder}`, "Remove project", () => removeProject(r.folder), 20)))
            .when(!r.saved, el => el.child(chip(C, `save-${r.folder}`, "Save", false, (_e, cx) => {
              cx.stop_propagation();
              setShared(PROJECTS_KEY, [...projects(), { name: r.name, folder: r.folder }]);
            })));
        }))
        .when(!rows.length, el => el.child(div().px(10).py(12).text_size(12).text_color(C.muted).child("Nothing matches."))))
      .child(div().h(1).mx(4).my(6).bg(C.line))
      .child(h_flex().flex_none().px(10).gap(12).text_size(11).text_color(C.muted)
        .children(states().map(s => legendItem(dot(s.color, 6), s.label)))
        .child(legendItem(emptyMark(false, 7), "Not open")))
      .child(div().h(1).mx(4).my(6).bg(C.line))
      .child(row("project-add", (_e, cx) => cx.spawn(async () => {
        // Herdr's own picker: it opens at once (an osascript dialog took seconds to start).
        const folder = await pickFolder({ prompt: "Add project" });
        closeOverlay(overlay);
        if (!folder) return;
        if (!projects().some(p => p.folder === folder)) setShared(PROJECTS_KEY, [...projects(), { name: baseName(folder), folder }]);
        openProject({ name: baseName(folder), folder });
      }))
        .text_size(12).text_color(C.muted).hover(st => st.text_color(C.ink))
        .child("+").child("Add project… (opens a space with Claude)"));
  }
  // Folds the terminals under the bar like an accordion, or opens them again, sliding the divider over DOCK_MS.
  toggleDock(cx) {
    if (this.docking) return;
    const state = shared(DOCK_KEY) ?? {};
    const now = findWorkspace(layout())?.size?.px;
    const open = state.collapsed;
    const height = Math.min(open ? Math.max(state.height ?? 460, DOCK_OPEN) : Math.max(now ?? 460, DOCK_OPEN), this.dockMax() ?? Infinity);
    const from = open ? DOCK_BAR : height;
    const to = open ? height : DOCK_BAR;
    this.docking = true;
    setShared(DOCK_KEY, { collapsed: !open, height });
    cx.spawn(async (cx) => {
      const steps = 12;
      for (let i = 1; i <= steps; i++) {
        const t = 1 - Math.pow(1 - i / steps, 3);
        run("layout.resize", { id: "workspace", px: Math.round(from + (to - from) * t) });
        await cx.sleep(DOCK_MS / steps);
      }
      // A resize lands a moment later: until the last one shows in layout(), the height check
      // would read a step of the slide and take it for a drag.
      for (let i = 0; i < 20 && findWorkspace(layout())?.size?.px !== to; i++) await cx.sleep(DOCK_CHECK_MS);
      this.docking = false;
      cx.notify();
    });
  }
  // Inline tab rename in a terminal chip: Enter or leaving the field saves, an empty name keeps the old one.
  startRename(tab, old, cx) {
    this.finishRename(false, cx);
    const state = InputState.new({ value: old, placeholder: "Tab name" });
    state.on("submit", (_e, cx) => this.finishRename(true, cx));
    state.on("blur", (_e, cx) => this.finishRename(true, cx));
    this.renaming = { tab, old, state };
    state.focus();
    cx.notify();
  }
  finishRename(save, cx) {
    const r = this.renaming;
    if (!r) return;
    this.renaming = null;
    const name = r.state.value().trim();
    if (save && name && name !== r.old) run("tab.rename", { id: r.tab, name });
    cx.notify();
  }
  rail(C, active) {
    const tabIds = new Set((active?.tabs ?? []).map(t => t.id));
    // Plain shells only: a terminal that runs an agent is shown as a card instead.
    const shells = panes().filter(p => p.terminal && tabIds.has(p.tab) && !p.status);
    const focusedPane = panes().find(p => p.focused)?.pane;
    const tabName = (id) => active?.tabs.find(t => t.id === id)?.name ?? "";
    const dragging = this.drag?.moved;
    // The bar keeps the keyboard itself: a press on it must not hand focus to a terminal.
    const collapsed = !!shared(DOCK_KEY)?.collapsed;
    return h_flex().id("rail-root").size_full().pl(24).pr(16).gap(10).items_center().bg(C.bar)
      .when(!!this.railFocus, el => el.track_focus(this.railFocus))
      .on_mouse_down("left", (e, cx) => {
        if (this.nearDivider(e)) return;
        this.railFocus?.focus();
        cx.stop_propagation();
      })
      .on_mouse_move((e, cx) => this.moveDrag(e, cx))
      .on_mouse_up("left", (_e, cx) => this.endDrag(cx, active))
      .on_hover((hovered, cx) => { if (!hovered) this.cancelDrag(cx); })
      .child(div().flex_none().text_size(12).font_semibold().text_color(C.ink).child("Live workspace"))
      .child(div().flex_none().text_size(11).text_color(C.muted).child(active?.name ?? ""))
      .child(div().w(1).h(18).bg(C.line).flex_none())
      .child(h_flex().id("shells").flex_1().min_w(0).gap(6).items_center().overflow_x_scroll()
        .children(shells.map(p => {
          const selected = p.pane === focusedPane;
          const isTarget = this.dropTarget === `tab:${p.tab}`;
          const isDragged = dragging && this.drag.pane === p.pane;
          return h_flex().id(`shell-${p.pane}`).h(28).pl(10).pr(3).gap(7).items_center().rounded(6).flex_none()
            .bg(selected ? C.selected : C.bg).border(1)
            .border_color(isTarget ? C.accent : selected ? C.input : C.line)
            .when(isDragged, el => el.opacity(0.5).cursor_grabbing())
            .when(!isDragged, el => el.cursor_pointer())
            .hover(s => s.border_color(C.input)).tooltip(`${p.program?.name ?? "Terminal"} · drag to move · double-click to rename`)
            .on_hover(this.hoverTarget(`tab:${p.tab}`))
            .on_mouse_down("left", (e) => {
              if (this.renaming?.tab !== p.tab) this.startDrag({ kind: "shell", terminal: p.terminal, pane: p.pane, tab: p.tab }, e);
            })
            .on_click((e, cx) => {
              if (this.renaming?.tab === p.tab || !this.clickAllowed()) return;
              if (e.click_count >= 2) { this.startRename(p.tab, tabName(p.tab), cx); return; }
              run("tab.select", { id: p.tab });
              run("pane.focus", { pane: p.pane });
            })
            .child(icon(C, p.program, 13))
            .child(this.renaming?.tab === p.tab
              ? div().w(140).text_size(12).child(Input.new(this.renaming.state))
              : div().text_size(12).text_color(C.ink).child(tabName(p.tab) || p.program?.name || "Terminal"))
            .child(xButton(C, `shell-close-${p.pane}`, "Close terminal", () => run("pane.close", { pane: p.pane }), 20));
        })))
      .when(!!dragging, el => el.child(this.dropZones(C, "")))
      .when(!dragging, el => el
        .child(div().flex_none().text_size(11).text_color(C.muted).child(`${shells.length} terminal${shells.length === 1 ? "" : "s"}`)))
      .child(h_flex().id("new-terminal").h(28).px(12).gap(6).items_center().rounded(6).flex_none().bg(C.accent).cursor_pointer()
        .text_size(12).font_semibold().text_color(C.card).hover(s => s.opacity(0.82))
        .tooltip("Open a shell in a new tab of this space")
        .on_click(async () => {
          const folder = active && await spaceStart(active);
          run("tab.new", active ? { space: active.id, ...(folder ? { folder } : {}) } : {});
        })
        .child("+ Terminal"))
      .child(iconButton(C, "dock-toggle", collapsed ? "Expand terminals" : "Collapse terminals",
        collapsed ? "chevron-up" : "chevron-down", (_e, cx) => this.toggleDock(cx)));
  }
  paneHeader(C) {
    const p = panes().find(p => p.pane === props().pane);
    const info = p?.terminal ? live().sessions[p.terminal] : null;
    const agent = p?.terminal && agents().find(a => a.address === p.terminal);
    // An agent shows its task, as its card does; a plain terminal its program.
    const title = agent ? info?.title || agent.tab_name || info?.model || p.program?.name : p?.program?.name || "Terminal";
    // Too narrow for every button: they move into a menu.
    const narrow = !!this.narrow;
    // Compacting and closing ask first, in place of the header's buttons.
    const asking = this.compacting || this.closing;
    return h_flex().size_full().px(12).items_center().gap(8).bg(C.bar).border_b(1).border_color(C.line)
      .on_size_change((size, cx) => {
        if ((size.width < PANE_NARROW) !== narrow) { this.narrow = size.width < PANE_NARROW; cx.notify(); }
      })
      .child(dot(states().find(s => s.key === p?.status)?.color ?? C.dim, 7))
      .child(icon(C, p?.program, 14))
      .child(div().id(`pane-title-${p?.pane}`).flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(C.ink)
        .when(!!info?.model, el => el.tooltip(`${info.model} · ${title}`)).child(title ?? ""))
      .when(!info?.sid, el => el.child(div().flex_none().font_family("Geist Mono").text_size(11).text_color(C.muted).child(p?.terminal ?? "")))
      // Compacting asks first: it sends /compact to the agent, which then summarizes and drops its context.
      .when(!!p && this.compacting, el => el
        .child(div().text_size(12).text_color(C.ink).child("Compact the context?"))
        .child(h_flex().id(`compact-cancel-${p.pane}`).h(22).px(9).items_center().rounded(5).cursor_pointer()
          .bg(C.card).border(1).border_color(C.line).text_size(11).text_color(C.muted).hover(s => s.border_color(C.input))
          .on_click((_e, cx) => { cx.stop_propagation(); this.compacting = false; cx.notify(); }).child("Cancel"))
        .child(h_flex().id(`compact-go-${p.pane}`).h(22).px(9).items_center().rounded(5).cursor_pointer()
          .bg(C.accent).text_size(11).font_semibold().text_color(C.card).hover(s => s.opacity(0.82))
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.compacting = false;
            hc(["send", p.terminal, "/compact"]).catch(() => {});
            cx.notify();
          }).child("Compact")))
      // As on the card: an agent that has not started work closes at once; one with context asks first.
      .when(!!p && this.closing, el => el
        .child(div().text_size(12).text_color(C.ink).child("End this session?"))
        .child(h_flex().id(`close-cancel-${p.pane}`).h(22).px(9).items_center().rounded(5).cursor_pointer()
          .bg(C.card).border(1).border_color(C.line).text_size(11).text_color(C.muted).hover(s => s.border_color(C.input))
          .on_click((_e, cx) => { cx.stop_propagation(); this.closing = false; cx.notify(); }).child("Cancel"))
        .child(h_flex().id(`close-go-${p.pane}`).h(22).px(9).items_center().rounded(5).cursor_pointer()
          .bg(C.danger).text_size(11).font_semibold().text_color(C.card).hover(s => s.opacity(0.82))
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.closing = false;
            run("pane.close", { pane: p.pane });
          }).child("Close")))
      .when(!!info && !asking, el => el.child(h_flex().flex_none().gap(6).items_center().font_family("Geist Mono").text_size(11).mr(4)
        // The session id, as on the card: a click copies the whole id.
        .when(!!info.sid && !narrow, el => el
          .child(sidButton(C, `pane-sid-${p.pane}`, info.sid, `pane:${p.pane}`))
          .child(div().text_color(C.dim).child("·")))
        .child(div().text_color(ctxColor(C, info.ctx)).child(`${info.ctx}% (${kTokens(info.tokens)})`))
        .when(!narrow, el => el.child(iconButton(C, `compact-${p.pane}`, "Compact the context (/compact)", "compact",
          (_e, cx) => { this.compacting = true; cx.notify(); })))
        .child(vbar(C))
        .child(div().text_color(C.muted).child(`$${info.cost.toFixed(2)}`))
        .when(!narrow, el => el.child(vbar(C)))))
      // A copy from the ⋮ menu: the menu closes, and "Copied" shows beside ⋮.
      .when(!!p && narrow && !asking && copiedAt(`pane:${p?.pane}`), el => el.child(div().flex_none().text_size(11).font_semibold()
        .text_color(theme().done).child("Copied")))
      .when(!!p && narrow && !asking, el => el.child(iconButton(C, `pane-more-${p.pane}`, "More", "more",
        () => {
          const rows = 3 + (info ? 1 : 0) + (info?.sid ? 1 : 0) + (p.terminal ? 1 : 0) + (agent ? 1 : 0);
          openDropdown({ mod: MOD, kind: "popup", width: 260, height: 12 + rows * 34 + 5,
            props: { role: "panemenu", pane: p.pane } });
        })))
      .when(!!p && !narrow && !asking, el => el
        .child(iconButton(C, `split-right-${p.pane}`, "Split right: a new terminal beside", "split-right",
          () => splitPane(p.pane, "right")))
        .child(iconButton(C, `split-down-${p.pane}`, "Split down: a new terminal below", "split-down",
          () => splitPane(p.pane, "down")))
        .when(!!p.terminal, el => el.child(iconButton(C, `detach-${p.pane}`, "Move to its own tab, in its project's space when one is open", "external",
          () => queuePaneJob({ kind: "detach", terminal: p.terminal }))))
        .when(!!agent, el => el.child(iconButton(C, `restart-${p.pane}`, "Restart Claude in the same session", "restart",
          () => restartAgent(p.terminal))))
        .child(vbar(C))
        .child(xButton(C, `pane-close-${p.pane}`, "Close pane", (_e, cx) => {
          if (info?.tokens) { this.closing = true; cx.notify(); } else run("pane.close", { pane: p.pane });
        }, 22, 17)));
  }
  panel(C) {
    return v_flex().min_w(0).min_h(0).rounded(8).overflow_hidden().bg(C.card).border(1).border_color(C.line);
  }
  panelHeader(C, path, extra) {
    const root = this.folder ?? gitState().root;
    const parts = relPath(root, path).split("/");
    return h_flex().h(34).flex_none().pl(12).pr(6).gap(8).items_center().bg(C.bar).border_b(1).border_color(C.line)
      .when(parts.length > 1, el => el.child(div().font_family("Geist Mono").text_size(11).text_color(C.muted).truncate()
        .child(parts.slice(0, -1).join(" / ") + " /")))
      .child(div().text_size(12).font_semibold().text_color(C.ink).flex_none().child(parts[parts.length - 1]))
      .children(extra)
      .child(div().flex_1());
  }
  toolButton(C, id, label, file, tip, onClick) {
    return h_flex().id(id).h(24).px(8).gap(5).items_center().rounded(5).flex_none().text_size(12).text_color(C.muted)
      .cursor_pointer().hover(s => s.bg(C.selected).text_color(C.ink)).tooltip(tip).on_click(onClick)
      .when(!!file, el => el.child(svg(`mods/${MOD}/icons/${file}.svg`).size(12))).child(label);
  }
  copyPath(path) {
    return (_e, cx) => {
      cx.write_to_clipboard(path);
    };
  }
  // While git of a newly picked agent's folder is still being read, instead of the previous agent's data.
  loading(C) {
    return v_flex().size_full().items_center().justify_center().gap(6)
      .child(div().text_size(13).text_color(C.muted).child("Loading…"))
      .child(div().font_family("Geist Mono").text_size(11).text_color(C.dim).child(tilde(this.folder)));
  }
  empty(C, text) {
    return v_flex().size_full().items_center().justify_center().text_size(13).text_color(C.muted).child(text);
  }
  treeRows() {
    const rows = [];
    const hidden = showHidden();
    const skip = ignorePatterns().map(namePattern);
    const walk = (dir, depth) => {
      for (const e of this.dirs[dir] ?? []) {
        if (e.name === ".git" || (!hidden && e.name.startsWith(".")) || skip.some(re => re.test(e.name))) continue;
        const path = `${dir}/${e.name}`;
        rows.push({ path, name: e.name, dir: e.dir, depth });
        if (e.dir && this.expanded.has(path)) walk(path, depth + 1);
      }
    };
    if (this.folder) walk(this.folder, 0);
    return rows;
  }
  // Files: the commits that changed the open file, renames included, in place of its text. A second press closes it.
  openHistory(path, cx) {
    const root = gitState().root;
    if (!root || this.history?.path === path) { this.history = null; cx.notify(); return; }
    this.history = { path, commits: null, sel: null, lines: null };
    this.historyFocus?.focus();
    cx.notify();
    cx.spawn(async (cx) => {
      // One record per commit: its fields, then the file's path in that commit (it differs before a rename).
      const r = await exec("git", ["log", "--follow", "-M", "--format=%x1e%H%x1f%an%x1f%at%x1f%s", "--name-only", "--", relPath(root, path)],
        { cwd: root, timeout: 30000 }).catch(() => null);
      if (this.history?.path !== path) return;
      this.history.commits = (r?.stdout ?? "").split("\x1e").filter(s => s.trim()).map(block => {
        const [head, ...names] = block.split("\n");
        const [hash, author, at, ...subject] = head.split("\x1f");
        return { hash, author, time: Number(at), subject: subject.join("\x1f"), file: names.find(Boolean) ?? relPath(root, path) };
      });
      if (this.history.commits[0]) this.historyCommit(this.history.commits[0], cx);
      cx.notify();
    });
  }
  // The file's diff in one commit of its history, as the Log shows it.
  historyCommit(c, cx) {
    const root = gitState().root;
    const h = this.history;
    if (!h || !root) return;
    h.sel = c.hash;
    h.lines = null;
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await exec("git", ["show", "-M", "--format=", c.hash, "--", c.file], { cwd: root, timeout: 20000 }).catch(() => null);
      if (this.history !== h || h.sel !== c.hash) return;
      h.lines = parseDiff(r?.stdout ?? "");
      cx.notify();
    });
  }
  historyView(C) {
    const h = this.history;
    if (!h.commits) return this.empty(C, "Loading…");
    if (!h.commits.length) return this.empty(C, "No commit changed this file.");
    // Up and Down move a commit at a time, as in the Log, once a click put the keyboard on the list.
    const step = (by, cx) => {
      const k = Math.max(0, Math.min(h.commits.length - 1, h.commits.findIndex(c => c.hash === h.sel) + by));
      this.historyCommit(h.commits[k], cx);
      this.historyScroll?.scroll_to_item(k);
    };
    return v_flex().flex_1().min_h(0)
      .child(v_flex().id("file-history").flex_none().max_h(HISTORY_H).overflow_y_scrollbar().p(4).gap(1).border_b(1).border_color(C.line)
        .when(!!this.historyFocus, el => el.track_focus(this.historyFocus))
        .when(!!this.historyScroll, el => el.track_scroll(this.historyScroll))
        .on_key_down((e, cx) => {
          const by = { up: -1, down: 1, pageup: -LOG_PAGE, pagedown: LOG_PAGE }[e.keystroke];
          if (!by) return;
          cx.stop_propagation();
          step(by, cx);
        })
        .children(h.commits.map(c => {
          const selected = h.sel === c.hash;
          return h_flex().id(`history-${c.hash}`).h(LOG_ROW).flex_none().px(8).gap(10).items_center().rounded(4).cursor_pointer()
            .bg(selected ? C.sel : C.card).hover(s => s.bg(selected ? C.sel : C.bar)).text_size(12)
            .on_click((_e, cx) => { this.historyFocus?.focus(); this.historyCommit(c, cx); })
            .child(div().flex_none().font_family("Geist Mono").text_color(C.accent).child(c.hash.slice(0, 8)))
            .child(div().flex_1().min_w(0).truncate().text_color(C.ink).child(c.subject))
            .child(div().w(140).flex_none().truncate().text_color(C.muted).child(c.author))
            .child(div().w(150).flex_none().text_color(C.muted).child(logDate(c.time)));
        })))
      .child(h.lines ? this.diffList(C, "history-diff", h.lines) : this.empty(C, "Loading…"));
  }
  filesView(C) {
    if (!this.folder) return this.empty(C, "No agent folder yet. Focus an agent, or pick one above.");
    const g = gitState();
    const marks = {};
    if (g.root) for (const f of g.files) marks[`${g.root}/${f.path}`] = f.mark;
    // Ignored by git: the path itself, or a folder above it that git ignores whole (`dist/`).
    const ignoredSet = new Set(g.root ? g.ignored ?? [] : []);
    const ignored = (path, dir) => {
      if (!ignoredSet.size || !path.startsWith(g.root + "/")) return false;
      const rel = path.slice(g.root.length + 1);
      if (ignoredSet.has(dir ? rel + "/" : rel)) return true;
      for (let i = rel.indexOf("/"); i > 0; i = rel.indexOf("/", i + 1)) if (ignoredSet.has(rel.slice(0, i + 1))) return true;
      return false;
    };
    const rows = this.treeRows();
    const file = this.file;
    const tree = this.panel(C).size_full().p(6).when(!!this.treeFocus, el => el.track_focus(this.treeFocus))
      .when(rows.length === 0, el => el.child(div().p(8).text_size(12).text_color(C.muted)
        .child(this.dirError ? `Can't read the folder: ${this.dirError}` : this.dirs[this.folder] ? "Empty folder." : "Loading…")))
      .child(v_flex().id("tree").flex_1().min_h(0).overflow_y_scrollbar().when(!!this.treeScroll, el => el.track_scroll(this.treeScroll)).gap(1).children(rows.map(r => {
        const selected = (this.treeSel ?? file?.path) === r.path;
        const mark = marks[r.path];
        const dim = ignored(r.path, r.dir);
        return h_flex().id(`row-${r.path}`).h(24).flex_none().pl(8 + r.depth * 16).pr(8).gap(6).items_center().rounded(5)
          .bg(selected ? C.sel : C.card).hover(s => s.bg(selected ? C.sel : C.bar))
          .cursor_pointer().text_size(12).text_color(mark === "D" || dim ? C.dim : C.ink)
          .on_click((_e, cx) => {
            this.treeSel = r.path;
            this.treeFocus?.focus();
            r.dir ? this.toggleDir(r.path, cx) : this.openFile(r.path, cx);
          })
          .on_mouse_down("right", (e, cx) => {
            this.treeSel = r.path;
            this.openPathMenu(e, r.path, cx);
          })
          .child(r.dir
            ? svg(`mods/${MOD}/icons/${this.expanded.has(r.path) ? "chevron-down" : "chevron-right"}.svg`).size(11).text_color(C.dim).flex_none()
            : div().size(11).flex_none())
          .child(svg(`mods/${MOD}/icons/${r.dir ? "folder" : "file"}.svg`).size(13).text_color(dim ? C.dim : r.dir ? C.accent : C.muted).flex_none())
          .child(div().flex_1().min_w(0).truncate().child(r.name))
          .when(!!mark, el => el.child(div().font_family("Geist Mono").text_size(10).font_semibold().text_color(markColor(mark)).child(mark)));
      })));
    const body = [];
    if (!file) {
      body.push(this.empty(C, "Pick a file in the tree."));
    } else {
      const mark = marks[file.path];
      const pic = file.image;
      const history = this.history?.path === file.path;
      const kb = file.size != null ? `${(file.size / 1024).toFixed(1)} KB` : null;
      const facts = file.lines ? `${file.lines.length} lines · ${kb}` : pic?.w ? `${pic.w} × ${pic.h} px · ${kb}` : kb;
      body.push(this.panelHeader(C, file.path, [
        mark ? badge(mark) : null,
        facts ? div().text_size(11).text_color(C.muted).flex_none().child(facts) : null,
      ].filter(Boolean))
        .when(!!mark && !!g.root, el => el.child(this.toolButton(C, "view-diff", "View diff", null, "Show the diff in Changes",
          () => { this.changeSel = relPath(g.root, file.path); setShared(VIEW_KEY, "changes"); })))
        .when(pic?.ext === "svg", el => el.child(this.toolButton(C, "svg-text", "Open as text", null, "Show the SVG's text",
          (_e, cx) => this.openFile(file.path, cx, true))))
        .when(!!g.root && !g.files.some(f => f.untracked && `${g.root}/${f.path}` === file.path),
          el => el.child(this.toolButton(C, "file-history", history ? "Hide history" : "History", "commit",
            history ? "Back to the file" : "The commits that changed this file", (_e, cx) => this.openHistory(file.path, cx))))
        .child(this.toolButton(C, "copy-path", "Copy path", "copy", "Copy the full path", this.copyPath(file.path)))
        .child(this.toolButton(C, "open-file", "Open", "external", "Open in the default app",
          () => exec("open", [file.path]).catch(() => {}))));
      const lines = file.lines;
      if (history) body.push(this.historyView(C));
      // At its own size in pixels, never bigger; a bigger one is fitted to the panel with its proportions kept.
      else if (pic) body.push(div().flex_1().min_h(0).p(16).flex().items_center().justify_center()
        .child(pic.w ? image(pic.src).w(pic.w).h(pic.h).max_w_full().max_h_full() : image(pic.src).size_full()));
      else body.push(lines && this.editor
        ? div().flex_1().min_h(0).py(4).on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Editor.new(this.editor).size_full())
        : this.empty(C, file.note));
    }
    return this.pathKeys(v_flex().size_full().px(24).pt(14).pb(16).bg(C.bg), () => this.treeSel ?? file?.path)
      .child(this.split("files", tree, this.panel(C).size_full().children(body)));
  }
  // The side panel and the main one with a draggable divider. Each agent keeps its own width.
  split(kind, side, main) {
    const key = targetAgent()?.address ?? "none";
    const saved = (shared(WIDTHS_KEY) ?? {})[key]?.[kind];
    return h_resizable(`${kind}-${key}`).flex_1().min_h(0)
      .on_resize((sizes) => saveWidth(key, kind, Math.round(sizes[0])))
      .child(resizable_panel().size(saved ?? SIDE_WIDTH[kind]).size_range(180, 900).child(div().size_full().pr(6).child(side)))
      .child(resizable_panel().child(div().size_full().pl(6).child(main)));
  }
  // Copy-path chords work while the view holds the keyboard; target() names the picked path.
  pathKeys(el, target) {
    return el.key_context("CorralPaths")
      .on_action("corral-copy-relative", (_e, cx) => target() && copyText(cx, relPath(this.projectRoot(), target())))
      .on_action("corral-copy-absolute", (_e, cx) => target() && copyText(cx, target()));
  }
  openPathMenu(e, path, cx) {
    this.treeFocus?.focus();
    cx.notify();
    openOverlay({ mod: MOD, props: { role: "pathmenu", path, root: this.projectRoot() }, kind: "popup",
      width: 280, height: 92, at: { x: Math.round(e.position.x), y: Math.round(e.position.y) } });
  }
  // Relative paths start at the repository root, or at the agent folder outside git.
  projectRoot() {
    return gitState().root ?? this.folder;
  }
  // Right-click on a project in the projects list: opens over the list, and a choice closes both.
  projectMenu(C) {
    const { name, folder, overlay, list } = props();
    const item = (id, label, onClick) => h_flex().id(id).h(32).px(10).items_center().rounded(6).cursor_pointer()
      .text_size(13).hover(st => st.bg(C.selected))
      .on_click((_e, cx) => { onClick(cx); closeOverlay(overlay); closeOverlay(list); })
      .child(label);
    return v_flex().w_full().h(PROJECT_MENU_H).p(6).gap(2).bg(C.bg).text_color(C.ink)
      .child(item("project-claude", "Start Claude here", () => openProject({ name, folder })))
      .child(item("project-terminal", "Open a terminal here", () => openProject({ name, folder }, false)))
      .child(div().h(1).mx(4).my(2).bg(C.line))
      .child(item("project-copy", "Copy path", (cx) => copyText(cx, folder)));
  }
  // The pane header's buttons, for a pane too narrow to show them. Compacting and closing ask first, here too.
  paneMenu(C) {
    const { pane, overlay } = props();
    const p = panes().find(x => x.pane === pane);
    const info = p?.terminal ? live().sessions[p.terminal] : null;
    const close = () => closeOverlay(overlay);
    const item = (id, label, file, onClick) => h_flex().id(id).h(32).px(10).gap(10).items_center().rounded(6).cursor_pointer()
      .text_size(13).hover(st => st.bg(C.selected)).on_click((_e, cx) => onClick(cx))
      .child(div().size(14).flex_none().when(!!file, el => el.child(svg(`mods/${MOD}/icons/${file}.svg`).size(14).text_color(C.muted))))
      .child(label);
    const box = v_flex().w_full().h_full().p(6).gap(2).bg(C.bg).text_color(C.ink);
    if (!p) return box;
    if (this.compacting) return box.child(div().px(10).py(8).text_size(13).child("Compact the context?"))
      .child(h_flex().gap(8).px(10).justify_end()
        .child(h_flex().id("panemenu-cancel").h(24).px(10).items_center().rounded(5).cursor_pointer().bg(C.card).border(1)
          .border_color(C.line).text_size(12).text_color(C.muted).on_click(close).child("Cancel"))
        .child(h_flex().id("panemenu-compact").h(24).px(10).items_center().rounded(5).cursor_pointer().bg(C.accent)
          .text_size(12).font_semibold().text_color(C.card)
          .on_click(() => { hc(["send", p.terminal, "/compact"]).catch(() => {}); close(); }).child("Compact")));
    if (this.closing) return box.child(div().px(10).py(8).text_size(13).child("End this session?"))
      .child(h_flex().gap(8).px(10).justify_end()
        .child(h_flex().id("panemenu-close-cancel").h(24).px(10).items_center().rounded(5).cursor_pointer().bg(C.card).border(1)
          .border_color(C.line).text_size(12).text_color(C.muted).on_click(close).child("Cancel"))
        .child(h_flex().id("panemenu-close-go").h(24).px(10).items_center().rounded(5).cursor_pointer().bg(C.danger)
          .text_size(12).font_semibold().text_color(C.card)
          .on_click(() => { run("pane.close", { pane }); close(); }).child("Close")));
    return box
      // Off while the pane header says "Copied".
      .when(!!info?.sid, el => el.child(copiedAt(`pane:${pane}`)
        ? h_flex().id("panemenu-sid").h(32).px(10).gap(10).items_center().rounded(6).text_size(13).text_color(C.dim)
          .child(div().size(14).flex_none().child(svg(`mods/${MOD}/icons/copy.svg`).size(14).text_color(C.dim)))
          .child(`Copy session id ${info.sid.slice(0, 8)}`)
        : item("panemenu-sid", `Copy session id ${info.sid.slice(0, 8)}`, "copy",
          (cx) => { copySid(cx, info.sid, `pane:${pane}`); close(); })))
      .when(!!info, el => el.child(item("panemenu-compact-ask", "Compact the context…", "compact",
        (cx) => { this.compacting = true; cx.notify(); })))
      .child(item("panemenu-right", "Split right", "split-right", () => { splitPane(pane, "right"); close(); }))
      .child(item("panemenu-down", "Split down", "split-down", () => { splitPane(pane, "down"); close(); }))
      .when(!!p.terminal, el => el.child(item("panemenu-detach", "Move to its own tab", "external",
        () => { queuePaneJob({ kind: "detach", terminal: p.terminal }); close(); })))
      .when(!!p.terminal && agents().some(a => a.address === p.terminal), el => el.child(item("panemenu-restart", "Restart in the same session", "restart",
        () => { restartAgent(p.terminal); close(); })))
      .child(div().h(1).mx(4).my(2).bg(C.line))
      .child(item("panemenu-close", "Close pane", null, (cx) => {
        if (info?.tokens) { this.closing = true; cx.notify(); } else { run("pane.close", { pane }); close(); }
      }));
  }
  pathMenu(C) {
    const { path, root, overlay } = props();
    const item = (id, label, keys, text) => h_flex().id(id).h(36).px(10).gap(10).items_center().rounded(6).cursor_pointer()
      .hover(st => st.bg(C.selected))
      .on_click((_e, cx) => { copyText(cx, text); closeOverlay(overlay); })
      .child(svg(`mods/${MOD}/icons/copy.svg`).size(13).text_color(C.muted).flex_none())
      .child(div().flex_1().text_size(13).child(label))
      .child(div().flex_none().font_family("Geist Mono").text_size(11).text_color(C.muted).child(keys));
    return v_flex().w_full().h(92).p(6).gap(2).bg(C.bg).text_color(C.ink)
      .child(item("copy-relative", "Copy relative path", copyKeys().relLabel, relPath(root, path)))
      .child(item("copy-absolute", "Copy absolute path", copyKeys().absLabel, path));
  }
  changesView(C) {
    const g = gitState();
    if (!this.folder) return this.empty(C, "No agent folder yet. Focus an agent, or pick one above.");
    if (g.folder !== this.folder) return this.loading(C);
    if (!g.root) return this.empty(C, `${tilde(this.folder)} is not a git repository.`);
    const sel = g.files.find(f => f.path === this.changeSel) ?? g.files[0];
    const asTree = changeTree();
    const pick = (path) => (_e, cx) => { this.changeSel = path; this.treeFocus?.focus(); this.loadDiff(cx); cx.notify(); };
    const menu = (path, abs) => (e, cx) => {
      if (path) { this.changeSel = path; this.loadDiff(cx); }
      this.openPathMenu(e, abs, cx);
    };
    const fileRow = (f, depth) => {
      const current = sel?.path === f.path;
      const parts = f.path.split("/");
      return h_flex().id(`change-${f.path}`).h(asTree ? 26 : 40).flex_none().pl(asTree ? 8 + depth * TREE_STEP + TREE_FILE : 8).pr(8).gap(8).items_center()
        .rounded(5).cursor_pointer()
        .bg(current ? C.sel : C.card).hover(s => s.bg(current ? C.sel : C.bar))
        .on_click(pick(f.path))
        .on_mouse_down("right", menu(f.path, `${g.root}/${f.path}`))
        .child(div().w(18).flex_none().text_center().font_family("Geist Mono").text_size(11).font_semibold()
          .text_color(markColor(f.mark)).child(f.mark))
        .child(v_flex().flex_1().min_w(0)
          .child(div().text_size(12).font_medium().text_color(C.ink).truncate().child(parts[parts.length - 1]))
          .when(!asTree, el => el.child(div().font_family("Geist Mono").text_size(10).text_color(C.muted).truncate()
            .child(parts.slice(0, -1).join("/") || "."))))
        .children(fileCounts(C, f));
    };
    const dirRow = (r) => h_flex().id(`change-dir-${r.path}`).h(26).flex_none().pl(8 + r.depth * TREE_STEP).pr(8).gap(6).items_center()
      .rounded(5).cursor_pointer().hover(s => s.bg(C.bar)).text_size(12)
      .on_click((_e, cx) => {
        this.changeCollapsed.has(r.path) ? this.changeCollapsed.delete(r.path) : this.changeCollapsed.add(r.path);
        cx.notify();
      })
      .on_mouse_down("right", menu(null, `${g.root}/${r.path}`))
      .child(svg(`mods/${MOD}/icons/${this.changeCollapsed.has(r.path) ? "chevron-right" : "chevron-down"}.svg`)
        .size(11).text_color(C.dim).flex_none())
      .child(svg(`mods/${MOD}/icons/folder.svg`).size(13).text_color(C.accent).flex_none())
      .child(div().flex_shrink(1).min_w(0).truncate().text_color(C.ink).child(r.label))
      .child(div().flex_none().text_size(11).text_color(C.muted).child(`${r.count} file${r.count === 1 ? "" : "s"}`));
    const list = this.panel(C).size_full().p(6).gap(1).when(!!this.treeFocus, el => el.track_focus(this.treeFocus))
      .child(v_flex().id("changed-files").flex_1().min_h(0).overflow_y_scrollbar().gap(1)
        .children(asTree
          ? this.changeTree(g.files).map(r => r.dir ? dirRow(r) : fileRow(r.file, r.depth))
          : g.files.map(f => fileRow(f, 0))));
    const body = [];
    if (!sel) {
      body.push(this.empty(C, "No uncommitted changes."));
    } else {
      const abs = `${g.root}/${sel.path}`;
      body.push(this.panelHeader(C, abs, fileCounts(C, sel))
        .when(sel.mark !== "D", el => el.child(this.toolButton(C, "view-file", "View file", null, "Show the whole file in Files",
          (_e, cx) => this.revealFile(abs, cx))))
        .child(this.toolButton(C, "copy-diff-path", "Copy path", "copy", "Copy the full path", this.copyPath(abs))));
      const d = this.diff?.path === sel.path ? this.diff : null;
      body.push(d?.lines ? this.diffList(C, "diff", d.lines) : d?.sides ? this.sidesView(C, d.sides) : this.empty(C, d?.note ?? "Loading…"));
    }
    return this.pathKeys(v_flex().size_full().px(24).pt(14).pb(16).bg(C.bg), () => sel && `${g.root}/${sel.path}`)
      .child(this.split("changes", list, this.panel(C).size_full().children(body)));
  }
  // A binary file's diff: the old and the new picture side by side, each with its size; for another binary file, its sizes.
  sidesView(C, sides) {
    const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
    const both = !!sides.old && !!sides.now;
    const shown = [["Before", sides.old], ["After", sides.now]].filter(([, s]) => s);
    if (!sides.image) return v_flex().size_full().items_center().justify_center().gap(6)
      .child(div().text_size(13).text_color(C.muted).child("Binary file."))
      .when(shown.length > 0, el => el.child(div().text_size(11).text_color(C.dim)
        .child(shown.map(([label, s]) => both ? `${label}: ${kb(s.size)}` : kb(s.size)).join(" · "))));
    if (!shown.length) return this.empty(C, "Can't show this image.");
    // Each picture at its own size in pixels, never bigger; a bigger one is fitted to its half with its proportions kept.
    return h_flex().flex_1().min_h(0).p(16).gap(16).children(shown.map(([label, s]) => {
      const pic = s.image;
      const facts = [both ? label : null, pic?.w ? `${pic.w} × ${pic.h} px` : null, kb(s.size)].filter(Boolean).join(" · ");
      return v_flex().flex_1().min_w(0).h_full().gap(8)
        .child(div().flex_none().text_center().text_size(11).text_color(C.muted).child(facts))
        .child(div().flex_1().min_h(0).flex().items_center().justify_center().text_size(13).text_color(C.muted)
          .child(pic ? (pic.w ? image(pic.src).w(pic.w).h(pic.h).max_w_full().max_h_full() : image(pic.src).size_full()) : s.note));
    }));
  }
  // Diff rows with old and new line numbers, tinted by kind.
  diffList(C, id, lines) {
    const kinds = {
      hunk: { bg: wash(C.accent, C, "14"), color: C.accent, sign: "" },
      ctx: { bg: C.card, color: C.ink, sign: "" },
      add: { bg: wash(theme().done, C, "1f"), color: C.ink, sign: "+" },
      del: { bg: wash(C.danger, C, "1f"), color: C.ink, sign: "−" },
    };
    const gutter = (text) => div().w(40).flex_none().pr(6).text_right().text_color(theme().unknown ?? C.dim).child(String(text));
    if (!lines.length) return this.empty(C, "No text changes.");
    // The rows are as wide as the longest line, and the list scrolls sideways to it: a tab counts as 4 columns.
    const cols = lines.reduce((n, d) => Math.max(n, d.text.length + 3 * (d.text.match(/\t/g)?.length ?? 0)), 0);
    const width = 40 + 40 + 16 + Math.ceil(cols * DIFF_CHAR_W) + 14;
    // Picked lines: a press starts the pick, dragging over rows or Shift and a click stretches it; ⌘C copies their text.
    const pick = this.diffPick?.lines === lines ? this.diffPick : null;
    const [lo, hi] = pick ? [Math.min(pick.from, pick.to), Math.max(pick.from, pick.to)] : [-1, -1];
    const press = (i, shift, cx) => {
      this.diffPick = shift && pick ? { ...pick, to: i } : { lines, from: i, to: i };
      this.diffDrag = true;
      cx.notify();
    };
    const copy = (cx) => {
      if (!pick) return;
      cx.write_to_clipboard(lines.slice(lo, hi + 1).map(d => d.text).join("\n"));
      notify({ title: `Copied ${hi - lo + 1} line${hi === lo ? "" : "s"}`, level: "info", timeout: 2000 });
    };
    const row = (d, i) => {
      const k = kinds[d.kind];
      return h_flex().w_full().h(ROW_H).flex_none().bg(i >= lo && i <= hi ? C.sel : k.bg).font_family("Geist Mono").text_size(12)
        .child(gutter(d.old)).child(gutter(d.now))
        .child(div().w(16).flex_none().text_center().text_color(k.color).child(k.sign))
        .child(div().flex_1().pr(14).whitespace_nowrap().text_color(k.color).child(d.text.replace(/\t/g, "    ") || " "));
    };
    // Rows of their own, so each can take the drag; a very long diff stays a virtual list, picked by clicks only.
    const list = lines.length <= DIFF_DRAG_MAX
      ? v_flex().id(id).flex_1().min_h(0).overflow_y_scrollbar().py(6)
        .children(lines.map((d, i) => row(d, i).id(`${id}-${i}`)
          .on_mouse_down("left", (e, cx) => press(i, !!e.modifiers?.shift, cx))
          .on_mouse_move((_e, cx) => {
            if (!this.diffDrag || !pick || pick.to === i) return;
            this.diffPick = { ...pick, to: i };
            cx.notify();
          })))
      : v_virtual_list(id, lines.length, ROW_H, i => String(i), (range) => lines.slice(range.start, range.end).map((d, j) => row(d, range.start + j)))
        .flex_1().py(6).on_item_click((key, cx) => press(Number(key), this.diffShift, cx));
    // The keyboard comes to the diff when the press ends: the view around takes it on the press itself.
    const body = div().id(`${id}-x`).size_full().overflow_x_scrollbar()
      .on_mouse_down("left", (e) => { this.diffShift = !!e.modifiers?.shift; })
      .on_mouse_up("left", () => { this.diffDrag = false; this.diffFocus?.focus(); })
      .child(v_flex().h_full().min_w_full().w(width).child(list));
    return div().flex_1().min_h(0).relative()
      .when(!!this.diffFocus, el => el.track_focus(this.diffFocus))
      .key_context("CorralDiff")
      .on_action("corral-copy-lines", (_e, cx) => copy(cx))
      .on_key_down((e, cx) => { if (pick && e.keystroke === "escape") { this.diffPick = null; cx.notify(); } })
      .child(body)
      // While lines are picked: a button for the copy, for when the keyboard is elsewhere.
      .when(!!pick, el => el.child(h_flex().id(`${id}-copy`).absolute().top(8).right(14).h(26).px(10).gap(6).items_center()
        .rounded(6).bg(C.bar).border(1).border_color(C.input).cursor_pointer().text_size(12).text_color(C.ink)
        .hover(s => s.border_color(C.accent))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); copy(cx); })
        .child(svg(`mods/${MOD}/icons/copy.svg`).size(12).text_color(C.muted))
        .child(`Copy ${hi - lo + 1} line${hi === lo ? "" : "s"}`)
        .child(div().text_color(C.muted).child(copyKeys().copy === "cmd-c" ? "⌘C" : "Ctrl+C"))));
  }
  // A dropdown notes when it closed, for openDropdown.
  async close() {
    const p = props();
    if (DROPDOWNS.has(p?.role)) setShared(POPUP_CLOSED_KEY, { key: dropdownKey(p), at: Date.now() });
    if (p?.role === "settings" && shared(SETTINGS_OPEN_KEY) === p.overlay) setShared(SETTINGS_OPEN_KEY, null);
  }
  // The header and the main area keep the keyboard themselves: a press on them must not hand focus to a terminal.
  render() {
    this.viewHeight = window.viewport_size().height;
    const el = this.renderView();
    if (!this.selfFocus) return el;
    return el.track_focus(this.selfFocus).on_mouse_down("left", (e, cx) => {
      if (!props()?.role && this.nearDivider(e)) return;
      this.selfFocus.focus();
      cx.stop_propagation();
    });
  }
  renderView() {
    const C = palette();
    const STATES = states();
    const role = props()?.role;
    const active = spaces().find(s => s.active);
    if (role === "header") return this.header(C, active, agents());
    if (role === "spaces") return this.spacesPopup(C);
    if (role === "terminals") return this.rail(C, active);
    if (role === "pane") return this.paneHeader(C);
    if (role === "agents") return this.agentsPopup(C);
    if (role === "agentprojects") return this.agentProjectsPopup(C);
    if (role === "worktrees") return this.worktreesPopup(C);
    if (role === "projectfilter") return this.projectFilterPopup(C);
    if (role === "pathmenu") return this.pathMenu(C);
    if (role === "projectmenu") return this.projectMenu(C);
    if (role === "panemenu") return this.paneMenu(C);
    if (role === "branchmenu") return this.branchMenu(C);
    if (role === "gitdialog") return this.gitDialog(C);
    if (role === "logfilter") return this.logFilterPopup(C);
    if (role === "settings") return this.settingsDialog(C);
    if (view() === "files") return this.filesView(C);
    if (view() === "changes") return this.changesView(C);
    if (view() === "log") return this.logView(C);
    const list = visibleAgents(active);
    const sessions = live().sessions;
    setAgentOrder(STATES.flatMap(s => list.filter(a => a.status === s.key).map(a => a.address)));
    return h_flex().size_full().px(24).py(16).gap(16).bg(C.bg).children(states().map(state => {
      const cards = list.filter(a => a.status === state.key);
      return v_flex().flex_1().min_w(0).h_full().gap(10)
        .child(h_flex().h(26).flex_none().items_center().gap(8).px(2)
          .child(dot(state.color, 8)).child(div().text_size(13).font_semibold().text_color(C.ink).child(state.label))
          .child(div().px(6).py(1).rounded(4).bg(wash(state.color, C)).text_size(11).text_color(state.color).child(String(cards.length))))
        .child(v_flex().id(`column-${state.key}`).flex_1().min_h(0).overflow_y_scrollbar().gap(10)
          .children(cards.map(a => this.card(C, a, state, sessions[a.address]))));
    }));
  }
}
