#!/usr/bin/env node
/**
 * Idempotent, dry-run-by-default backfill of historical Clerk users into
 * Convex `users` via `internal.users.backfillFromClerkBatch`.
 *
 * Usage:
 *   # Dry run (default — counts inserts/patches/skips, writes nothing)
 *   node scripts/backfill-clerk-users.mjs
 *
 *   # Apply all missing Clerk users in 150-row batches
 *   node scripts/backfill-clerk-users.mjs --apply
 *
 *   # Canary slice (first 500 Clerk users)
 *   node scripts/backfill-clerk-users.mjs --apply --offset 0 --limit 500
 *
 * Safety invariants:
 * - Loads credentials only via `loadEnvFile()` from `scripts/_env-file.mjs`.
 * - Preserves Clerk's true `created_at` (`firstSeenAt`) and `last_sign_in_at`
 *   (`lastSeenAt`), never fabricates `termsAcceptedAt`, and never triggers
 *   lifecycle enrollment (enforced inside `internal.users.backfillFromClerkBatch`).
 * - Prints aggregate counters only — never logs email addresses or PII.
 */

import { fileURLToPath } from 'node:url';
import { ConvexHttpClient } from 'convex/browser';
import { loadEnvFile } from './_env-file.mjs';

const CLERK_API_BASE = 'https://api.clerk.com/v1';
const USER_AGENT = 'worldmonitor-clerk-backfill/1.0 (+https://www.worldmonitor.app)';
const DEFAULT_CLERK_PAGE_SIZE = 500;
const DEFAULT_CONVEX_BATCH_SIZE = 150;
const MAX_CONVEX_BATCH_SIZE = 200;

