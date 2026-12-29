# Living Investigations Mutating MCP Tools — Decision Record & Threat Model

This decision record covers the four user-scoped write tools registered in `api/mcp/registry/_investigations-tools.ts`:

- `pin_investigation` (`POST /api/investigations/v1/pin-investigation`)
- `subscribe_investigation_tripwire` (`POST /api/investigations/v1/subscribe-investigation-tripwire`)
- `unsubscribe_investigation_tripwire` (`POST /api/investigations/v1/subscribe-investigation-tripwire`)
- `vote_investigation` (`POST /api/investigations/v1/vote-investigation`)

It answers the seven required questions from `docs/adding-endpoints.mdx#mutating-mcp-tools`.

## 1. Abuse

- **Anonymous callers:** Rejected before dispatch. Each of these write tools declares `_subscriptionOnly: true` and `_requiresWriteScope: true`. `api/mcp/dispatch.ts` rejects anonymous callers (401), free accounts (`free_account` / `kind === 'free'`, 403), and operator/environment keys (`kind === 'env_key'`, 403 `WRITE_SCOPE_REQUIRED`).
- **Scope & consent gating:** Every OAuth bearer token (both `kind === 'pro'` and OAuth-issued `kind === 'user_key'`, including legacy pre-scope Redis records) fails closed with `403 INSUFFICIENT_SCOPE` unless the token carries explicit `mcp:write` scope granted via an opt-in checkbox on the OAuth consent page (`api/oauth/authorize.js` or `/mcp-grant` -> `api/internal/mcp-grant-mint.ts` -> `api/oauth/authorize-pro.ts`). Direct `X-WorldMonitor-Key` user keys (`wm_*` validated via Convex) are inherently user-bound Pro/API credentials.
- **Limits and enforcement:**
  - MCP entry: `api/mcp/dispatch.ts` enforces the authenticated plan's daily MCP tool-call quota (`api/mcp/quota.ts`, fail-closed on paid-tier accounts) and per-IP/per-principal rate limits before calling downstream RPCs.
  - Downstream Edge RPC entry: `server/gateway.ts` registers all three write endpoints in `ACCOUNT_PRIVATE_RPC_PATHS`, `PREMIUM_RPC_PATHS`, `ENDPOINT_ENTITLEMENTS` (`investigations.actions`), and `RPC_CACHE_TIER` (`no-store`), enforcing authenticated `x-user-id`, Pro entitlement, and fail-closed `30/60s` per-endpoint rate limits (`ENDPOINT_RATE_POLICIES` + `FAIL_CLOSED_ENDPOINT_RATE_POLICY_REQUIRED` in `server/_shared/rate-limit.ts`).
  - Convex storage ceilings: `convex/investigations.ts` enforces `INVESTIGATION_SUBSCRIPTION_CAP = 25` active tripwire subscriptions per user (`409 SUBSCRIPTION_LIMIT_REACHED`), single mutable vote per `(investigationId, principalKey)` (where `principalKey = ${voterKind}:${userId}`), and `assertAccountWritable` (`403 ACCOUNT_DELETION_IN_PROGRESS`). `convex/userPreferences.ts` caps `pinnedInvestigationIds` at `INVESTIGATION_PINNED_MAX = 20` per variant.
- **Global anonymous bucket:** Not applicable because anonymous and free-account callers cannot invoke any of these tools.

## 2. Idempotency

- **Retry key:** Optional `client_request_id` (`SAFE_CLIENT_REQUEST_ID_RE = /^[A-Za-z0-9:._-]{1,128}$/`).
- **Behavior on retry:**
  - `pin_investigation`: Setting `pinned: true/false` on an `investigation_id` is naturally idempotent on the `pinnedInvestigationIds` set; matching `client_request_id` returns `{ idempotent: true }` without unnecessary writes.
  - `subscribe_investigation_tripwire` / `unsubscribe_investigation_tripwire`: Duplicate subscribe/unsubscribe calls for the same `(userId, investigationId)` or matching `client_request_id` return `{ idempotent: true }` with the current `activeSubscriptionCount` without creating duplicate rows.
  - `vote_investigation`: Keyed by `(investigationId, principalKey)` where `principalKey = agent:${userId}` for Hosted MCP (isolated from `human:${userId}`). Re-sending the same `client_request_id` returns `{ idempotent: true }` without mutating tallies; changing `verdict` (`signal <-> slop`) updates the single vote row atomically.
- **Annotations:** `idempotentHint: true` on each write tool because repeated identical requests converge to the same account state without duplicating records.

## 3. Injection

