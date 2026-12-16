// Inline markup for the page's own static copy, built with DOM calls so no
// string is ever parsed as HTML. Understood: <b>, <q>, <code>, plus span
// classes passed in `spans` as { tag: { cls, text } } (text fills an empty tag).
// Any other tag is shown as plain text.

const TAGS = new Set(['b', 'q', 'code']);

export function rich(parent, text, spans = {}) {
  const parts = [];
  let at = 0;
  for (const m of text.matchAll(/<([a-z]+)>([^<]*)<\/\1>/g)) {
    const span = spans[m[1]];
    if (!span && !TAGS.has(m[1])) continue;
    parts.push(document.createTextNode(text.slice(at, m.index)));
    const node = document.createElement(span ? 'span' : m[1]);
    if (span) node.className = span.cls;
    node.textContent = m[2] || span?.text || '';
    parts.push(node);
    at = m.index + m[0].length;
  }
  parts.push(document.createTextNode(text.slice(at)));
  parent.replaceChildren(...parts);
}
