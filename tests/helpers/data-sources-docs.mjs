// The data-sources catalog is an index (docs/data-sources.mdx) plus focused
// topic pages (docs/data-sources/*.mdx), split so each page fits an agent's
// context window; docs/zh/ mirrors the layout. Tests that check what the
// catalog says read the whole set as one text: the topic pages in name order,
// then the index.
import { readFileSync, readdirSync } from 'node:fs';

const DOCS = new URL('../../docs/', import.meta.url);

export function dataSourcesPagePaths(lang = 'en') {
  const prefix = lang === 'zh' ? 'zh/' : '';
  const index = readFileSync(new URL(`${prefix}data-sources.mdx`, DOCS), 'utf8');
  const onDisk = readdirSync(new URL(`${prefix}data-sources/`, DOCS)).filter((f) => f.endsWith('.mdx')).sort();
  const unlinked = onDisk.filter((f) => !index.includes(`](/${prefix}data-sources/${f.slice(0, -4)})`));
  if (unlinked.length) throw new Error(`docs/${prefix}data-sources.mdx does not link ${unlinked.join(', ')}`);
  return [...onDisk.map((f) => `docs/${prefix}data-sources/${f}`), `docs/${prefix}data-sources.mdx`];
}

export function readDataSourcesDocs(lang = 'en') {
  return dataSourcesPagePaths(lang)
    .map((path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8'))
    .join('\n');
}
