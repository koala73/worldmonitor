#!/usr/bin/env node
// Keep build-only attribution evidence out of the MCP Edge bundle.
import { readFileSync, writeFileSync } from 'node:fs';

const source = new URL('../shared/source-attribution-manifest.json', import.meta.url);
const output = new URL('../api/mcp/registry/_source-providers.generated.json', import.meta.url);
const fields = ['host', 'provider', 'kind', 'status', 'license'];
const { entries } = JSON.parse(readFileSync(source, 'utf8'));
// MCP exposes only active provider rows and the excluded population's count.
// Do this projection at build time rather than shipping discarded records to Edge.
const active = entries.filter((entry) => entry.observed === true
  && entry.catalogActive !== false
  && (entry.status === 'reviewed' || entry.status === 'terms-review'));
// Rows are positional arrays in `fields` order: repeating the key names on
// every row costs about 1 KB gzip in the MCP Edge bundle. Omit `provider`
// when it equals `host` and intern repeated `license` strings to keep the
// Edge bundle under its 1 MiB ceiling.
const licenseCounts = new Map();
for (const entry of active) {
  licenseCounts.set(entry.license, (licenseCounts.get(entry.license) || 0) + 1);
}
const licenses = [...licenseCounts.entries()]
  .filter(([, count]) => count > 1)
  .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  .map(([text]) => text);
const licenseIndex = new Map(licenses.map((text, idx) => [text, idx]));
const providers = active.map((entry) => [
  entry.host,
  entry.provider === entry.host ? '' : entry.provider,
  entry.kind,
  entry.status,
  licenseIndex.has(entry.license) ? licenseIndex.get(entry.license) : entry.license,
]);
const excludedProviderCount = entries.filter((entry) => entry.status === 'excluded').length;
const expected = `${JSON.stringify({ licenses, providers, excludedProviderCount })}\n`;
if (process.argv.includes('--check')) {
  let actual;
  try { actual = readFileSync(output, 'utf8'); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (actual !== expected) {
    console.error('MCP source providers are stale; run npm run generate');
    process.exitCode = 1;
  }
} else {
  writeFileSync(output, expected);
}
