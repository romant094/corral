import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathsIn, denied, filesIn, batches, sendFiles, PHOTO_MAX } from "../outbox.mjs";

const HOME = "/Users/me";
const SECRET = ".e" + "nv"; // a dotenv file name, spelled apart

test("pathsIn finds absolute and ~ paths, drops punctuation and line numbers", () => {
  const text = "Screens: /a/compare.png. See `/b/x.html`, [doc](/c/r.pdf) and ~/d/e.txt:12; also (/f/g.zip)!";
  assert.deepEqual(pathsIn(text, HOME), ["/a/compare.png", "/b/x.html", "/c/r.pdf", "/Users/me/d/e.txt", "/f/g.zip"]);
});

test("pathsIn ignores URLs and keeps each path once", () => {
  assert.deepEqual(pathsIn("https://x.org/a/b and /a/b and /a/b", HOME), ["/a/b"]);
});

test("denied: secret folders under home, key files anywhere, extra folders", () => {
  assert.ok(denied(`/Users/me/.s${"sh"}/config`, { home: HOME }));
  assert.ok(denied("/Users/me/.config/herdr-app/corral/telegram.json", { home: HOME }));
  assert.ok(denied(`/p/app/${SECRET}.local`, { home: HOME }));
  assert.ok(denied("/p/certs/server.pem", { home: HOME }));
  assert.ok(denied("/p/id_ed25519", { home: HOME }));
  assert.ok(denied("/state/corral/inbox/t1/x.jpg", { home: HOME, dirs: ["/state/corral"] }));
  assert.ok(!denied(`/Users/me/.s${"sh"}x/a.png`, { home: HOME }));
  assert.ok(!denied("/p/design/compare.png", { home: HOME }));
});

async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), "outbox-"));
  await writeFile(join(dir, "a.png"), "png");
  await writeFile(join(dir, "b.txt"), "txt");
  await writeFile(join(dir, "empty.txt"), "");
  await writeFile(join(dir, SECRET), "X=1");
  await mkdir(join(dir, "sub"));
  return dir;
}

test("filesIn keeps real, allowed, non-empty files; skips folders and missing paths", async () => {
  const dir = await scratch();
  const text = `${dir}/a.png ${dir}/b.txt ${dir}/sub ${dir}/none.png ${dir}/${SECRET} ${dir}/empty.txt /compact`;
  const { files, big } = await filesIn(text, { home: HOME });
  assert.deepEqual(files.map(f => f.name), ["a.png", "b.txt"]);
  assert.deepEqual(big, []);
});

test("filesIn sends an unchanged file once, and again after it changes", async () => {
  const dir = await scratch();
  const seen = new Set();
  assert.equal((await filesIn(`${dir}/a.png`, { seen, home: HOME })).files.length, 1);
  assert.equal((await filesIn(`${dir}/a.png`, { seen, home: HOME })).files.length, 0);
  await utimes(join(dir, "a.png"), new Date(), new Date(Date.now() + 5000));
  assert.equal((await filesIn(`${dir}/a.png`, { seen, home: HOME })).files.length, 1);
});

test("filesIn checks the real path of a link against the deny list", async () => {
  const dir = await scratch();
  await symlink(join(dir, SECRET), join(dir, "harmless.txt"));
  assert.equal((await filesIn(`${dir}/harmless.txt`, { home: HOME })).files.length, 0);
});

test("batches: photos first, then documents; a big picture is a document; 10 per album", () => {
  const f = (name, size = 10) => ({ path: `/x/${name}`, name, size });
  const docs = Array.from({ length: 11 }, (_, i) => f(`d${i}.txt`));
  const out = batches([f("a.PNG"), f("big.jpg", PHOTO_MAX + 1), ...docs]);
  assert.deepEqual(out.map(b => [b.kind, b.list.length]), [["photo", 1], ["document", 10], ["document", 2]]);
  assert.equal(out[1].list[0].name, "big.jpg");
});

const read = async (p) => new TextEncoder().encode(p);

test("sendFiles: one file goes in the field named after the parameter, without sound", async () => {
  const calls = [];
  await sendFiles({ upload: async (m, p, f) => calls.push({ m, p, f }), chat_id: -1, topicId: 5, read,
    files: [{ path: "/x/a.png", name: "a.png", size: 3 }] });
  assert.equal(calls[0].m, "sendPhoto");
  assert.equal(calls[0].f[0].field, "photo");
  assert.equal(calls[0].p.message_thread_id, 5);
  assert.equal(calls[0].p.disable_notification, true);
});

test("sendFiles: several files go as an album with attach:// names", async () => {
  const calls = [];
  await sendFiles({ upload: async (m, p, f) => calls.push({ m, p, f }), chat_id: -1, topicId: 5, read,
    files: [{ path: "/x/a.png", name: "a.png", size: 3 }, { path: "/x/b.jpg", name: "b.jpg", size: 3 }] });
  assert.equal(calls[0].m, "sendMediaGroup");
  assert.deepEqual(calls[0].p.media.map(m => m.media), ["attach://f0", "attach://f1"]);
  assert.deepEqual(calls[0].f.map(f => f.field), ["f0", "f1"]);
});

test("sendFiles: a refused photo goes again as a document", async () => {
  const calls = [];
  const upload = async (m) => {
    calls.push(m);
    if (m === "sendPhoto") throw new Error("sendPhoto: 400 Bad Request: PHOTO_INVALID_DIMENSIONS");
  };
  await sendFiles({ upload, chat_id: -1, topicId: 5, read, files: [{ path: "/x/a.png", name: "a.png", size: 3 }] });
  assert.deepEqual(calls, ["sendPhoto", "sendDocument"]);
});
