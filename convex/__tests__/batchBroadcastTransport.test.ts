import { afterEach, describe, expect, test, vi } from "vitest";
import {
  BROADCAST_FROM_ENV,
  BatchPacer,
  BatchPartialSendError,
  DEFAULT_BATCH_PACING_MS,
  DEFAULT_BROADCAST_FROM,
  DEFAULT_BROADCAST_REPLY_TO,
  MIN_BATCH_PACING_MS,
  RESEND_BATCH_MAX_SIZE,
  RESEND_EMAILS_BATCH_URL,
  ResendBatchTransport,
  buildChunkIdempotencyKey,
  computeBatchPayloadHash,
  isRecipientValidationError,
  resolveBroadcastFrom,
  sendChunkWithBisect,
  validateBroadcastEmail,
  type BroadcastBatchMessage,
  type BroadcastBatchTransport,
} from "../broadcast/batchTransport";
import {
  ResendSendError,
  setResendRetrySleepForTests,
} from "../lib/resendEmail";

function makeMessage(to: string, overrides: Partial<BroadcastBatchMessage> = {}): BroadcastBatchMessage {
  return {
    to,
    subject: "WorldMonitor Weekly Update",
    html: "<p>Hello</p><a href=\"https://synthetic.convex.site/email/unsubscribe?t=v2.abc\">Unsubscribe</a>",
    text: "Hello\nUnsubscribe: https://synthetic.convex.site/email/unsubscribe?t=v2.abc",
    tags: [
      { name: "campaign_id", value: "post-bf-2026" },
      { name: "wave_id", value: "wave-1" },
    ],
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("resolveBroadcastFrom", () => {
  test("defaults to marketing subdomain news@mail.worldmonitor.app and honors env override", () => {
    vi.stubEnv(BROADCAST_FROM_ENV, "");
    expect(resolveBroadcastFrom()).toBe(DEFAULT_BROADCAST_FROM);
    expect(resolveBroadcastFrom()).toContain("news@mail.worldmonitor.app");

    vi.stubEnv(BROADCAST_FROM_ENV, "WorldMonitor News <updates@mail.worldmonitor.app>");
    expect(resolveBroadcastFrom()).toBe("WorldMonitor News <updates@mail.worldmonitor.app>");
    expect(resolveBroadcastFrom("Custom <custom@mail.worldmonitor.app>")).toBe(
      "Custom <custom@mail.worldmonitor.app>",
    );
    expect(resolveBroadcastFrom("updates@mail.worldmonitor.app")).toBe(
      "updates@mail.worldmonitor.app",
    );
  });

  test("rejects sender overrides or env values outside the marketing subdomain", () => {
    vi.stubEnv(BROADCAST_FROM_ENV, "");
    expect(() => resolveBroadcastFrom("WorldMonitor <noreply@worldmonitor.app>")).toThrow(
      /invalid_broadcast_from_domain/,
    );
    expect(() => resolveBroadcastFrom("WorldMonitor <news@evil-mail.worldmonitor.app>")).toThrow(
      /invalid_broadcast_from_domain/,
    );
    expect(() => resolveBroadcastFrom("Spoof <a@mail.worldmonitor.app> <b@evil.com>")).toThrow(
      /invalid_broadcast_from_domain/,
    );
    vi.stubEnv(BROADCAST_FROM_ENV, "WorldMonitor <noreply@worldmonitor.app>");
    expect(() => resolveBroadcastFrom()).toThrow(/invalid_broadcast_from_domain/);
  });
});

describe("validateBroadcastEmail", () => {
  test("accepts valid addresses and normalizes casing", () => {
    expect(validateBroadcastEmail("  Alice.Smith+wm@Company.IO  ")).toEqual({
      ok: true,
      normalizedEmail: "alice.smith+wm@company.io",
    });
  });

  test("enforces RFC 5321 254-octet bare mailbox length limit", () => {
    const local64 = "a".repeat(64);
    const label63 = "b".repeat(63);
    // 64 + 1 (@) + 63 + 1 + 63 + 1 + 63 + 1 + 2 = 259 chars -> must be rejected
    const tooLong259 = `${local64}@${label63}.${label63}.${label63}.io`;
    expect(tooLong259.length).toBe(259);
    expect(validateBroadcastEmail(tooLong259)).toEqual({ ok: false, reason: "malformed" });

    // 64 + 1 + 63 + 1 + 63 + 1 + 59 + 1 + 2 = 255 chars -> must be rejected
    const tooLong255 = `${local64}@${label63}.${label63}.${"c".repeat(59)}.io`;
    expect(tooLong255.length).toBe(255);
    expect(validateBroadcastEmail(tooLong255)).toEqual({ ok: false, reason: "malformed" });

    // 64 + 1 + 63 + 1 + 63 + 1 + 58 + 1 + 2 = 254 chars -> must be accepted
    const exact254 = `${local64}@${label63}.${label63}.${"c".repeat(58)}.io`;
    expect(exact254.length).toBe(254);
    expect(validateBroadcastEmail(exact254)).toEqual({ ok: true, normalizedEmail: exact254 });
  });

  test("rejects empty, malformed, and reserved test domains", () => {
    expect(validateBroadcastEmail("")).toEqual({ ok: false, reason: "empty" });
    expect(validateBroadcastEmail("   ")).toEqual({ ok: false, reason: "empty" });
    expect(validateBroadcastEmail("not-an-email")).toEqual({ ok: false, reason: "malformed" });
    expect(validateBroadcastEmail("a@b@c.com")).toEqual({ ok: false, reason: "malformed" });
    expect(validateBroadcastEmail(".leading@gmail.com")).toEqual({ ok: false, reason: "malformed" });
    expect(validateBroadcastEmail("two..dots@gmail.com")).toEqual({ ok: false, reason: "malformed" });
    expect(validateBroadcastEmail("user@nodot")).toEqual({ ok: false, reason: "malformed" });
    expect(validateBroadcastEmail("user@bad.t")).toEqual({ ok: false, reason: "malformed" });
    expect(validateBroadcastEmail("user with space@gmail.com")).toEqual({ ok: false, reason: "malformed" });
    expect(validateBroadcastEmail("user@example.com")).toEqual({ ok: false, reason: "reserved_domain" });
    expect(validateBroadcastEmail("user@sub.example.org")).toEqual({ ok: false, reason: "reserved_domain" });
    expect(validateBroadcastEmail("user@foo.test")).toEqual({ ok: false, reason: "reserved_domain" });
    expect(validateBroadcastEmail("user@bar.invalid")).toEqual({ ok: false, reason: "reserved_domain" });
    expect(validateBroadcastEmail("user@localhost")).toEqual({ ok: false, reason: "reserved_domain" });
  });
});

describe("BatchPacer", () => {
  test("enforces <= 3 req/s floor even if caller asks for faster pacing", async () => {
    let clock = 1_000;
    const sleeps: number[] = [];
    const pacer = new BatchPacer({
      pacingMs: 50,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    expect(pacer.intervalMs).toBe(MIN_BATCH_PACING_MS);

    await pacer.waitTurn();
    clock += 100;
    await pacer.waitTurn();
    expect(sleeps).toEqual([MIN_BATCH_PACING_MS - 100]);
  });

  test("defaults to 400ms (2.5 req/s)", () => {
    const pacer = new BatchPacer();
    expect(pacer.intervalMs).toBe(DEFAULT_BATCH_PACING_MS);
  });
});

describe("ResendBatchTransport", () => {
  test("posts to /emails/batch with Idempotency-Key, marketing subdomain default, reply_to, and no attachments/scheduled_at", async () => {
    vi.stubEnv(BROADCAST_FROM_ENV, "");
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const transport = new ResendBatchTransport({
      apiKey: "re_test_key",
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init: init ?? {} });
        return new Response(
          JSON.stringify({ data: [{ id: "em_1" }, { id: "em_2" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
    });

    const outcome = await transport.sendBatch(
      [makeMessage("a@acme.io"), makeMessage("b@acme.io")],
      { idempotencyKey: buildChunkIdempotencyKey("run_1", 0) },
    );

    expect(outcome).toEqual({ status: "sent", ids: ["em_1", "em_2"] });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(RESEND_EMAILS_BATCH_URL);
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers["Idempotency-Key"]).toBe("wm-batch:run_1:0");
    expect(headers.Authorization).toBe("Bearer re_test_key");
    expect(headers["User-Agent"]).toContain("worldmonitor");

    const body = JSON.parse(String(calls[0]!.init.body)) as Array<Record<string, unknown>>;
    expect(body).toHaveLength(2);
    expect(body[0]).toMatchObject({
      from: DEFAULT_BROADCAST_FROM,
      to: ["a@acme.io"],
      reply_to: DEFAULT_BROADCAST_REPLY_TO,
    });
    expect(body[0]).not.toHaveProperty("attachments");
    expect(body[0]).not.toHaveProperty("scheduled_at");
  });

  test("rejects batches larger than 100 emails", async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    const transport = new ResendBatchTransport({
      apiKey: "re_test_key",
      defaultFrom: DEFAULT_BROADCAST_FROM,
      fetchImpl: fetchSpy,
    });
    const tooMany = Array.from({ length: RESEND_BATCH_MAX_SIZE + 1 }, (_, i) =>
      makeMessage(`u${i}@acme.io`),
    );
    await expect(
      transport.sendBatch(tooMany, { idempotencyKey: "wm-batch:run_1:0" }),
    ).rejects.toThrow(/exceeds max 100/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("retries transient HTTP 429 via fetchResendWithRateLimitRetry", async () => {
    const restore = setResendRetrySleepForTests(async () => undefined);
    try {
      let attempt = 0;
      const transport = new ResendBatchTransport({
        apiKey: "re_test_key",
        fetchImpl: (async () => {
          attempt++;
          if (attempt === 1) {
            return new Response("rate limited", {
              status: 429,
              headers: { "retry-after": "1" },
            });
          }
          return new Response(JSON.stringify({ data: [{ id: "em_ok" }] }), { status: 200 });
        }) as typeof fetch,
      });

      const outcome = await transport.sendBatch([makeMessage("ok@acme.io")], {
        idempotencyKey: "wm-batch:run_429:0",
      });
      expect(attempt).toBe(2);
      expect(outcome).toEqual({ status: "sent", ids: ["em_ok"] });
    } finally {
      restore();
    }
  });
});

describe("sendChunkWithBisect", () => {
  test("bisects a 422 batch with fresh derived idempotency keys without dropping valid recipients or causing a 409", async () => {
    const badEmails = new Set(["bad-3@acme.io", "bad-7@acme.io"]);
    const seenKeys = new Map<string, string>();
    const delivered: string[] = [];

    const transport: BroadcastBatchTransport = {
      name: "mock-resend",
      maxBatchSize: 100,
      async sendBatch(messages, { idempotencyKey }) {
        const fingerprint = messages.map((m) => m.to).join(",");
        const previous = seenKeys.get(idempotencyKey);
        if (previous !== undefined && previous !== fingerprint) {
          throw new ResendSendError(409, "idempotency_key_conflict");
        }
        seenKeys.set(idempotencyKey, fingerprint);

        const hasBad = messages.some((m) => badEmails.has(m.to));
        if (hasBad) {
          throw new ResendSendError(422, "validation_error: invalid recipient");
        }
        for (const m of messages) delivered.push(m.to);
        return {
          status: "sent",
          ids: messages.map((m) => `id_${m.to}`),
        };
      },
    };

    const messages = Array.from({ length: 10 }, (_, i) =>
      makeMessage(i === 3 || i === 7 ? `bad-${i}@acme.io` : `good-${i}@acme.io`),
    );

    const result = await sendChunkWithBisect({
      transport,
      messages,
      baseIdempotencyKey: buildChunkIdempotencyKey("run_bisect", 2),
    });

    expect(result.withdrawn).toBe(false);
    expect(result.rejected.map((r) => r.email)).toEqual(["bad-3@acme.io", "bad-7@acme.io"]);
    expect(result.sent.map((s) => s.email)).toEqual([
      "good-0@acme.io",
      "good-1@acme.io",
      "good-2@acme.io",
      "good-4@acme.io",
      "good-5@acme.io",
      "good-6@acme.io",
      "good-8@acme.io",
      "good-9@acme.io",
    ]);
    expect(delivered).toEqual(result.sent.map((s) => s.email));
    expect(seenKeys.has("wm-batch:run_bisect:2")).toBe(true);
    expect(seenKeys.size).toBe(result.attempts);
  });

  test("propagates non-400/422 errors without bisecting", async () => {
    let calls = 0;
    const transport: BroadcastBatchTransport = {
      name: "mock-500",
      maxBatchSize: 100,
      async sendBatch() {
        calls++;
        throw new ResendSendError(500, "internal_error");
      },
    };

    await expect(
      sendChunkWithBisect({
        transport,
        messages: [makeMessage("a@acme.io"), makeMessage("b@acme.io")],
        baseIdempotencyKey: "wm-batch:run_500:0",
      }),
    ).rejects.toThrow(/Resend 500/);
    expect(calls).toBe(1);
  });

  test("propagates shared campaign 422 errors (e.g. unverified from domain) without bisecting or suppressing", async () => {
    let calls = 0;
    const transport: BroadcastBatchTransport = {
      name: "shared-422-mock",
      maxBatchSize: 100,
      async sendBatch() {
        calls++;
        throw new ResendSendError(
          422,
          '{"name":"validation_error","message":"The from domain is not verified"}',
        );
      },
    };

    await expect(
      sendChunkWithBisect({
        transport,
        messages: [makeMessage("a@acme.io"), makeMessage("b@acme.io")],
        baseIdempotencyKey: "wm-batch:run_shared_422:0",
      }),
    ).rejects.toThrow(/Resend 422/);
    expect(calls).toBe(1);
  });

  test("records failing sub-slice idempotencyKey on BatchPartialSendError", async () => {
    let call = 0;
    const transport: BroadcastBatchTransport = {
      name: "partial-500-mock",
      maxBatchSize: 100,
      async sendBatch(messages) {
        call++;
        if (call === 1) {
          throw new ResendSendError(422, "Invalid `to` field");
        }
        if (call === 2) {
          return { status: "sent", ids: messages.map((_, i) => `ok_${i}`) };
        }
        throw new ResendSendError(500, "downstream_timeout");
      },
    };

    let caught: unknown;
    try {
      await sendChunkWithBisect({
        transport,
        messages: [makeMessage("a@acme.io"), makeMessage("b@acme.io")],
        baseIdempotencyKey: "wm-batch:run_part:0",
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(BatchPartialSendError);
    const partial = caught as BatchPartialSendError;
    expect(partial.sent.map((s) => s.email)).toEqual(["a@acme.io"]);
    expect(partial.failedIdempotencyKey).toBe("wm-batch:run_part:0:1-1");
  });

  test("skips redundant post-wait stillWanted check when pacer does not sleep and passes active slice", async () => {
    const seenSlices: string[][] = [];
    const pacer = new BatchPacer({
      pacingMs: 400,
      now: () => 10_000,
      sleep: async () => undefined,
    });
    const transport: BroadcastBatchTransport = {
      name: "slice-check-mock",
      maxBatchSize: 100,
      async sendBatch(messages) {
        return { status: "sent", ids: messages.map((_, i) => `ok_${i}`) };
      },
    };

    const result = await sendChunkWithBisect({
      transport,
      messages: [makeMessage("a@acme.io"), makeMessage("b@acme.io")],
      baseIdempotencyKey: "wm-batch:run_slice:0",
      pacer,
      stillWanted: async (slice) => {
        seenSlices.push(slice.map((m) => m.to));
        return "active";
      },
    });

    expect(result.sent).toHaveLength(2);
    // First send does not sleep, so stillWanted is called only once before send.
    expect(seenSlices).toEqual([["a@acme.io", "b@acme.io"]]);
  });

  test("does not invoke onBeforeFirstSend when initial stillWanted withdraws and propagates withdrawalReason", async () => {
    let beforeCalled = false;
    let sendCalled = false;
    const transport: BroadcastBatchTransport = {
      name: "withdraw-before-send-mock",
      maxBatchSize: 100,
      async sendBatch() {
        sendCalled = true;
        return { status: "sent", ids: [] };
      },
    };

    const result = await sendChunkWithBisect({
      transport,
      messages: [makeMessage("a@acme.io")],
      baseIdempotencyKey: "wm-batch:run_prewithdraw:0",
      stillWanted: async () => "recipients_changed",
      onBeforeFirstSend: async () => {
        beforeCalled = true;
        return "active";
      },
    });

    expect(beforeCalled).toBe(false);
    expect(sendCalled).toBe(false);
    expect(result.withdrawn).toBe(true);
    expect(result.withdrawalReason).toBe("recipients_changed");
  });

  test("anchors pacer spacing to actual POST start after a slow onBeforeFirstSend claim", async () => {
    let clock = 0;
    const postStarts: number[] = [];
    const pacer = new BatchPacer({
      pacingMs: MIN_BATCH_PACING_MS,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    const transport: BroadcastBatchTransport = {
      name: "post-start-clock-mock",
      maxBatchSize: 100,
      async sendBatch(messages) {
        postStarts.push(clock);
        return { status: "sent", ids: messages.map((_, i) => `ok_${i}`) };
      },
    };

    // Chunk 1 has a slow 320ms dispatch claim; chunks 2..4 have fast 0ms claims.
    for (let i = 0; i < 4; i++) {
      await sendChunkWithBisect({
        transport,
        messages: [makeMessage(`u${i}@acme.io`)],
        baseIdempotencyKey: `wm-batch:pace:${i}`,
        pacer,
        onBeforeFirstSend: async () => {
          if (i === 0) clock += 320;
          return "active";
        },
      });
    }

    expect(postStarts).toEqual([
      320,
      320 + MIN_BATCH_PACING_MS,
      320 + 2 * MIN_BATCH_PACING_MS,
      320 + 3 * MIN_BATCH_PACING_MS,
    ]);
    // 4th POST must start strictly > 1000ms after the 1st POST (>= 3 * 334 = 1002ms).
    expect(postStarts[3]! - postStarts[0]!).toBeGreaterThanOrEqual(3 * MIN_BATCH_PACING_MS);
  });

  test("records fetch start immediately before fetchImpl even after a slow post-wait stillWanted on 429 retry", async () => {
    const restore = setResendRetrySleepForTests(async () => undefined);
    try {
      let clock = 0;
      const fetchStarts: number[] = [];
      const pacer = new BatchPacer({
        pacingMs: MIN_BATCH_PACING_MS,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      });
      let attempt = 0;
      const transport = new ResendBatchTransport({
        apiKey: "re_test_key",
        fetchImpl: (async () => {
          fetchStarts.push(clock);
          attempt++;
          if (attempt === 1) {
            return new Response("rate limited", {
              status: 429,
              headers: { "retry-after": "1" },
            });
          }
          return new Response(JSON.stringify({ data: [{ id: "em_ok" }] }), { status: 200 });
        }) as typeof fetch,
      });

      let checks = 0;
      await sendChunkWithBisect({
        transport,
        messages: [makeMessage("retry@acme.io")],
        baseIdempotencyKey: "wm-batch:fetch-pace:0",
        pacer,
        stillWanted: async () => {
          checks++;
          // Simulate a slow stillWanted check right after the retry pacer wait.
          if (checks === 3) clock += 320;
          return "active";
        },
      });
      // Immediately send a second chunk and verify its fetch starts >= MIN_BATCH_PACING_MS
      // after the retry fetch actually started (not after the earlier waitTurn).
      await sendChunkWithBisect({
        transport,
        messages: [makeMessage("next@acme.io")],
        baseIdempotencyKey: "wm-batch:fetch-pace:1",
        pacer,
      });

      expect(fetchStarts).toHaveLength(3);
      expect(fetchStarts[1]! - fetchStarts[0]!).toBeGreaterThanOrEqual(MIN_BATCH_PACING_MS);
      expect(fetchStarts[2]! - fetchStarts[1]!).toBeGreaterThanOrEqual(MIN_BATCH_PACING_MS);
    } finally {
      restore();
    }
  });
});

describe("isRecipientValidationError", () => {
  test("rejects generic English 'to', testing-domain, quota, and auth errors", () => {
    expect(
      isRecipientValidationError(
        "You can only send testing emails to your own email address (test@resend.dev). To send emails to other recipients, please verify a domain at resend.com/domains",
      ),
    ).toBe(false);
    expect(isRecipientValidationError("Unable to process request")).toBe(false);
    expect(isRecipientValidationError("Daily limit exceeded for sending to external domains")).toBe(
      false,
    );
    expect(isRecipientValidationError("Monthly quota exceeded")).toBe(false);
    expect(isRecipientValidationError("Unauthorized API key")).toBe(false);
    expect(isRecipientValidationError("The from domain is not verified")).toBe(false);
  });

  test("matches explicit recipient validation errors", () => {
    expect(isRecipientValidationError("Invalid `to` field")).toBe(true);
    expect(isRecipientValidationError("to[3] is not a valid email")).toBe(true);
    expect(isRecipientValidationError("Invalid recipient email address")).toBe(true);
    expect(isRecipientValidationError("malformed email address")).toBe(true);
    expect(isRecipientValidationError("recipient is invalid")).toBe(true);
  });
});

describe("ResendBatchTransport error, withdrawal, and pacing hooks", () => {
  test("throws ResendSendError with status and body on non-2xx responses", async () => {
    const transport = new ResendBatchTransport({
      apiKey: "re_test_key",
      fetchImpl: (async () =>
        new Response('{"message":"invalid_to_field"}', { status: 422 })) as typeof fetch,
    });

    await expect(
      transport.sendBatch([makeMessage("a@acme.io")], { idempotencyKey: "wm-batch:err:0" }),
    ).rejects.toMatchObject({
      name: "ResendSendError",
      status: 422,
      body: '{"message":"invalid_to_field"}',
    });
  });

  test("withdraws cleanly during 429 retry when stillWanted returns false", async () => {
    const restore = setResendRetrySleepForTests(async () => undefined);
    try {
      let attempt = 0;
      const transport = new ResendBatchTransport({
        apiKey: "re_test_key",
        fetchImpl: (async () => {
          attempt++;
          return new Response("rate limited", {
            status: 429,
            headers: { "retry-after": "1" },
          });
        }) as typeof fetch,
      });

      const outcome = await transport.sendBatch([makeMessage("ok@acme.io")], {
        idempotencyKey: "wm-batch:run_429_withdraw:0",
        stillWanted: async () => false,
      });
      expect(attempt).toBe(1);
      expect(outcome).toEqual({ status: "withdrawn" });
    } finally {
      restore();
    }
  });

  test("invokes onHttpAttempt before 429 retry so pacer tracks retry HTTP traffic", async () => {
    const restore = setResendRetrySleepForTests(async () => undefined);
    try {
      let attempt = 0;
      let retryHookCalls = 0;
      const transport = new ResendBatchTransport({
        apiKey: "re_test_key",
        fetchImpl: (async () => {
          attempt++;
          if (attempt === 1) {
            return new Response("rate limited", {
              status: 429,
              headers: { "retry-after": "1" },
            });
          }
          return new Response(JSON.stringify({ data: [{ id: "em_retry" }] }), { status: 200 });
        }) as typeof fetch,
      });

      const outcome = await transport.sendBatch([makeMessage("ok@acme.io")], {
        idempotencyKey: "wm-batch:run_429_pace:0",
        onHttpAttempt: async () => {
          retryHookCalls++;
          return true;
        },
      });
      expect(attempt).toBe(2);
      expect(retryHookCalls).toBe(1);
      expect(outcome).toEqual({ status: "sent", ids: ["em_retry"] });
    } finally {
      restore();
    }
  });

  test("withdraws before 429 retry POST when stillWanted flips false during onHttpAttempt pacing wait", async () => {
    const restore = setResendRetrySleepForTests(async () => undefined);
    try {
      let attempt = 0;
      let wanted = true;
      const transport = new ResendBatchTransport({
        apiKey: "re_test_key",
        fetchImpl: (async () => {
          attempt++;
          return new Response("rate limited", {
            status: 429,
            headers: { "retry-after": "1" },
          });
        }) as typeof fetch,
      });

      const outcome = await transport.sendBatch([makeMessage("ok@acme.io")], {
        idempotencyKey: "wm-batch:run_429_postpace_withdraw:0",
        stillWanted: async () => wanted,
        onHttpAttempt: async () => {
          // Simulate an opt-out committing during the extra pacing wait after retry sleep.
          wanted = false;
          return true;
        },
      });
      expect(attempt).toBe(1);
      expect(outcome).toEqual({ status: "withdrawn" });
    } finally {
      restore();
    }
  });

  test("BatchPacer honors seeded nextAllowedAt across invocations and reports whether it waited", async () => {
    let clock = 1_100;
    const sleeps: number[] = [];
    const pacer = new BatchPacer({
      pacingMs: 400,
      nextAllowedAt: 1_350,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });

    const waitedFirst = await pacer.waitTurn();
    expect(waitedFirst).toBe(true);
    expect(sleeps).toEqual([250]);
    expect(pacer.nextAllowedAt).toBe(1_750);

    clock = 2_000;
    const waitedSecond = await pacer.waitTurn();
    expect(waitedSecond).toBe(false);
    expect(sleeps).toEqual([250]);
  });

  test("computeBatchPayloadHash changes when message content or sender changes", async () => {
    const h1 = await computeBatchPayloadHash(
      [makeMessage("a@acme.io", { html: "<p>v1</p>" })],
      DEFAULT_BROADCAST_FROM,
      DEFAULT_BROADCAST_REPLY_TO,
    );
    const h2 = await computeBatchPayloadHash(
      [makeMessage("a@acme.io", { html: "<p>v2</p>" })],
      DEFAULT_BROADCAST_FROM,
      DEFAULT_BROADCAST_REPLY_TO,
    );
    expect(h1).not.toBe(h2);
  });

  test("isRecipientValidationError requires a word boundary after 'to' so unrelated phrases like 'Invalid token' do not bisect", () => {
    expect(isRecipientValidationError('{"message":"Invalid token"}')).toBe(false);
    expect(isRecipientValidationError("Invalid topic header")).toBe(false);
    expect(isRecipientValidationError("Invalid `to` field")).toBe(true);
    expect(isRecipientValidationError("Invalid to field")).toBe(true);
    expect(isRecipientValidationError("Invalid to[0] address")).toBe(true);
  });

  test("BatchPacer rejects non-finite pacingMs values like NaN or Infinity", () => {
    expect(() => new BatchPacer({ pacingMs: Number.NaN })).toThrow(/invalid_pacing_ms/);
    expect(() => new BatchPacer({ pacingMs: Number.POSITIVE_INFINITY })).toThrow(
      /invalid_pacing_ms/,
    );
    expect(() => new BatchPacer({ pacingMs: Number.NEGATIVE_INFINITY })).toThrow(
      /invalid_pacing_ms/,
    );
  });

  test("sendChunkWithBisect yields with budget_exhausted and nextBisectSliceSize before sleeping past deadlineAt", async () => {
    let clock = 10_000;
    const sleeps: number[] = [];
    const seenBatchSizes: number[] = [];
    const pacer = new BatchPacer({
      pacingMs: 60_000,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    const transport: BroadcastBatchTransport = {
      name: "slow-422-mock",
      maxBatchSize: 100,
      async sendBatch(messages) {
        seenBatchSizes.push(messages.length);
        throw new ResendSendError(422, "Invalid `to` field");
      },
    };
    const messages = Array.from({ length: 100 }, (_, i) => makeMessage(`u${i}@acme.io`));

    // Budget is 30_000ms while pacingMs is 60_000ms: root [0..99] runs and returns 422,
    // then bisect must yield BEFORE sleeping 60s for [0..49].
    const result = await sendChunkWithBisect({
      transport,
      messages,
      baseIdempotencyKey: "wm-batch:slow-budget:0",
      pacer,
      deadlineAt: clock + 30_000,
      now: () => clock,
    });

    expect(result.withdrawn).toBe(true);
    expect(result.withdrawalReason).toBe("budget_exhausted");
    expect(result.rootRejectedBy422).toBe(true);
    expect(result.nextBisectSliceSize).toBe(50);
    expect(result.attempts).toBe(1);
    expect(seenBatchSizes).toEqual([100]);
    expect(sleeps).toEqual([]);
  });

  test("sendChunkWithBisect resumes from initialSliceSize without re-sending the failing full chunk or colliding idempotency keys", async () => {
    const badEmails = new Set(["u0@acme.io"]);
    const seenKeys = new Map<string, string>();
    const attemptedSlices: string[][] = [];
    const transport: BroadcastBatchTransport = {
      name: "resume-slice-mock",
      maxBatchSize: 100,
      async sendBatch(messages, { idempotencyKey }) {
        const fp = messages.map((m) => m.to).join(",");
        const prev = seenKeys.get(idempotencyKey);
        if (prev !== undefined && prev !== fp) {
          throw new ResendSendError(409, "idempotency_key_conflict");
        }
        seenKeys.set(idempotencyKey, fp);
        attemptedSlices.push(messages.map((m) => m.to));
        if (messages.some((m) => badEmails.has(m.to))) {
          throw new ResendSendError(422, "Invalid `to` field");
        }
        return { status: "sent", ids: messages.map((_, i) => `ok_${i}`) };
      },
    };
    const messages = Array.from({ length: 6 }, (_, i) => makeMessage(`u${i}@acme.io`));

    const result = await sendChunkWithBisect({
      transport,
      messages,
      baseIdempotencyKey: "wm-batch:resume-slice:0:r1",
      initialSliceSize: 2,
    });

    expect(result.withdrawn).toBe(false);
    expect(result.rejected.map((r) => r.email)).toEqual(["u0@acme.io"]);
    expect(result.sent.map((s) => s.email)).toEqual([
      "u1@acme.io",
      "u2@acme.io",
      "u3@acme.io",
      "u4@acme.io",
      "u5@acme.io",
    ]);
    // First attempt is [u0, u1] (size 2), never the full 6-recipient batch, and tail [u2..u5] sends in 1 batch.
    expect(attemptedSlices[0]).toEqual(["u0@acme.io", "u1@acme.io"]);
    expect(attemptedSlices[attemptedSlices.length - 1]).toEqual([
      "u2@acme.io",
      "u3@acme.io",
      "u4@acme.io",
      "u5@acme.io",
    ]);
  });

  test("sendChunkWithBisect aborts immediately with rejection_breaker when shouldAbortOnRejections triggers", async () => {
    let calls = 0;
    const transport: BroadcastBatchTransport = {
      name: "all-422-100-mock",
      maxBatchSize: 100,
      async sendBatch() {
        calls++;
        throw new ResendSendError(422, "Invalid `to` field");
      },
    };
    const messages = Array.from({ length: 100 }, (_, i) => makeMessage(`bad${i}@acme.io`));

    const result = await sendChunkWithBisect({
      transport,
      messages,
      baseIdempotencyKey: "wm-batch:abort-breaker:0",
      shouldAbortOnRejections: ({ rejectedCount }) => rejectedCount >= 6,
    });

    expect(result.withdrawn).toBe(true);
    expect(result.withdrawalReason).toBe("rejection_breaker");
    expect(result.rejected).toHaveLength(6);
    expect(result.sent).toHaveLength(0);
    // Must stop far below the unbounded 199-call full binary traversal.
    expect(calls).toBeLessThan(25);
  });

  test("sendChunkWithBisect withdraws with budget_exhausted before a 429 retry pacing sleep past deadlineAt", async () => {
    const restore = setResendRetrySleepForTests(async () => undefined);
    try {
      let clock = 5_000;
      const sleeps: number[] = [];
      let fetchCalls = 0;
      const pacer = new BatchPacer({
        pacingMs: 60_000,
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
      });
      const transport = new ResendBatchTransport({
        apiKey: "re_test_key",
        fetchImpl: (async () => {
          fetchCalls++;
          return new Response("rate limited", {
            status: 429,
            headers: { "retry-after": "1" },
          });
        }) as typeof fetch,
      });

      const result = await sendChunkWithBisect({
        transport,
        messages: [makeMessage("retry-budget@acme.io")],
        baseIdempotencyKey: "wm-batch:retry-budget:0",
        pacer,
        deadlineAt: clock + 30_000,
        now: () => clock,
      });

      expect(fetchCalls).toBe(1);
      expect(sleeps).toEqual([]);
      expect(result.withdrawn).toBe(true);
      expect(result.withdrawalReason).toBe("budget_exhausted");
    } finally {
      restore();
    }
  });
});
