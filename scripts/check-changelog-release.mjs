#!/usr/bin/env node
// Fails when package.json carries a version that has no dated release heading
// in the changelogs (#11511). Eight months of releases once sat under
// "Unreleased" because nothing tied a version bump to a changelog heading.
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CHANGELOG_FILES = ['CHANGELOG.md', 'docs/changelog.mdx', 'docs/zh/changelog.mdx'];

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// The shape regex alone accepts 2026-99-99 or "February 30"; round-trip through
// Date.UTC so only real calendar dates count.
function isCalendarDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function hasReleaseHeading(file, source, version) {
  const v = escapeRegExp(version);
  if (file.endsWith('.md')) {
    const pattern = new RegExp(`^## \\[${v}\\] - (\\d{4})-(\\d{2})-(\\d{2})\\s*$`, 'gm');
    return [...source.matchAll(pattern)].some(([, y, m, d]) => isCalendarDate(+y, +m, +d));
  }
  const pattern = new RegExp(`^<Update label="v${v} - ([A-Z][a-z]+) (\\d{1,2}), (\\d{4})"`, 'gm');
  return [...source.matchAll(pattern)].some(([, month, d, y]) => {
    const m = MONTHS.indexOf(month) + 1;
    return m > 0 && isCalendarDate(+y, m, +d);
  });
}

/** @param {Record<string, string | undefined>} sources file path -> contents */
export function missingReleaseHeadings(version, sources) {
  return CHANGELOG_FILES.filter((file) => !hasReleaseHeading(file, sources[file] ?? '', version));
}

function main() {
  const rootFlag = process.argv.indexOf('--root');
  const root = rootFlag > -1
    ? path.resolve(process.argv[rootFlag + 1])
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const sources = {};
  for (const file of CHANGELOG_FILES) {
    try { sources[file] = readFileSync(path.join(root, file), 'utf8'); } catch {}
  }
  const missing = missingReleaseHeadings(version, sources);
  if (missing.length) {
    console.error(`[changelog:check] package.json is ${version}, but these changelogs have no dated heading for it:`);
    for (const file of missing) console.error(`- ${file}`);
    console.error('Move the Unreleased entries under a release heading (see CONTRIBUTING.md, "Cutting a release").');
    process.exit(1);
  }
  console.log(`[changelog:check] OK. ${CHANGELOG_FILES.join(', ')} have a dated heading for ${version}.`);
}

// realpath both sides: argv keeps a symlinked path, import.meta.url does not,
// and a mismatch would skip main() and exit 0 without checking anything.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();
