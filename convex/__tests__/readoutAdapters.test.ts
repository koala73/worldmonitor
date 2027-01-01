import { describe, expect, test } from "vitest";
import { fetchClerkDailySignups } from "../readouts/adapters/clerk";
import { fetchSeoSnapshots, snapshotTuesdayFor } from "../readouts/adapters/gscSnapshot";
import { normalizeFeedText, sliceUtcDays } from "../readouts/adapters/index";
import {
  PRECLASSIFIER_STATUS_PREFIX,
  PRECLASSIFIER_SUMMARY_PREFIX,
  fetchPreclassifierWindow,
  fetchScoreLogWindow,
} from "../readouts/adapters/redisShadow";
import {
  UMAMI_SHARED_MAX_CONCURRENCY,
  createUmamiCoordinator,
  fetchUmamiDailyEvents,
} from "../readouts/adapters/umami";

const DAY_MS = 24 * 60 * 60 * 1000;

describe("metric adapters", () => {
  test("sliceUtcDays produces exact 15 non-overlapping slices for partial-start 14d window", () => {
    const start = Date.parse("2026-11-30T04:21:00Z");
    const end = start + 14 * DAY_MS;
    const slices = sliceUtcDays(start, end);
    expect(slices.length).toBe(15);
    expect(slices[0]).toEqual({
      day: "2026-11-30",
      startMs: start,
      endMs: Date.parse("2026-12-01T00:00:00Z"),
      isFullDay: false,
    });
    expect(slices[1]?.isFullDay).toBe(true);
    expect(slices[14]).toEqual({
      day: "2026-12-14",
      startMs: Date.parse("2026-12-14T00:00:00Z"),
      endMs: end,
      isFullDay: false,
    });
    for (let i = 1; i < slices.length; i++) {
      expect(slices[i]!.startMs).toBe(slices[i - 1]!.endMs);
    }
  });

  test("umami adapter retries HTTP 524 once, fails all-or-nothing with zero token/partial leak, never retries 4xx, and retries mid-body stream errors", async () => {
    const start = Date.parse("2026-12-01T00:00:00Z");
    const end = Date.parse("2026-12-03T00:00:00Z");

    // 1. HTTP 524 on day 2 retries once then fails all-or-nothing
    const calls524: string[] = [];
    const res524 = await fetchUmamiDailyEvents({
      windowStartMs: start,
      windowEndMs: end,
      eventNames: ["sign-up-escape-shown"],
      username: "viewer",
      password: "secret-password-xyz",
      fetchImpl: async (url) => {
        calls524.push(url);
        if (url.endsWith("/api/auth/login")) {
          return new Response(JSON.stringify({ token: "umami-secret-jwt-token" }), { status: 200 });
        }
        if (url.includes(`startAt=${start}`)) {
          return new Response(JSON.stringify([{ x: "sign-up-escape-shown", y: 12 }]), { status: 200 });
        }
        return new Response("Cloudflare 524 origin timeout Bearer umami-secret-jwt-token", { status: 524 });
      },
    });
    expect(res524.value).toBeNull();
    expect(res524.error).toMatchObject({ code: "http_524", status: 524, retryable: true });
    expect(res524.error?.message).not.toContain("umami-secret-jwt-token");
    expect(res524.error?.message).not.toContain("secret-password-xyz");
    // 1 login + 1 day1 + 2 attempts on day2
    expect(calls524.length).toBe(4);

    // 2. HTTP 401 fails on attempt 1 with zero retries and omits body
    let calls401 = 0;
    const res401 = await fetchUmamiDailyEvents({
      windowStartMs: start,
      windowEndMs: start + DAY_MS,
      eventNames: ["sign-up-escape-shown"],
      username: "viewer",
      password: "bad",
      fetchImpl: async () => {
        calls401++;
        return new Response("SECRET_ECHO_BODY", { status: 401 });
      },
    });
    expect(calls401).toBe(1);
    expect(res401.value).toBeNull();
    expect(res401.error).toMatchObject({ code: "http_401", status: 401, retryable: false });
    expect(res401.error?.message).not.toContain("SECRET_ECHO_BODY");

    // 3. Mid-body stream failure after HTTP 200 retries once and succeeds, using inclusive endAt - 1
    let metricsAttempts = 0;
    const seenUrls: string[] = [];
    const resMidBody = await fetchUmamiDailyEvents({
      windowStartMs: start,
      windowEndMs: start + DAY_MS,
      eventNames: ["sign-up-escape-shown"],
      includeSurfaceSplit: true,
      username: "viewer",
      password: "ok",
      fetchImpl: async (url) => {
        seenUrls.push(url);
        if (url.endsWith("/api/auth/login")) {
          return new Response(JSON.stringify({ token: "tok" }), { status: 200 });
        }
        if (url.includes("/metrics")) {
          metricsAttempts++;
          if (metricsAttempts === 1) {
            return {
              ok: true,
              status: 200,
              text: async () => {
                throw new Error("premature close");
              },
            } as unknown as Response;
          }
          return new Response(JSON.stringify([{ x: "sign-up-escape-shown", y: 5 }]), { status: 200 });
        }
        return new Response(JSON.stringify([{ value: "dashboard", total: 3 }, { value: "pro-page", total: 2 }]), {
          status: 200,
        });
      },
    });
    expect(resMidBody.error).toBeNull();
    expect(metricsAttempts).toBe(2);
    expect(resMidBody.value?.totals["sign-up-escape-shown"]).toBe(5);
    expect(resMidBody.value?.totalsBySurface["sign-up-escape-shown"]).toEqual({ dashboard: 3, proPage: 2 });
    const metricsUrl = seenUrls.find((u) => u.includes("/metrics"))!;
    expect(metricsUrl).toContain(`startAt=${start}&endAt=${start + DAY_MS - 1}`);
  });

  test("clerk adapter uses exclusive created_at_after = start - 1 and separates full UTC days", async () => {
    const start = Date.parse("2026-11-30T04:21:00Z");
    const end = Date.parse("2026-12-02T00:00:00Z");
    const seenUrls: string[] = [];

    const res = await fetchClerkDailySignups({
      windowStartMs: start,
      windowEndMs: end,
      secretKey: "sk_test_123",
      fetchImpl: async (url) => {
        seenUrls.push(url);
        const count = url.includes(`created_at_after=${start - 1}`) ? 40 : 120;
        return new Response(JSON.stringify({ total_count: count }), { status: 200 });
      },
    });

    expect(res.error).toBeNull();
    expect(seenUrls).toEqual([
      `https://api.clerk.com/v1/users/count?created_at_after=${start - 1}&created_at_before=${Date.parse("2026-12-01T00:00:00Z")}`,
      `https://api.clerk.com/v1/users/count?created_at_after=${Date.parse("2026-12-01T00:00:00Z") - 1}&created_at_before=${end}`,
    ]);
    expect(res.value?.totalAccounts).toBe(160);
    expect(res.value?.fullDaysCount).toBe(1);
    expect(res.value?.fullDaysAccounts).toBe(120);
  });

  test("redisShadow reads exclusive upper bounds, detects truncation, counts malformed rows, strips bidi/control chars, and reads failure sentinels", async () => {
    const winStart = Date.parse("2026-12-01T00:00:00Z");
    const winEnd = winStart + 2 * DAY_MS;
    const pipelineBodies: string[][][] = [];

    const scoreRes = await fetchScoreLogWindow({
      windowStartMs: winStart,
      windowEndMs: winEnd,
      maxRowsPerDay: 2,
      redisUrl: "https://redis.test",
      redisToken: "tok",
      fetchImpl: async (_url, init) => {
        const cmds = JSON.parse(String(init?.body)) as string[][];
        pipelineBodies.push(cmds);
        if (pipelineBodies.length === 1) {
          // 3 rows > maxRowsPerDay(2) -> triggers truncation
          return new Response(
            JSON.stringify([
              {
                result: [
                  JSON.stringify({
                    ts: winStart + 1000,
                    publishedAt: winStart,
                    title: "Breaking\u202E\u0007 alert\nline",
                    source: "Reuters\u200B",
                    importanceScore: 85,
                    severity: "critical",
                    outcome: { sent: 10 },
                  }),
                  "{not-json",
                  JSON.stringify({ ts: winStart + 2000, title: "overflow", outcome: { sent: 1 } }),
                ],
              },
            ]),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify([{ result: [] }]), { status: 200 });
      },
    });

    expect(scoreRes.error).toBeNull();
    expect(pipelineBodies[0]![0]).toEqual([
      "ZRANGEBYSCORE",
      "shadow:score-log:v5",
      String(winStart),
      `(${winStart + DAY_MS}`,
      "LIMIT",
      "0",
      "3",
    ]);
    expect(scoreRes.value?.truncated).toBe(true);
    expect(scoreRes.value?.malformedRows).toBe(1);
    expect(scoreRes.value?.rows.length).toBe(1);
    expect(scoreRes.value?.rows[0]?.title).toBe("Breaking alert line");
    expect(scoreRes.value?.rows[0]?.source).toBe("Reuters");
    expect(normalizeFeedText("a\u202Eb\u2028c")).toBe("a b c");

    // Preclassifier window reads summaries + failure sentinels in one pipeline call
    const preRes = await fetchPreclassifierWindow({
      days: ["2026-11-30", "2026-12-01"],
      redisUrl: "https://redis.test",
      redisToken: "tok",
      fetchImpl: async (_url, init) => {
        const cmds = JSON.parse(String(init?.body)) as string[][];
        expect(cmds[0]).toEqual([
          "MGET",
          `${PRECLASSIFIER_SUMMARY_PREFIX}2026-11-30`,
          `${PRECLASSIFIER_SUMMARY_PREFIX}2026-12-01`,
        ]);
        expect(cmds[1]).toEqual([
          "MGET",
          `${PRECLASSIFIER_STATUS_PREFIX}2026-11-30`,
          `${PRECLASSIFIER_STATUS_PREFIX}2026-12-01`,
        ]);
        expect(cmds[2]).toEqual(["MGET", "shadow:alert-preclassifier-audit:v1:2026-11-30", "shadow:alert-preclassifier-audit:v1:2026-12-01"]);
        return new Response(
          JSON.stringify([
            { result: [null, null] },
            {
              result: [
                JSON.stringify({
                  v: 1,
                  day: "2026-11-30",
                  status: "failed",
                  reason: "audit exited 1",
                  runUrl: "https://github.com/koala73/worldmonitor/actions/runs/1",
                  failedAt: winStart,
                }),
                null,
              ],
            },
            { result: [null, null] },
          ]),
          { status: 200 },
        );
      },
    });
    expect(preRes.error).toBeNull();
    expect(preRes.value?.failureSentinelsByDay["2026-11-30"]?.status).toBe("failed");
    expect(preRes.value?.failureSentinelsByDay["2026-12-01"]).toBeNull();
  });

  test("gscSnapshot distinguishes 404 missing vs 503 unavailable vs invalid JSON and resolves Tuesday dates", async () => {
    expect(snapshotTuesdayFor(Date.parse("2026-12-08T14:35:00Z"))).toBe("2026-12-08");
    expect(snapshotTuesdayFor(Date.parse("2026-12-10T14:35:00Z"))).toBe("2026-12-08");
    expect(snapshotTuesdayFor(Date.parse("2026-12-07T14:35:00Z"))).toBe("2026-12-01");

    const res = await fetchSeoSnapshots({
      snapshotDate: "2026-12-08",
      fetchImpl: async (url) => {
        if (url.includes("/gsc/")) return new Response("not found", { status: 404 });
        if (url.includes("/answerrank/2026-12-08")) return new Response("bad", { status: 503 });
        if (url.includes("/umami/")) return new Response("{bad-json", { status: 200 });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    expect(res.error).toBeNull();
    expect(res.value?.gsc).toEqual({ state: "missing", reason: "not on main" });
    expect(res.value?.answerrank).toEqual({ state: "unavailable", reason: "HTTP 503" });
    expect(res.value?.umami).toEqual({ state: "unavailable", reason: "invalid JSON" });
    expect(res.value?.freeze).toEqual({ state: "ok", data: { ok: true } });
  });

  test("tight budgetMs returns structured deadline_exceeded before overrunning", async () => {
    const res = await fetchClerkDailySignups({
      windowStartMs: Date.parse("2026-12-01T00:00:00Z"),
      windowEndMs: Date.parse("2026-12-02T00:00:00Z"),
      secretKey: "sk_test",
      budgetMs: -10,
      now: Date.now(),
      fetchImpl: async () => new Response(JSON.stringify({ total_count: 1 }), { status: 200 }),
    });
    expect(res.value).toBeNull();
    expect(res.error?.code).toBe("deadline_exceeded");
  });

  test("umami rejects malformed non-numeric event counts instead of coercing to zero (#4)", async () => {
    const res = await fetchUmamiDailyEvents({
      windowStartMs: Date.parse("2026-12-05T00:00:00Z"),
      windowEndMs: Date.parse("2026-12-06T00:00:00Z"),
      eventNames: ["sign-up-escape-shown", "sign-up-escape-clicked"],
      username: "viewer",
      password: "secret-password",
      fetchImpl: async (url) => {
        if (url.endsWith("/api/auth/login")) {
          return new Response(JSON.stringify({ token: "jwt" }), { status: 200 });
        }
        return new Response(JSON.stringify([{ x: "sign-up-escape-shown", y: null }]), { status: 200 });
      },
    });
    expect(res.value).toBeNull();
    expect(res.error?.code).toBe("unexpected_shape");
    expect(res.error?.message).toContain("sign-up-escape-shown");
  });

  test("all HTTP adapters anchor execution deadlines to wall clock, not logical params.now", async () => {
    const pastNow = Date.parse("2025-01-01T14:35:00Z");

    const umami = await fetchUmamiDailyEvents({
      windowStartMs: Date.parse("2025-01-01T00:00:00Z"),
      windowEndMs: Date.parse("2025-01-02T00:00:00Z"),
      eventNames: ["sign-up-escape-shown"],
      username: "viewer",
      password: "secret",
      now: pastNow,
      fetchImpl: async (url) =>
        url.endsWith("/api/auth/login")
          ? new Response(JSON.stringify({ token: "jwt" }), { status: 200 })
          : new Response(JSON.stringify([]), { status: 200 }),
    });
    expect(umami.error).toBeNull();

    const clerk = await fetchClerkDailySignups({
      windowStartMs: Date.parse("2025-01-01T00:00:00Z"),
      windowEndMs: Date.parse("2025-01-02T00:00:00Z"),
      secretKey: "sk_test",
      now: pastNow,
      fetchImpl: async () => new Response(JSON.stringify({ total_count: 3 }), { status: 200 }),
    });
    expect(clerk.error).toBeNull();

    const seo = await fetchSeoSnapshots({
      snapshotDate: "2024-12-31",
      now: pastNow,
      fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    });
    expect(seo.error).toBeNull();

    const scoreLog = await fetchScoreLogWindow({
      windowStartMs: Date.parse("2025-01-01T00:00:00Z"),
      windowEndMs: Date.parse("2025-01-02T00:00:00Z"),
      redisUrl: "https://redis.test",
      redisToken: "rtok",
      now: pastNow,
      fetchImpl: async () => new Response(JSON.stringify([{ result: [] }]), { status: 200 }),
    });
    expect(scoreLog.error).toBeNull();

    const preclassifier = await fetchPreclassifierWindow({
      days: ["2025-01-01"],
      redisUrl: "https://redis.test",
      redisToken: "rtok",
      now: pastNow,
      fetchImpl: async () => new Response(JSON.stringify(Array(3).fill({ result: [null] })), { status: 200 }),
    });
    expect(preclassifier.error).toBeNull();
  });

  test("umami coordinator bounds concurrency across parallel callers, shares login, deduplicates overlapping GETs, and keeps /event-data uncached", async () => {
    const start = Date.parse("2026-12-10T00:00:00Z");
    const end = Date.parse("2026-12-13T00:00:00Z");
    const coordinator = createUmamiCoordinator({ maxConcurrency: 2, deadlineMs: Date.now() + 60_000 });

    let active = 0;
    let peakActive = 0;
    let loginCalls = 0;
    let metricsCalls = 0;
    let valuesCalls = 0;
    let pathCalls = 0;
    let eventDataCalls = 0;

    const fetchImpl = async (url: string) => {
      active++;
      if (active > peakActive) peakActive = active;
      try {
        await new Promise((r) => setTimeout(r, 8));
        if (url.endsWith("/api/auth/login")) {
          loginCalls++;
          return new Response(JSON.stringify({ token: "shared-jwt" }), { status: 200 });
        }
        if (url.includes("/metrics/expanded")) {
          pathCalls++;
          return new Response(
            JSON.stringify([{ name: "/dashboard", visits: 100, visitors: 80, pageviews: "150" }]),
            { status: 200 },
          );
        }
        if (url.includes("/metrics?")) {
          metricsCalls++;
          return new Response(
            JSON.stringify([
              { x: "ev-a", y: 5 },
              { x: "ev-b", y: 2 },
            ]),
            { status: 200 },
          );
        }
        if (url.includes("/event-data/values")) {
          valuesCalls++;
          return new Response(JSON.stringify([{ value: "dashboard", total: 5 }]), { status: 200 });
        }
        if (url.includes("/event-data?")) {
          eventDataCalls++;
          return new Response(
            JSON.stringify({
              count: 1,
              page: 1,
              pageSize: 2000,
              data: [
                {
                  eventId: "e1",
                  eventName: "ev-b",
                  eventProperties: [{ dataKey: "slot", stringValue: "bloomberg", dataType: 1 }],
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify([]), { status: 200 });
      } finally {
        active--;
      }
    };

    const [a, b, c] = await Promise.all([
      fetchUmamiDailyEvents({
        windowStartMs: start,
        windowEndMs: end,
        eventNames: ["ev-a"],
        includeSurfaceSplit: true,
        exactPaths: ["/dashboard"],
        username: "viewer",
        password: "pw",
        fetchImpl,
        coordinator,
      }),
      fetchUmamiDailyEvents({
        windowStartMs: start,
        windowEndMs: end,
        eventNames: ["ev-a", "ev-b"],
        propertySplits: [{ event: "ev-a", propertyName: "surface" }],
        exactPaths: ["/dashboard"],
        jointPropertyFilters: [{ id: "j1", event: "ev-b", match: { slot: "bloomberg" } }],
        username: "viewer",
        password: "pw",
        fetchImpl,
        coordinator,
      }),
      fetchUmamiDailyEvents({
        windowStartMs: start,
        windowEndMs: end,
        eventNames: ["ev-b"],
        jointPropertyFilters: [{ id: "j1", event: "ev-b", match: { slot: "bloomberg" } }],
        username: "viewer",
        password: "pw",
        fetchImpl,
        coordinator,
      }),
    ]);

    expect(a.error).toBeNull();
    expect(b.error).toBeNull();
    expect(c.error).toBeNull();
    expect(a.value?.totals["ev-a"]).toBe(15);
    expect(b.value?.totalsByPath?.["/dashboard"]?.visits).toBe(300);
    expect(b.value?.totalsByJointFilter?.j1).toBe(3);
    expect(c.value?.totalsByJointFilter?.j1).toBe(3);
    expect(peakActive).toBeLessThanOrEqual(2);
    expect(loginCalls).toBe(1);
    // 3 UTC days deduplicated across all 3 callers (instead of 9 metrics, 6 values, 6 path calls)
    expect(metricsCalls).toBe(3);
    expect(valuesCalls).toBe(3);
    expect(pathCalls).toBe(3);
    expect(b.value?.totalsByProperty?.["ev-a"]?.surface?.dashboard).toBe(15);
    // Raw /event-data pages are NOT cached across specs (3 days x 2 callers = 6)
    expect(eventDataCalls).toBe(6);
    expect(UMAMI_SHARED_MAX_CONCURRENCY).toBeGreaterThanOrEqual(1);
  });

  test("umami coordinator isolates single-waiter aborts, aborts shared fetch when all waiters detach, and never caches failures", async () => {
    const coordinator = createUmamiCoordinator({ maxConcurrency: 2, deadlineMs: Date.now() + 60_000 });
    let releaseFirst!: () => void;
    let sharedAborted = false;
    let attempts = 0;

    const fetchImpl = async (_url: string, init?: RequestInit) => {
      attempts++;
      if (attempts === 1) {
        return await new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            sharedAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
          releaseFirst = () => resolve(new Response(JSON.stringify([{ x: "a", y: 7 }]), { status: 200 }));
        });
      }
      return new Response(JSON.stringify([{ x: "a", y: 9 }]), { status: 200 });
    };

    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const deadlineMs = Date.now() + 30_000;
    const pA = coordinator.fetchCachedJson<unknown>({
      url: "https://example.test/metrics?1",
      headers: { Authorization: "Bearer tok" },
      label: "umami metrics (2026-12-12)",
      fetchImpl,
      deadlineMs,
      perRequestTimeoutMs: 10_000,
      signal: ctrlA.signal,
    });
    const pB = coordinator.fetchCachedJson<unknown>({
      url: "https://example.test/metrics?1",
      headers: { Authorization: "Bearer tok" },
      label: "umami metrics (2026-12-12)",
      fetchImpl,
      deadlineMs,
      perRequestTimeoutMs: 10_000,
      signal: ctrlB.signal,
    });

    await new Promise((r) => setTimeout(r, 10));
    // Aborting caller A must NOT abort the shared fetch while caller B is still waiting
    ctrlA.abort();
    await expect(pA).rejects.toMatchObject({ code: "aborted" });
    expect(sharedAborted).toBe(false);

    releaseFirst();
    await expect(pB).resolves.toEqual([{ x: "a", y: 7 }]);
    expect(attempts).toBe(1);

    // When ALL waiters abort, the underlying shared fetch IS aborted and NOT cached
    let abortableSawAbort = false;
    let abortableCalls = 0;
    const abortableFetch = async (_url: string, init?: RequestInit) => {
      abortableCalls++;
      if (abortableCalls === 1) {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            abortableSawAbort = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      return new Response(JSON.stringify([{ x: "recovered", y: 1 }]), { status: 200 });
    };

    const ctrlC = new AbortController();
    const pC = coordinator.fetchCachedJson<unknown>({
      url: "https://example.test/metrics?2",
      headers: { Authorization: "Bearer tok" },
      label: "umami metrics (2026-12-11)",
      fetchImpl: abortableFetch,
      deadlineMs,
      perRequestTimeoutMs: 10_000,
      signal: ctrlC.signal,
    });
    await new Promise((r) => setTimeout(r, 10));
    ctrlC.abort();
    await expect(pC).rejects.toMatchObject({ code: "aborted" });
    expect(abortableSawAbort).toBe(true);

    // Subsequent caller retries cleanly because aborted/failed calls are never cached
    const pD = coordinator.fetchCachedJson<unknown>({
      url: "https://example.test/metrics?2",
      headers: { Authorization: "Bearer tok" },
      label: "umami metrics (2026-12-11)",
      fetchImpl: abortableFetch,
      deadlineMs,
      perRequestTimeoutMs: 10_000,
    });
    await expect(pD).resolves.toEqual([{ x: "recovered", y: 1 }]);
    expect(abortableCalls).toBe(2);
  });

  test("umami coordinator separates GET cache entries across distinct login credentials and Authorization headers", async () => {
    const start = Date.parse("2026-12-12T00:00:00Z");
    const end = Date.parse("2026-12-13T00:00:00Z");
    const coordinator = createUmamiCoordinator({ maxConcurrency: 2, deadlineMs: Date.now() + 60_000 });
    let metricsCalls = 0;

    const fetchImpl = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/auth/login")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { password?: string };
        return new Response(
          JSON.stringify({ token: body.password === "pw-a" ? "tok-a" : "tok-b" }),
          { status: 200 },
        );
      }
      metricsCalls++;
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      const count = auth === "Bearer tok-a" ? 11 : 29;
      return new Response(JSON.stringify([{ x: "ev-a", y: count }]), { status: 200 });
    };

    const [resA, resB] = await Promise.all([
      fetchUmamiDailyEvents({
        windowStartMs: start,
        windowEndMs: end,
        eventNames: ["ev-a"],
        username: "viewer",
        password: "pw-a",
        fetchImpl,
        coordinator,
      }),
      fetchUmamiDailyEvents({
        windowStartMs: start,
        windowEndMs: end,
        eventNames: ["ev-a"],
        username: "viewer",
        password: "pw-b",
        fetchImpl,
        coordinator,
      }),
    ]);

    expect(resA.error).toBeNull();
    expect(resB.error).toBeNull();
    expect(resA.value?.totals["ev-a"]).toBe(11);
    expect(resB.value?.totals["ev-a"]).toBe(29);
    expect(metricsCalls).toBe(2);
  });

  test("umami coordinator isolates distinct fetchImpls, prevents cancelled completions from overwriting cache, enforces deadlines on cache hits, and skips caching unexpected_shape responses", async () => {
    const start = Date.parse("2026-12-12T00:00:00Z");
    const end = Date.parse("2026-12-13T00:00:00Z");
    const coordinator = createUmamiCoordinator({ maxConcurrency: 2, deadlineMs: Date.now() + 60_000 });

    // 1. Distinct fetchImpl transports never share login tokens or GET cache entries
    const makeTransport = (val: number) => async (url: string) =>
      url.endsWith("/api/auth/login")
        ? new Response(JSON.stringify({ token: "same-tok" }), { status: 200 })
        : new Response(JSON.stringify([{ x: "ev-a", y: val }]), { status: 200 });
    const [t1, t2] = await Promise.all([
      fetchUmamiDailyEvents({
        windowStartMs: start,
        windowEndMs: end,
        eventNames: ["ev-a"],
        username: "viewer",
        password: "pw",
        fetchImpl: makeTransport(10),
        coordinator,
      }),
      fetchUmamiDailyEvents({
        windowStartMs: start,
        windowEndMs: end,
        eventNames: ["ev-a"],
        username: "viewer",
        password: "pw",
        fetchImpl: makeTransport(42),
        coordinator,
      }),
    ]);
    expect(t1.value?.totals["ev-a"]).toBe(10);
    expect(t2.value?.totals["ev-a"]).toBe(42);

    // 2. Expired budget rejects with deadline_exceeded even when token + metrics are cached
    const warmTransport = makeTransport(77);
    const warm1 = await fetchUmamiDailyEvents({
      windowStartMs: start,
      windowEndMs: end,
      eventNames: ["ev-a"],
      username: "viewer",
      password: "pw",
      fetchImpl: warmTransport,
      coordinator,
    });
    expect(warm1.error).toBeNull();
    const expired = await fetchUmamiDailyEvents({
      windowStartMs: start,
      windowEndMs: end,
      eventNames: ["ev-a"],
      username: "viewer",
      password: "pw",
      fetchImpl: warmTransport,
      coordinator,
      budgetMs: 0,
    });
    expect(expired.value).toBeNull();
    expect(expired.error?.code).toBe("deadline_exceeded");

    // 3. Cancelled request resolving late must not overwrite a newer replacement's cached value
    let resolveLate!: (res: Response) => void;
    let lateCalls = 0;
    const lateFetch = async () => {
      lateCalls++;
      if (lateCalls === 1) {
        return await new Promise<Response>((resolve) => {
          resolveLate = resolve;
        });
      }
      return new Response(JSON.stringify([{ x: "fresh", y: 2 }]), { status: 200 });
    };
    const ctrl = new AbortController();
    const first = coordinator.fetchCachedJson<unknown>({
      url: "https://example.test/late-overwrite",
      headers: { Authorization: "Bearer tok" },
      label: "umami metrics (2026-12-12)",
      fetchImpl: lateFetch,
      deadlineMs: Date.now() + 30_000,
      perRequestTimeoutMs: 10_000,
      signal: ctrl.signal,
    });
    await new Promise((r) => setTimeout(r, 10));
    ctrl.abort();
    await expect(first).rejects.toMatchObject({ code: "aborted" });

    const replacement = await coordinator.fetchCachedJson<unknown>({
      url: "https://example.test/late-overwrite",
      headers: { Authorization: "Bearer tok" },
      label: "umami metrics (2026-12-12)",
      fetchImpl: lateFetch,
      deadlineMs: Date.now() + 30_000,
      perRequestTimeoutMs: 10_000,
    });
    expect(replacement).toEqual([{ x: "fresh", y: 2 }]);

    // Now the cancelled first fetch resolves late with stale data
    resolveLate(new Response(JSON.stringify([{ x: "stale", y: 999 }]), { status: 200 }));
    await new Promise((r) => setTimeout(r, 10));

    const afterLate = await coordinator.fetchCachedJson<unknown>({
      url: "https://example.test/late-overwrite",
      headers: { Authorization: "Bearer tok" },
      label: "umami metrics (2026-12-12)",
      fetchImpl: lateFetch,
      deadlineMs: Date.now() + 30_000,
      perRequestTimeoutMs: 10_000,
    });
    expect(afterLate).toEqual([{ x: "fresh", y: 2 }]);
    expect(lateCalls).toBe(2);

    // 4. Invalid HTTP 200 response rejected as unexpected_shape is NOT cached
    let splitAttempts = 0;
    const flakySplitFetch = async (url: string) => {
      if (url.endsWith("/api/auth/login")) {
        return new Response(JSON.stringify({ token: "flaky-tok" }), { status: 200 });
      }
      if (url.includes("/metrics?")) {
        return new Response(JSON.stringify([{ x: "checkout-start", y: 5 }]), { status: 200 });
      }
      if (url.includes("/event-data/values")) {
        splitAttempts++;
        if (splitAttempts === 1) {
          return new Response(JSON.stringify({ error: "transient_object" }), { status: 200 });
        }
        return new Response(JSON.stringify([{ value: "dashboard", total: 5 }]), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    };

    const bad = await fetchUmamiDailyEvents({
      windowStartMs: start,
      windowEndMs: end,
      eventNames: ["checkout-start"],
      propertySplits: [{ event: "checkout-start", propertyName: "surface" }],
      username: "viewer",
      password: "pw",
      fetchImpl: flakySplitFetch,
      coordinator,
    });
    expect(bad.value).toBeNull();
    expect(bad.error?.code).toBe("unexpected_shape");

    const recovered = await fetchUmamiDailyEvents({
      windowStartMs: start,
      windowEndMs: end,
      eventNames: ["checkout-start"],
      propertySplits: [{ event: "checkout-start", propertyName: "surface" }],
      username: "viewer",
      password: "pw",
      fetchImpl: flakySplitFetch,
      coordinator,
    });
    expect(recovered.error).toBeNull();
    expect(recovered.value?.totalsByProperty?.["checkout-start"]?.surface?.dashboard).toBe(5);
    expect(splitAttempts).toBe(2);

    // 5. Direct fetchCachedJson enforces deadline independently of login
    await expect(
      coordinator.fetchCachedJson({
        url: "https://example.test/late-overwrite",
        headers: { Authorization: "Bearer tok" },
        label: "umami metrics (2026-12-12)",
        fetchImpl: lateFetch,
        deadlineMs: Date.now() - 1,
        perRequestTimeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "deadline_exceeded" });

    // 6. Malformed metrics row, non-scalar property value, and malformed expanded-path row are not cached
    let metricsTries = 0;
    let propTries = 0;
    let pathTries = 0;
    const flakyRowsFetch = async (url: string) => {
      if (url.endsWith("/api/auth/login")) {
        return new Response(JSON.stringify({ token: "rows-tok" }), { status: 200 });
      }
      if (url.includes("/metrics?")) {
        metricsTries++;
        const y = metricsTries === 1 ? null : 4;
        return new Response(JSON.stringify([{ x: "ev-z", y }]), { status: 200 });
      }
      if (url.includes("/event-data/values")) {
        propTries++;
        const value = propTries === 1 ? { toString: null } : "ok-val";
        return new Response(JSON.stringify([{ value, total: 4 }]), { status: 200 });
      }
      if (url.includes("/metrics/expanded")) {
        pathTries++;
        const visits = pathTries === 1 ? null : 100;
        return new Response(
          JSON.stringify([{ name: "/dashboard", visits, visitors: 90, pageviews: "120" }]),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify([]), { status: 200 });
    };

    // Attempt 1 fails on metrics row y: null -> not cached
    const mBad = await fetchUmamiDailyEvents({
      windowStartMs: start,
      windowEndMs: end,
      eventNames: ["ev-z"],
      username: "viewer",
      password: "pw",
      fetchImpl: flakyRowsFetch,
      coordinator,
    });
    expect(mBad.error?.code).toBe("unexpected_shape");

    // Attempt 2 passes metrics, fails on non-scalar property value -> not cached
    const pBad = await fetchUmamiDailyEvents({
      windowStartMs: start,
      windowEndMs: end,
      eventNames: ["ev-z"],
      propertySplits: [{ event: "ev-z", propertyName: "slot" }],
      username: "viewer",
      password: "pw",
      fetchImpl: flakyRowsFetch,
      coordinator,
    });
    expect(pBad.error?.code).toBe("unexpected_shape");

    // Attempt 3 passes metrics (cached) + prop (recovered), fails on path visits: null -> not cached
    const pathBad = await fetchUmamiDailyEvents({
      windowStartMs: start,
      windowEndMs: end,
      eventNames: ["ev-z"],
      propertySplits: [{ event: "ev-z", propertyName: "slot" }],
      exactPaths: ["/dashboard"],
      username: "viewer",
      password: "pw",
      fetchImpl: flakyRowsFetch,
      coordinator,
    });
    expect(pathBad.error?.code).toBe("unexpected_shape");

    // Attempt 4 recovers completely
    const allOk = await fetchUmamiDailyEvents({
      windowStartMs: start,
      windowEndMs: end,
      eventNames: ["ev-z"],
      propertySplits: [{ event: "ev-z", propertyName: "slot" }],
      exactPaths: ["/dashboard"],
      username: "viewer",
      password: "pw",
      fetchImpl: flakyRowsFetch,
      coordinator,
    });
    expect(allOk.error).toBeNull();
    expect(allOk.value?.totals["ev-z"]).toBe(4);
    expect(allOk.value?.totalsByProperty?.["ev-z"]?.slot?.["ok-val"]).toBe(4);
    expect(allOk.value?.totalsByPath?.["/dashboard"]?.visits).toBe(100);
    expect(metricsTries).toBe(2);
    expect(propTries).toBe(2);
    expect(pathTries).toBe(2);

    // 7. A hung res.body.cancel() on a 401 does not pin a 1-slot coordinator queue slot
    const oneSlot = createUmamiCoordinator({ maxConcurrency: 1, deadlineMs: Date.now() + 10_000 });
    const hungCancelFetch = async (url: string) => {
      if (url.includes("/fail401")) {
        return {
          ok: false,
          status: 401,
          body: { cancel: () => new Promise<void>(() => {}) },
        } as unknown as Response;
      }
      return new Response(JSON.stringify([{ x: "after-401", y: 1 }]), { status: 200 });
    };
    const [err401, nextOk] = await Promise.allSettled([
      oneSlot.fetchCachedJson({
        url: "https://example.test/fail401",
        headers: { Authorization: "Bearer tok" },
        label: "umami metrics (2026-12-12)",
        fetchImpl: hungCancelFetch,
        deadlineMs: Date.now() + 50,
        perRequestTimeoutMs: 5_000,
      }),
      oneSlot.fetchCachedJson({
        url: "https://example.test/ok-after-401",
        headers: { Authorization: "Bearer tok" },
        label: "umami metrics (2026-12-12)",
        fetchImpl: hungCancelFetch,
        deadlineMs: Date.now() + 5_000,
        perRequestTimeoutMs: 5_000,
      }),
    ]);
    expect(err401.status).toBe("rejected");
    expect(nextOk).toEqual({ status: "fulfilled", value: [{ x: "after-401", y: 1 }] });

    // 8. Caller-specific validation failure on a shared in-flight /metrics read never fails a sibling caller whose wanted event is valid, and does not leave the rejected payload cached
    let sharedMixedCalls = 0;
    const mixedMetricsFetch = async (url: string) => {
      if (url.endsWith("/api/auth/login")) {
        return new Response(JSON.stringify({ token: "mixed-tok" }), { status: 200 });
      }
      sharedMixedCalls++;
      await new Promise((r) => setTimeout(r, 10));
      if (sharedMixedCalls === 1) {
        return new Response(
          JSON.stringify([
            { x: "bad", y: null },
            { x: "good", y: 4 },
          ]),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify([
          { x: "bad", y: 8 },
          { x: "good", y: 4 },
        ]),
        { status: 200 },
      );
    };
    const [badCaller, goodCaller] = await Promise.all([
      fetchUmamiDailyEvents({
        windowStartMs: start,
        windowEndMs: end,
        eventNames: ["bad"],
        username: "viewer",
        password: "pw",
        fetchImpl: mixedMetricsFetch,
        coordinator,
      }),
      fetchUmamiDailyEvents({
        windowStartMs: start,
        windowEndMs: end,
        eventNames: ["good"],
        username: "viewer",
        password: "pw",
        fetchImpl: mixedMetricsFetch,
        coordinator,
      }),
    ]);
    expect(badCaller.error?.code).toBe("unexpected_shape");
    expect(goodCaller.error).toBeNull();
    expect(goodCaller.value?.totals.good).toBe(4);
    expect(sharedMixedCalls).toBe(1);

    // Next read of `bad` fetches fresh instead of hitting a poisoned cache entry
    const badRetry = await fetchUmamiDailyEvents({
      windowStartMs: start,
      windowEndMs: end,
      eventNames: ["bad"],
      username: "viewer",
      password: "pw",
      fetchImpl: mixedMetricsFetch,
      coordinator,
    });
    expect(badRetry.error).toBeNull();
    expect(badRetry.value?.totals.bad).toBe(8);
    expect(sharedMixedCalls).toBe(2);
  });
});
