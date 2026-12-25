// The plain text of a rich message (Bot API 10.x) that Telegram sends back: the message a person
// answers, or the part of it they quoted. Neither has its text in `text`.

// RichText: a string, an array of them, or an object that wraps one.
export function richTextPlain(t) {
  if (t == null) return "";
  if (typeof t === "string") return t;
  if (Array.isArray(t)) return t.map(richTextPlain).join("");
  if (t.button) return richTextPlain(t.button.text);
  return richTextPlain(t.text ?? t.alternative_text ?? t.expression);
}

// RichBlock: its own text, then the blocks inside it, one per line.
function blockPlain(b) {
  if (!b) return "";
  return [
    richTextPlain(b.summary),
    richTextPlain(b.text ?? b.expression),
    ...(b.blocks ?? []).map(blockPlain),
    ...(b.items ?? []).map(i => [i.label, (i.blocks ?? []).map(blockPlain).join("\n")].filter(Boolean).join(" ")),
    ...(b.cells ?? []).map(row => row.map(c => richTextPlain(c.text)).join(" | ")),
    richTextPlain(b.credit),
    richTextPlain(b.caption),
  ].filter(Boolean).join("\n");
}

export const richMessagePlain = (m) => (m?.blocks ?? []).map(blockPlain).filter(Boolean).join("\n");

// The quoted part. From a rich message `text` is empty and `rich_texts` has one element per
// paragraph, heading, cell…
export const quotePlain = (q) => q?.text || (q?.rich_texts ?? []).map(richTextPlain).filter(Boolean).join("\n");
