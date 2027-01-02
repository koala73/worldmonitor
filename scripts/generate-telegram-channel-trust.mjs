#!/usr/bin/env node
// Generates shared/telegram-channel-trust.json from data/telegram-channels.json,
// the one file a Telegram channel is added to. The browser, the server and the
// relay read the generated file: it holds only the public trust fields, so the
// outlet profiles stay out of the browser bundle.
//
//   node scripts/generate-telegram-channel-trust.mjs            # rewrite the file
//   node scripts/generate-telegram-channel-trust.mjs --check    # exit 1 when it is stale
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './lib/main-module.mjs';

const path = (relative) => fileURLToPath(new URL(`../${relative}`, import.meta.url));
const SOURCE = 'data/telegram-channels.json';
const OUTPUT = 'shared/telegram-channel-trust.json';
const OUTLETS = 'scripts/shared/outlet-profile.json';

const HANDLE = /^[a-zA-Z][a-zA-Z0-9_]{4,31}$/;
const TYPES = new Set(['wire', 'gov', 'intel', 'mainstream', 'market', 'tech', 'other']);
const RISKS = new Set(['low', 'medium', 'high']);
const CHANNEL_FIELDS = new Set(['handle', 'label', 'topic', 'tier', 'enabled', 'region', 'maxMessages', 'trust', 'repeatsOtherOutlets', 'outlet']);
const TRUST_FIELDS = new Set(['tier', 'type', 'risk', 'stateAffiliated', 'knownBiases', 'note']);

const isText = (value) => typeof value === 'string' && value.trim() !== '';
const unknownFields = (value, allowed) => Object.keys(value).filter((key) => !allowed.has(key));

function channelProblems(channel, sharedOutlets) {
  const problems = [];
  const trust = channel.trust ?? {};
  for (const field of unknownFields(channel, CHANNEL_FIELDS)) problems.push(`unknown field ${field}`);
  for (const field of unknownFields(trust, TRUST_FIELDS)) problems.push(`unknown field trust.${field}`);
  if (!HANDLE.test(channel.handle)) problems.push('handle is not a Telegram username');
  if (!isText(channel.label)) problems.push('label is required');
  if (typeof channel.enabled !== 'boolean') problems.push('enabled must be true or false');
  if (![1, 2, 3, 4].includes(trust.tier)) problems.push('trust.tier must be 1 to 4');
  if (!TYPES.has(trust.type)) problems.push(`trust.type must be one of ${[...TYPES].join(', ')}`);
  if (!RISKS.has(trust.risk)) problems.push(`trust.risk must be one of ${[...RISKS].join(', ')}`);
  if (!isText(trust.note)) problems.push('trust.note is required');
  if (typeof channel.repeatsOtherOutlets !== 'boolean') {
    problems.push('repeatsOtherOutlets must be true or false: does the channel only repeat headlines other outlets reported?');
  }
  const shared = Object.hasOwn(sharedOutlets, channel.label);
  if (shared && channel.outlet) problems.push(`outlet is already in ${OUTLETS}, so remove it here`);
  if (!shared && !channel.outlet) problems.push('outlet is required (country, audience, language, ownershipClass)');
  return problems;
}

/** The trust entry of every enabled channel. Throws with every problem found. */
export function buildTelegramChannelTrust(config, sharedOutlets) {
  const problems = [];
  const seen = new Map();
  const channels = Object.values(config.channels).flat();
  for (const channel of channels) {
    const where = channel.handle ?? channel.label ?? 'unnamed channel';
    for (const problem of channelProblems(channel, sharedOutlets)) problems.push(`${where}: ${problem}`);
    for (const key of [`handle ${String(channel.handle).toLowerCase()}`, `label ${channel.label}`]) {
      if (seen.has(key)) problems.push(`${where}: same ${key} as ${seen.get(key)}`);
      seen.set(key, where);
    }
  }
  if (problems.length) throw new Error(`${SOURCE} has problems:\n  ${problems.join('\n  ')}`);
  return channels
    .filter((channel) => channel.enabled)
    .map(({ handle, label, trust, repeatsOtherOutlets }) => ({ handle, name: label, ...trust, repeatsOtherOutlets }));
}

export function main(argv = process.argv.slice(2)) {
  const readJson = (relative) => JSON.parse(readFileSync(path(relative), 'utf8'));
  let next;
  try {
    next = `${JSON.stringify(buildTelegramChannelTrust(readJson(SOURCE), readJson(OUTLETS)), null, 2)}\n`;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
  if (!argv.includes('--check')) {
    writeFileSync(path(OUTPUT), next);
    return 0;
  }
  let current = '';
  try { current = readFileSync(path(OUTPUT), 'utf8'); } catch { /* A missing file is stale. */ }
  if (current === next) return 0;
  console.error(`${OUTPUT} is stale. Run: npm run generate`);
  return 1;
}

if (isMainModule(import.meta.url, process.argv[1])) process.exitCode = main();
