#!/usr/bin/env node
// Generates two files from data/telegram-channels.json, the one file a Telegram
// channel is added to:
//   shared/telegram-channel-trust.json            public trust fields, for the browser, server and relay
//   scripts/shared/telegram-outlet-profile.json   outlet profiles, for the server and the media framing seeder
// They are separate so the browser does not ship outlet profiles and api/mcp.ts
// does not ship the poll settings.
//
//   node scripts/generate-telegram-channel-trust.mjs            # rewrite the files
//   node scripts/generate-telegram-channel-trust.mjs --check    # exit 1 when one is stale
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './lib/main-module.mjs';
import { outletProfileProblems } from './lib/outlet-catalog.mjs';

const path = (relative) => fileURLToPath(new URL(`../${relative}`, import.meta.url));
const SOURCE = 'data/telegram-channels.json';
const TRUST_OUTPUT = 'shared/telegram-channel-trust.json';
const OUTLET_OUTPUT = 'scripts/shared/telegram-outlet-profile.json';
const OUTLETS = 'scripts/shared/outlet-profile.json';
const COUNTRIES = 'scripts/shared/iso2-to-region.json';

const HANDLE = /^[a-zA-Z][a-zA-Z0-9_]{4,31}$/;
const TYPES = new Set(['wire', 'gov', 'intel', 'mainstream', 'market', 'tech', 'other']);
const RISKS = new Set(['low', 'medium', 'high']);
const CHANNEL_FIELDS = new Set(['handle', 'label', 'topic', 'tier', 'enabled', 'region', 'maxMessages', 'trust', 'repeatsOtherOutlets', 'outlet']);
const TRUST_FIELDS = new Set(['tier', 'type', 'risk', 'stateAffiliated', 'knownBiases', 'note']);

const isText = (value) => typeof value === 'string' && value.trim() !== '';
const unknownFields = (value, allowed) => Object.keys(value).filter((key) => !allowed.has(key));

function channelProblems(channel, sharedOutlets, validCountries) {
  const problems = [];
  const trust = channel.trust ?? {};
  for (const field of unknownFields(channel, CHANNEL_FIELDS)) problems.push(`unknown field ${field}`);
  for (const field of unknownFields(trust, TRUST_FIELDS)) problems.push(`unknown field trust.${field}`);
  if (!isText(channel.handle) || !HANDLE.test(channel.handle)) problems.push('handle is not a Telegram username');
  for (const field of ['label', 'topic', 'region']) {
    if (!isText(channel[field])) problems.push(`${field} is required`);
  }
  if (![1, 2, 3].includes(channel.tier)) problems.push('tier (poll priority) must be 1 to 3');
  if (!Number.isInteger(channel.maxMessages) || channel.maxMessages < 1 || channel.maxMessages > 50) {
    problems.push('maxMessages must be a whole number from 1 to 50');
  }
  if (typeof channel.enabled !== 'boolean') problems.push('enabled must be true or false');
  if (![1, 2, 3, 4].includes(trust.tier)) problems.push('trust.tier must be 1 to 4');
  if (!TYPES.has(trust.type)) problems.push(`trust.type must be one of ${[...TYPES].join(', ')}`);
  if (!RISKS.has(trust.risk)) problems.push(`trust.risk must be one of ${[...RISKS].join(', ')}`);
  if (!isText(trust.note)) problems.push('trust.note is required');
  if (trust.stateAffiliated !== undefined && !isText(trust.stateAffiliated)) problems.push('trust.stateAffiliated must be text');
  if (trust.knownBiases !== undefined && !(Array.isArray(trust.knownBiases) && trust.knownBiases.every(isText))) {
    problems.push('trust.knownBiases must be a list of text');
  }
  if (typeof channel.repeatsOtherOutlets !== 'boolean') {
    problems.push('repeatsOtherOutlets must be true or false: does the channel only repeat headlines other outlets reported?');
  }
  const shared = Object.hasOwn(sharedOutlets, channel.label);
  if (shared && channel.outlet) problems.push(`outlet is already in ${OUTLETS}, so remove it here`);
  if (!shared && !channel.outlet) problems.push('outlet is required (country, audience, language, ownershipClass)');
  if (channel.outlet) {
    for (const problem of outletProfileProblems(channel.outlet, validCountries)) problems.push(`outlet: ${problem}`);
  }
  return problems;
}

/**
 * The trust entry of every enabled channel, and every outlet profile. A disabled
 * channel keeps its profile: Google News still carries that publisher's headlines. Throws with every problem found.
 */
export function buildTelegramChannelFiles(config, sharedOutlets, validCountries) {
  const problems = [];
  const seen = new Map();
  const channels = Object.values(config.channels).flat();
  for (const channel of channels) {
    const where = channel.handle ?? channel.label ?? 'unnamed channel';
    for (const problem of channelProblems(channel, sharedOutlets, validCountries)) problems.push(`${where}: ${problem}`);
    for (const key of [`handle ${String(channel.handle).toLowerCase()}`, `label ${channel.label}`]) {
      if (seen.has(key)) problems.push(`${where}: same ${key} as ${seen.get(key)}`);
      seen.set(key, where);
    }
  }
  if (problems.length) throw new Error(`${SOURCE} has problems:\n  ${problems.join('\n  ')}`);
  return {
    trust: channels.filter((channel) => channel.enabled).map(({ handle, label, trust, repeatsOtherOutlets }) => ({ handle, name: label, ...trust, repeatsOtherOutlets })),
    outlets: Object.fromEntries(channels.filter((channel) => channel.outlet).map(({ label, outlet }) => [label, outlet])),
  };
}

export function main(argv = process.argv.slice(2)) {
  const readJson = (relative) => JSON.parse(readFileSync(path(relative), 'utf8'));
  let files;
  try {
    const validCountries = new Set([...Object.keys(readJson(COUNTRIES)), 'INTL', 'EU']);
    const { trust, outlets } = buildTelegramChannelFiles(readJson(SOURCE), readJson(OUTLETS), validCountries);
    files = [[TRUST_OUTPUT, trust], [OUTLET_OUTPUT, outlets]]
      .map(([output, value]) => [output, `${JSON.stringify(value, null, 2)}\n`]);
  } catch (error) {
    console.error(error.message);
    return 1;
  }
  if (!argv.includes('--check')) {
    for (const [output, next] of files) writeFileSync(path(output), next);
    return 0;
  }
  const stale = files.filter(([output, next]) => {
    try { return readFileSync(path(output), 'utf8') !== next; } catch { return true; }
  });
  for (const [output] of stale) console.error(`${output} is stale. Run: npm run generate`);
  return stale.length ? 1 : 0;
}

if (isMainModule(import.meta.url, process.argv[1])) process.exitCode = main();
