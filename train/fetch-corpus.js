// Download the v0.1 canon: public-domain books from Project Gutenberg.
// Every text here is public domain in the US. Gutenberg's own header and
// licence footer are stripped, as their terms ask when redistributing.

import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { sha256 } from '../engine/sha256.js';

const BOOKS = [
  [205, 'Henry David Thoreau, Walden, and On the Duty of Civil Disobedience'],
  [34901, 'John Stuart Mill, On Liberty'],
  [147, 'Thomas Paine, Common Sense'],
  [3742, 'Thomas Paine, Rights of Man'],
  [1404, 'Hamilton, Madison and Jay, The Federalist Papers'],
  [2944, 'Ralph Waldo Emerson, Essays, First Series'],
  [3300, 'Adam Smith, The Wealth of Nations'],
  [7370, 'John Locke, Second Treatise of Government'],
  [2680, 'Marcus Aurelius, Meditations'],
  [216, 'Lao Tzu, Tao Te Ching'],
  [132, 'Sun Tzu, The Art of War'],
  [20203, 'Benjamin Franklin, Autobiography'],
  [1232, 'Niccolo Machiavelli, The Prince'],
  [5827, 'Bertrand Russell, The Problems of Philosophy'],
  [1228, 'Charles Darwin, On the Origin of Species'],
];

const RAW = 'data/corpus/raw';

function strip(text) {
  text = text.replace(/\r\n/g, '\n');
  const start = text.search(/\*\*\* ?START OF (THE|THIS) PROJECT GUTENBERG[^\n]*\n/i);
  const end = text.search(/\*\*\* ?END OF (THE|THIS) PROJECT GUTENBERG/i);
  if (start >= 0) text = text.slice(text.indexOf('\n', start) + 1, end > start ? end : undefined);
  return text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/_/g, '')
    .trim();
}

async function main() {
  await mkdir(RAW, { recursive: true });
  const parts = [];
  const sources = [];
  for (const [id, title] of BOOKS) {
    const file = `${RAW}/${id}.txt`;
    if (!existsSync(file)) {
      const url = `https://www.gutenberg.org/cache/epub/${id}/pg${id}.txt`;
      const res = await fetch(url, { headers: { 'User-Agent': 'seed-corpus-fetch/0.1' } });
      if (!res.ok) { console.error(`skip ${id}: HTTP ${res.status}`); continue; }
      await writeFile(file, await res.text());
    }
    const raw = await readFile(file, 'utf8');
    const head = (raw.match(/Title: ([^\r\n]+)/) || [])[1] || '?';
    const body = strip(raw);
    parts.push(body);
    sources.push({ id, title, gutenbergTitle: head, chars: body.length, sha256: sha256(body) });
    console.log(`${id}\t${body.length}\t${head}`);
  }
  const corpus = parts.join('\n\n\n');
  await writeFile('data/corpus.txt', corpus);
  await writeFile('data/corpus-sources.json', JSON.stringify({ sha256: sha256(corpus), chars: corpus.length, sources }, null, 2));
  console.log(`corpus: ${corpus.length} chars, sha256 ${sha256(corpus)}`);
}

main();
