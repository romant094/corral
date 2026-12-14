import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findSession, readSession, recentSessions, liveSessionIds } from "../sessions.mjs";

const SID = "11111111-2222-3333-4444-555555555555";
const line = (o) => JSON.stringify(o);

async function file(lines) {
  const dir = await mkdtemp(join(tmpdir(), "sess-"));
  const p = join(dir, "-p-a");
  await mkdir(p);
  await writeFile(join(p, `${SID}.jsonl`), lines.join("\n") + "\n");
  return { dir, path: join(p, `${SID}.jsonl`) };
}

test("readSession: the folder from cwd; a custom title before an AI title before the first prompt", async () => {
  const user = (content, extra = {}) => line({ type: "user", cwd: "/p/a-b", message: { content }, ...extra });
  let f = await file([user("Caveat: the messages below…"), user([{ type: "text", text: "  fix\n the bug " }])]);
  assert.deepEqual((({ id, cwd, title }) => ({ id, cwd, title }))(await readSession(f.path, SID)), { id: SID, cwd: "/p/a-b", title: "fix the bug" });
  f = await file([user("fix"), line({ type: "ai-title", aiTitle: "Old" }), line({ type: "ai-title", aiTitle: "New" })]);
  assert.equal((await readSession(f.path, SID)).title, "New");
  f = await file([user("fix"), line({ type: "custom-title", customTitle: "Mine" }), line({ type: "ai-title", aiTitle: "AI" })]);
  assert.equal((await readSession(f.path, SID)).title, "Mine");
  f = await file([line({ type: "summary", summary: "x" })]);
  assert.equal(await readSession(f.path, SID), null);
});

test("readSession: a large file is read at its two ends only", async () => {
  const filler = line({ type: "assistant", message: { content: "y".repeat(1000) } });
  const f = await file([line({ type: "user", cwd: "/p/a", message: { content: "start" } }), ...Array(400).fill(filler), line({ type: "ai-title", aiTitle: "Late title" })]);
  const s = await readSession(f.path, SID);
  assert.equal(s.cwd, "/p/a");
  assert.equal(s.title, "Late title");
});

test("findSession: by id only; recentSessions skips files that are not sessions", async () => {
  const f = await file([line({ type: "user", cwd: "/p/a", message: { content: "hi" } })]);
  await writeFile(join(f.dir, "-p-a", "notes.jsonl"), line({ cwd: "/x" }));
  assert.equal((await findSession(SID, f.dir)).cwd, "/p/a");
  assert.equal(await findSession("../../etc/passwd", f.dir), null);
  assert.equal(await findSession("22222222-2222-3333-4444-555555555555", f.dir), null);
  assert.deepEqual((await recentSessions(10, f.dir)).map(s => s.id), [SID]);
  assert.deepEqual(await recentSessions(10, join(f.dir, "missing")), []);
});

test("liveSessionIds: the session ids of running processes only", async () => {
  const dir = await mkdtemp(join(tmpdir(), "live-"));
  await writeFile(join(dir, "100.json"), line({ pid: 100, sessionId: "A" }));
  await writeFile(join(dir, "200.json"), line({ pid: 200, sessionId: "B" }));
  await writeFile(join(dir, "100.abc.key"), "secret");
  await writeFile(join(dir, "300.json"), "{half");
  assert.deepEqual([...await liveSessionIds(dir, (pid) => pid === 100)], ["A"]);
  assert.deepEqual([...await liveSessionIds(join(dir, "missing"))], []);
});