export function parseArgs(argv) {
  const opts = {
    apply: false,
    offset: 0,
    limit: Infinity,
    batchSize: DEFAULT_CONVEX_BATCH_SIZE,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') {
      opts.apply = true;
    } else if (arg === '--dry-run') {
      opts.apply = false;
    } else if (arg === '--offset') {
      const val = Number(argv[++i]);
      if (!Number.isInteger(val) || val < 0) throw new Error(`Invalid --offset: ${val}`);
      opts.offset = val;
    } else if (arg === '--limit') {
      const val = Number(argv[++i]);
      if (!Number.isInteger(val) || val <= 0) throw new Error(`Invalid --limit: ${val}`);
      opts.limit = val;
    } else if (arg === '--batch-size') {
      const val = Number(argv[++i]);
      if (!Number.isInteger(val) || val <= 0 || val > MAX_CONVEX_BATCH_SIZE) {
        throw new Error(`Invalid --batch-size (1..${MAX_CONVEX_BATCH_SIZE}): ${val}`);
      }
      opts.batchSize = val;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

export function extractClerkBackfillRecord(user) {
  if (!user || typeof user !== 'object') return null;
  const userId = typeof user.id === 'string' ? user.id.trim() : '';
  const createdAt =
    typeof user.created_at === 'number' && Number.isFinite(user.created_at) && user.created_at > 0
      ? user.created_at
      : null;
  if (!userId || createdAt === null) return null;

  const addresses = Array.isArray(user.email_addresses) ? user.email_addresses : [];
  const primaryId = typeof user.primary_email_address_id === 'string' ? user.primary_email_address_id : null;

  const readAddr = (entry) => {
    if (!entry || typeof entry !== 'object') return null;
    const raw = typeof entry.email_address === 'string' ? entry.email_address.trim() : '';
    return raw ? { email: raw, verified: entry.verification?.status === 'verified' } : null;
  };

  let email;
  if (primaryId) {
    const primary = readAddr(addresses.find((a) => a && typeof a === 'object' && a.id === primaryId));
    if (primary) email = primary.email;
  }
  if (!email) {
    const verified = addresses.map(readAddr).find((a) => a?.verified);
    email = verified?.email ?? addresses.map(readAddr).find(Boolean)?.email;
  }

  const updatedAt =
    typeof user.updated_at === 'number' &&
    Number.isFinite(user.updated_at) &&
    user.updated_at > 0
      ? user.updated_at
      : undefined;

  const lastSignInAt =
    typeof user.last_sign_in_at === 'number' &&
    Number.isFinite(user.last_sign_in_at) &&
    user.last_sign_in_at > 0
      ? user.last_sign_in_at
      : undefined;

  return {
    userId,
    ...(email ? { email } : {}),
    createdAt,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(lastSignInAt !== undefined ? { lastSignInAt } : {}),
  };
}

async function fetchClerkPage(clerkKey, offset, limit) {
  const url = `${CLERK_API_BASE}/users?limit=${limit}&offset=${offset}&order_by=%2Bcreated_at`;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${clerkKey}`,
        'User-Agent': USER_AGENT,
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 429 && attempt < 4) {
      const retryAfter = Number(res.headers.get('retry-after'));
      const delayMs = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(15_000, retryAfter * 1000)
        : Math.min(10_000, 1000 * 2 ** attempt);
      await new Promise((r) => setTimeout(r, delayMs));
      continue;
    }
    if (!res.ok) {
      throw new Error(`Clerk GET /v1/users failed (offset=${offset}): HTTP ${res.status}`);
    }
    const data = await res.json();
    if (!Array.isArray(data)) {
      throw new Error(`Unexpected Clerk response shape at offset=${offset}`);
    }
    return data;
  }
  throw new Error(`Clerk GET /v1/users exhausted retries at offset=${offset}`);
}

export async function runBackfill(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  loadEnvFile(import.meta.url, {
    only: ['CLERK_SECRET_KEY', 'CONVEX_URL', 'CONVEX_DEPLOY_KEY'],
  });

  const clerkKey = (process.env.CLERK_SECRET_KEY ?? '').trim();
  const convexUrl = (process.env.CONVEX_URL ?? '').trim();
  const deployKey = (process.env.CONVEX_DEPLOY_KEY ?? '').trim();
  if (!clerkKey) throw new Error('CLERK_SECRET_KEY is required');
  if (!convexUrl) throw new Error('CONVEX_URL is required');
  if (!deployKey) throw new Error('CONVEX_DEPLOY_KEY is required');

  const client = new ConvexHttpClient(convexUrl);
  client.setAdminAuth(deployKey);

  const totals = {
    mode: opts.apply ? 'apply' : 'dry-run',
    scanned: 0,
    batches: 0,
    inserted: 0,
    patchedEmail: 0,
    alreadyExists: 0,
    skippedDeleting: 0,
    skippedInvalid: 0,
  };

  const PAGE_OVERLAP = 10;
  let offset = opts.offset;
  let remaining = opts.limit;
  const seenUserIds = new Set();

  while (remaining > 0) {
    const pageLimit = Math.min(DEFAULT_CLERK_PAGE_SIZE, remaining);
    const page = await fetchClerkPage(clerkKey, offset, pageLimit);
    if (page.length === 0) break;

    const records = [];
    for (const rawUser of page) {
      const record = extractClerkBackfillRecord(rawUser);
      if (!record) {
        totals.scanned += 1;
        totals.skippedInvalid += 1;
        continue;
      }
      if (seenUserIds.has(record.userId)) continue;
      seenUserIds.add(record.userId);
      totals.scanned += 1;
      records.push(record);
    }

    for (let i = 0; i < records.length; i += opts.batchSize) {
      const slice = records.slice(i, i + opts.batchSize);
      const res = await client.mutation('users:backfillFromClerkBatch', {
        records: slice,
        dryRun: !opts.apply,
      });
      totals.batches += 1;
      totals.inserted += res.inserted ?? 0;
      totals.patchedEmail += res.patchedEmail ?? 0;
      totals.alreadyExists += res.alreadyExists ?? 0;
      totals.skippedDeleting += res.skippedDeleting ?? 0;
      totals.skippedInvalid += res.skippedInvalid ?? 0;
    }

    // Overlap full pages by a small margin (deduped via `seenUserIds`) so
    // mid-run account deletions shifting lower offsets cannot skip records.
    const reachedEnd = page.length < pageLimit;
    const step = reachedEnd || page.length <= PAGE_OVERLAP ? page.length : page.length - PAGE_OVERLAP;
    offset += step;
    if (Number.isFinite(remaining)) remaining -= records.length;
    console.log(
      JSON.stringify({
        event: 'clerk_users_backfill_progress',
        nextOffset: offset,
        ...totals,
      }),
    );
    if (reachedEnd) break;
  }

  console.log(JSON.stringify({ event: 'clerk_users_backfill_complete', ...totals }, null, 2));
  return totals;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runBackfill().catch((err) => {
    console.error('[backfill-clerk-users] failed:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
