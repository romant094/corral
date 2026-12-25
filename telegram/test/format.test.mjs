import { test } from "node:test";
import assert from "node:assert/strict";
import { escapeText, foldReply, richParts, markdownToHtml, FOLD_CHARS } from "../format.mjs";

test("markdownToHtml: Claude's Markdown as Telegram HTML", () => {
  const md = [
    "**Done.** The `a < b` check and *one* fix in snake_case_name.",
    "## Next",
    "- see [docs](https://x.dev/a?b=1&c=2)",
    "> quoted",
    "```js",
    "if (a < b) {}",
    "```",
    "| a | b |",
    "|---|---|",
  ].join("\n");
  assert.equal(markdownToHtml(md), [
    "<b>Done.</b> The <code>a &lt; b</code> check and <i>one</i> fix in snake_case_name.",
    "<b>Next</b>",
    '• see <a href="https://x.dev/a?b=1&amp;c=2">docs</a>',
    "<blockquote>quoted</blockquote>",
    '<pre><code class="language-js">if (a &lt; b) {}</code></pre>',
    "<pre>| a | b |\n|---|---|</pre>",
  ].join("\n"));
});

test("escapeText: < outside code only", () => {
  assert.equal(escapeText("a < b & `x<y` here"), "a &lt; b &amp; `x<y` here");
  assert.equal(escapeText("```html\n<div>\n```\n<p>"), "```html\n<div>\n```\n&lt;p>");
});

test("the fold limit is the person's: 0 never folds, a low one folds early", () => {
  const md = "Opening.\n\n## Part\n\nBody text.";
  assert.equal(foldReply(md, 0), md);
  assert.match(foldReply(md, 10), /<details><summary>Part<\/summary>/);
  assert.equal(foldReply(md, 5000), md);
});

test("a short reply goes as it is", () => {
  assert.equal(foldReply("Done. **All** tests pass."), "Done. **All** tests pass.");
});

test("a long reply keeps its opening, folds each section, and keeps a closing question in view", () => {
  const long = "x".repeat(FOLD_CHARS);
  const md = [
    "Opening line.",
    "",
    "## What changed",
    "",
    `- one\n- two ${long}`,
    "",
    "## Checks",
    "",
    "```\nnode --test\n```",
    "",
    "Release it now?",
  ].join("\n");
  const out = foldReply(md);
  assert.ok(out.startsWith("Opening line.\n\n<details><summary>What changed</summary>"));
  assert.ok(out.includes("<details><summary>Checks</summary>\n\n```\nnode --test\n```\n</details>"));
  assert.ok(out.endsWith("</details>\n\nRelease it now?"));
});

test("a long reply without headings folds everything after its first paragraph", () => {
  const md = ["First paragraph.", ...Array.from({ length: 30 }, (_, i) => `Line ${i}`)].join("\n\n");
  const out = foldReply(md);
  assert.ok(out.startsWith("First paragraph.\n\n<details><summary>Details</summary>\n\nLine 0"));
});

test("richParts: a reply over the limit is cut at paragraphs, and a cut code block stays code", () => {
  const code = "```\n" + Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n") + "\n```";
  const parts = richParts(`Intro.\n\n${code}`, { limit: 200 });
  assert.ok(parts.length > 2);
  for (const p of parts.slice(1)) assert.match(p, /```/);
  for (const p of parts) assert.equal((p.match(/```/g) ?? []).length % 2, 0);
});


test("copyables: code blocks and lines that are only inline code; inline code in a sentence is not", async () => {
  const { copyables, copyMessages } = await import("../format.mjs");
  const md = "Text `a` here.\n\n`! cd /p && ./install.sh`\n\n1. `git status`\n\n```bash\nls -la\n```\n\n~~~\nx < y\n~~~";
  assert.deepEqual(copyables(md).map(c => [c.text, c.lang]), [["! cd /p && ./install.sh", ""], ["git status", ""], ["ls -la", "bash"], ["x < y", ""]]);
  assert.deepEqual(copyMessages([{ text: "a & b", lang: "" }, { text: "1\n2", lang: "" }, { text: "cd /p\nls", lang: "bash" }]),
    ['<code>a &amp; b</code>\n\n<pre><code class="language-text">1\n2</code></pre>\n\n<pre><code class="language-text">cd /p\nls</code></pre>']);
  assert.deepEqual(copyables("No code at all."), []);
});

test("copyables: a command inside a sentence is copied once; names, paths and expressions are not", async () => {
  const { copyables } = await import("../format.mjs");
  const texts = (md) => copyables(md).map(c => c.text);
  assert.deepEqual(texts("**To turn on:** run `! ./install.sh`, then `git status --short` and `./run.sh`."),
    ["! ./install.sh", "git status --short", "./run.sh"]);
  assert.deepEqual(texts("Run `FOO=1 npm test`, then `npm test`.\n\n```\nnpm test\n```"), ["FOO=1 npm test", "npm test"]);
  assert.deepEqual(texts("See `telegram/rich.mjs`, `quote.text`, `x < y`, `a = b`, `Settings > General`, `[In reply to x]`."), []);
});
