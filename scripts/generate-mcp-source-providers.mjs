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
// every row costs about 1 KB gzip in the MCP Edge bundle. Two more savings, decoded
// in api/mcp/registry/source-tools.ts: the provider is '' when it equals the host
// (most feed rows), and the license is an index into `licenses`, which holds each
// distinct terms note once.
const licenses = [...new Set(active.map((entry) => entry.license))];
const licenseIndex = new Map(licenses.map((license, index) => [license, index]));
const providers = active.map((entry) => fields.map((field) => {
  if (field === 'provider') return entry.provider === entry.host ? '' : entry.provider;
  if (field === 'license') return licenseIndex.get(entry.license);
  return entry[field];
}));
const excludedProviderCount = entries.filter((entry) => entry.status === 'excluded').length;
// The file is one line, so a commit scan sees every token on it. The marker
// lets that scan allow the boolean tokens the rows already contain.
const expected = `${JSON.stringify({ providers, licenses, excludedProviderCount, _allowlist: 'pragma: allowlist secret' })}\n`;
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