- **Stored values:** Only strict closed-format identifiers and enums are accepted (`investigation_id` matching `^[a-z0-9][a-z0-9_-]{2,127}$`, `variant` from the 6-value `PREFERENCE_VARIANTS` allowlist, `verdict` in `'signal' | 'slop'`, optional `reason_code` matching `^[a-z0-9_-]{1,64}$/i`, optional `client_request_id` matching `^[A-Za-z0-9:._-]{1,128}$`). Freeform prose is **not** accepted on any write tool.
- **Consumers & escaping:** Aggregate numeric vote tallies (`humanSignal`, `humanSlop`, `agentSignal`, `agentSlop`) are rendered as integers in the War Room panel and JSON responses. `reason_code` is restricted to slug tokens (`[a-z0-9_-]`) and is never interpolated into HTML, email templates, shell commands, or LLM prompts without `sanitizeForPromptLine`. No pipeline automation promotes sensors, overrides gauntlet verdicts, or triggers broadcasts from these writes (`voterKind: 'agent'` tallies are kept separate from human curation signals).

## 4. Privacy

- **Identity stored:** Verified Clerk `userId` derived strictly from authenticated session / OAuth token / `wm_*` key validation (`server/gateway.ts` strips caller-supplied `x-user-id` and stamps the verified identity; Convex derives `principalKey` from that trusted `userId`). Client request bodies cannot specify or override `userId` or `voterKind` (Hosted MCP always forces `voterKind: 'agent'` via HMAC-verified internal MCP headers).
- **Credential redaction:** No freeform text is stored, so credential tokens cannot be submitted into persisted fields; `client_request_id` is bounded to URL-safe slug tokens and never logged alongside bearer headers.
- **Retention & erasure:** User-owned `investigationVotes` and `investigationSubscriptions` rows are registered in `convex/accountDeletion/registry.ts` and deleted on account erasure; `pinnedInvestigationIds` lives in `userPreferences` and is erased with user preferences.

## 5. Cost

- **Daily ceiling per user:** Bounded by the user's paid MCP daily tool quota (`api/mcp/quota.ts`).
- **Storage ceiling per user:** At most 20 pinned IDs per variant in `userPreferences`, at most 25 active `investigationSubscriptions` rows, and at most 1 `investigationVotes` row per `(investigationId, voterKind)`.
- **Email / LLM / upstream spend:** Zero LLM calls, zero third-party upstream fetches, and zero direct email sends are triggered by any of the four write tools.

## 6. Tool Contract

| Tool | Access Class | `readOnlyHint` | `destructiveHint` | `idempotentHint` | `openWorldHint` | Downstream Path |
|---|---|---|---|---|---|---|
| `pin_investigation` | `subscription` (`_requiresWriteScope: true`) | `false` | `false` | `true` | `false` | `POST /api/investigations/v1/pin-investigation` |
| `subscribe_investigation_tripwire` | `subscription` (`_requiresWriteScope: true`) | `false` | `false` | `true` | `false` | `POST /api/investigations/v1/subscribe-investigation-tripwire` |
| `unsubscribe_investigation_tripwire` | `subscription` (`_requiresWriteScope: true`) | `false` | `false` | `true` | `false` | `POST /api/investigations/v1/subscribe-investigation-tripwire` |
| `vote_investigation` | `subscription` (`_requiresWriteScope: true`) | `false` | `false` | `true` | `false` | `POST /api/investigations/v1/vote-investigation` |

- **Free-tier isolation:** None of these tools are accessible to free or anonymous callers; every call requires a paid user-bound credential with `mcp:write` (or direct `wm_*` user key) and traverses the internal HMAC-signed MCP-to-gateway header path (`buildAuthHeaders`), which stamps `x-user-id` and `x-wm-internal-mcp` after verifying the credential.
- **Request context:** `_execute` receives `(params, apiBase, context, execution)`; client IP, user-agent, and request ID telemetry stay in `api/mcp/dispatch.ts` and `execution` without being forwarded from untrusted tool arguments.

## 7. Re-open Conditions

This decision record must be revisited before shipping any of the following changes:

1. Opening any investigation write tool to anonymous or free-tier accounts.
2. Adding freeform text fields (e.g., vote rationale prose or custom sensor URLs) to any MCP write tool.
3. Allowing external MCP or WebMCP tools to trigger on-demand investigation synthesis, promote `shadow_running` sensors, mutate Brier resolutions, or initiate Discovery Drop email broadcasts.
4. Raising `INVESTIGATION_SUBSCRIPTION_CAP` above 25 or allowing `agent` votes to directly trigger automated investigation retraction or sensor quarantine without human curation signals.
