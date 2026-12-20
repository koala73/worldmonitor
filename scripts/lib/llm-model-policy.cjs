'use strict';

// The free chain is one model. Its provider name keeps the "-backup" suffix
// because telemetry, stored routing policies and env overrides use that name.
//
// The former free primary, google/gemma-4-26b-a4b-it:free ("openrouter-free"),
// was removed on 2026-12-20 (#12696): it answered 0 of 148 production calls in
// 30 days, all HTTP 429 from a quota shared by every OpenRouter free user, so
// each fallback paid a wasted round trip. No other non-NVIDIA free model worked
// with production's request shape on 2026-12-19. Before adding a second leg,
// confirm it answers real calls over days, not one probe.
//
// History of this leg:
//
// openai/gpt-oss-20b:free was delisted by OpenRouter — every call returned
// HTTP 404, so the "backup" leg of the free chain had been dead weight for an
// unknown span (observed during the 2026-08-28 newsInsights incident: the
// chain walked primary 429 -> backup 404 -> nothing). Verified against the
// live /models listing and with a real completion on 2026-08-28:
// minimax-m3:free answered 200 with clean instruction-following, and it is a
// different family from the gemma primary, so one vendor's quota exhaustion
// does not take out both free legs at once. (nemotron replied with a
// reasoning preamble — the exact shape stripReasoningPreamble exists to
// scrub — and the glm/gemma-31b candidates were themselves 429 at probe time.)
//
// minimax-m3:free went the same way on 2026-09-24 (#8570): HTTP 404 "This
// model is unavailable for free" on 8 of 8 production calls, and gone from
// /models. Probed that day with production's request shape (reasoning off,
// OPENROUTER_PROVIDER_ROUTING): nemotron-3-super answered 7 of 8 in 0.6-2.4s,
// clean prose and bare JSON, no reasoning preamble; the eighth was an upstream
// "Service temporarily overloaded". It is NVIDIA, not Google, so the family
// split holds. Rejected: qwen3.8-27b, glm-5.2 and gemma-4-31b (429 on every
// probe), inkling (403, agent harnesses only), both nex-n2.5 models (expire
// 2026-09-25), ling (served only by ignored providers).
//
// nemotron-3-super:free left /models with no endpoints around 2026-10-21
// (the daily live check went red that day). Its successor, NVIDIA's
// nemotron-3.5-super-vl (same 120B/12B-active MoE, same NVIDIA free endpoint
// and terms), answered 8 of 8 production-shape probes on 2026-11-03 in
// 0.5-0.8s, clean prose and bare JSON, zero reasoning tokens. Rejected:
// nemotron-3-ultra (8 of 8 but 0.8-3.6s), nemotron-3.5-lightning (one 45s
// empty reply), xing4.0 (429 on 6 of 8), dots-3-note-preview (expires
// 2026-12-31), inkling (expires 2026-11-04), flint (endpoint down).
//
// This overrides the 2026-08-15 research decision not to use this model in
// production (docs/research/openrouter-free-model-fallback-2026-08-15.md):
// NVIDIA logs free-endpoint prompts and its API Trial Terms cover trial and
// evaluation use. Accepted for a best-effort outage leg; the addendum in that
// doc records the decision. Text users type (chat-analyst, deduct-situation)
// skips this leg: see USER_TEXT_EXCLUDED_PROVIDERS in server/_shared/llm.ts.
// Keep any new user-text path off it the same way.
//
// tests/openrouter-free-models-live.test.mjs, run daily by
// .github/workflows/openrouter-free-models-live.yml, fails when the free
// leg leaves the listing, is 14 days from its expiration_date, loses its last
// usable endpoint, or (with a key) refuses a real completion.
const OPENROUTER_FREE_BACKUP_MODEL = 'nvidia/nemotron-3.5-super-vl:free';
const OPENROUTER_PROVIDER_ROUTING = {
  ignore: ['baidu', 'alibaba', 'deepseek', 'siliconflow', 'streamlake', 'novita'],
  sort: 'throughput',
};

module.exports = {
  OPENROUTER_FREE_BACKUP_MODEL,
  OPENROUTER_PROVIDER_ROUTING,
};
