// Files from the agent to Telegram: each absolute path in a reply that names a file on this
// machine goes to the topic after the reply. Pictures go as photos, the rest as documents.
// Limits (core.telegram.org/bots/api, "Sending files"): 10 MB for photos, 50 MB for other files;
// an album (sendMediaGroup) takes 2-10 items, and documents group only with documents.
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, join, sep } from "node:path";

export const PHOTO_MAX = 10 * 1024 * 1024;
export const FILE_MAX = 50 * 1024 * 1024;
export const MAX_FILES = 10;
const PHOTO_EXT = new Set([".png", ".jpg", ".jpeg", ".webp"]);

// Never sent: secrets and keys. Folders under the home folder, and file names anywhere.
const DENY_HOME = [".ssh", ".aws", ".gnupg", ".config", ".kube", ".docker", join("Library", "Keychains")];
const DENY_NAME = /^(\.env(\..*)?|\.netrc|\.npmrc|\.pypirc|id_[a-z0-9]+(\.pub)?)$|\.(pem|key|p12|pfx)$/i;

// A path starts after a space, a bracket, a quote or a backtick; it stops at a space, and
// loses the punctuation that ends a sentence and a ":12" line number. Paths with spaces are not found.
const PATH_RE = /(?:^|[\s(\["'`<*])((?:~\/|\/)[^\s"'`<>()[\]]+)/g;

export function pathsIn(text, home = homedir()) {
  const out = [];
  for (const m of String(text ?? "").matchAll(PATH_RE)) {
    let p = m[1].replace(/[.,;:!?*]+$/, "").replace(/(:\d+)+$/, "").replace(/[.,;:!?*]+$/, "");
    if (p.startsWith("~/")) p = join(home, p.slice(2));
    if (p.length > 1 && !out.includes(p)) out.push(p);
  }
  return out;
}

export function denied(path, { home = homedir(), dirs = [] } = {}) {
  const inside = (dir) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);
  if (DENY_HOME.some(d => inside(join(home, d)))) return true;
  if (dirs.some(inside)) return true;
  return DENY_NAME.test(basename(path));
}

export const isPhoto = (file) => PHOTO_EXT.has(extname(file.path).toLowerCase()) && file.size <= PHOTO_MAX;

// The files a reply names: real paths, regular files, allowed, not sent before unchanged.
// `seen`: keys of files already sent (path, mtime, size); new keys are added.
// Returns { files: [{ path, name, size }], big: [names over 50 MB] }.
export async function filesIn(text, { seen = new Set(), home = homedir(), deny = [] } = {}) {
  const files = [], big = [];
  for (const p of pathsIn(text, home)) {
    if (files.length >= MAX_FILES) break;
    let real, st;
    try {
      real = await realpath(p);
      st = await stat(real);
    } catch { continue; }
    if (!st.isFile() || denied(p, { home, dirs: deny }) || denied(real, { home, dirs: deny })) continue;
    if (files.some(f => f.path === real)) continue;
    const key = `${real}:${st.mtimeMs}:${st.size}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (st.size > FILE_MAX) { big.push(basename(real)); continue; }
    if (st.size === 0) continue;
    files.push({ path: real, name: basename(real), size: st.size });
  }
  return { files, big };
}

// Photos and documents, each in albums of up to 10. Order kept inside each kind.
export function batches(files) {
  const photos = files.filter(isPhoto), docs = files.filter(f => !isPhoto(f));
  const cut = (list) => { const out = []; for (let i = 0; i < list.length; i += MAX_FILES) out.push(list.slice(i, i + MAX_FILES)); return out; };
  return [...cut(photos).map(list => ({ kind: "photo", list })), ...cut(docs).map(list => ({ kind: "document", list }))];
}

// Sends the files to a topic. `upload(method, params, files)` is the api's multipart call.
// A photo Telegram refuses (size in pixels, say) goes again as a document.
export async function sendFiles({ upload, chat_id, topicId, files, log = () => {}, read = readFile }) {
  const base = { chat_id, message_thread_id: topicId, disable_notification: true };
  const part = async (f, field) => ({ field, name: f.name, bytes: await read(f.path) });
  const one = async (kind, f) => {
    const method = kind === "photo" ? "sendPhoto" : "sendDocument";
    // A single file goes in the form field named after the parameter; attach:// is for albums.
    return upload(method, { ...base, caption: f.name }, [await part(f, kind)]);
  };
  const single = async (kind, f) => {
    if (kind !== "photo") return one("document", f);
    try { return await one("photo", f); } catch (err) {
      if (!/^sendPhoto: 400/.test(err.message)) throw err;
      log(`photo ${f.name} refused (${err.message}); sent as a document`);
      return one("document", f);
    }
  };
  for (const { kind, list } of batches(files)) {
    if (list.length === 1) { await single(kind, list[0]); continue; }
    const media = list.map((f, i) => ({ type: kind, media: `attach://f${i}`, caption: f.name }));
    try {
      await upload("sendMediaGroup", { ...base, media }, await Promise.all(list.map((f, i) => part(f, `f${i}`))));
    } catch (err) {
      if (!/^sendMediaGroup: 400/.test(err.message)) throw err;
      log(`album refused (${err.message}); files sent one by one`);
      for (const f of list) await single(kind, f);
    }
  }
}
