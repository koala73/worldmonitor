import { afterEach, describe, expect, test, vi } from "vitest";
import { deleteResendContact, ResendContactError, upsertContactToSegment } from "../broadcast/_resendContacts";
import { setResendRetrySleepForTests } from "../lib/resendEmail";

const EMAIL = "unsubscribed@example.com.au";
const SEGMENT_ID = "seg_test";

describe("Resend contact upsert consent handling", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("omits the subscription state when it creates a contact", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ id: "contact_created" }), { status: 201 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      upsertContactToSegment("resend_test_key", EMAIL, SEGMENT_ID),
    ).resolves.toEqual({ kind: "created" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/contacts");
    expect(JSON.parse(String(init.body))).toEqual({
      email: EMAIL,
      segments: [{ id: SEGMENT_ID }],
    });
  });

  test("does not add an existing globally-unsubscribed contact to a segment", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        name: "contact_already_exists",
        message: "Contact already exists",
      }), { status: 422 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        email: EMAIL,
        unsubscribed: true,
      }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      upsertContactToSegment("resend_test_key", EMAIL, SEGMENT_ID),
    ).resolves.toEqual({ kind: "unsubscribed" });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]![0]).toBe(
      "https://api.resend.com/contacts/unsubscribed%40example.com.au",
    );
  });

  test("adds an existing subscribed contact after reading its status", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        name: "contact_already_exists",
        message: "Contact already exists",
      }), { status: 422 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        email: EMAIL,
        unsubscribed: false,
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      upsertContactToSegment("resend_test_key", EMAIL, SEGMENT_ID),
    ).resolves.toEqual({ kind: "linkedExisting" });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2]![0]).toBe(
      "https://api.resend.com/contacts/unsubscribed%40example.com.au/segments/seg_test",
    );
  });

  test("fails closed when the existing contact response lacks a boolean subscription state", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        name: "contact_already_exists",
        message: "Contact already exists",
      }), { status: 422 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ email: EMAIL }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      upsertContactToSegment("resend_test_key", EMAIL, SEGMENT_ID),
    ).resolves.toMatchObject({ kind: "failed" });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("does not expose a Resend contact-read error body", async () => {
    const providerBody = "provider diagnostic for unsubscribed@example.com.au";
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        name: "contact_already_exists",
        message: "Contact already exists",
      }), { status: 422 }))
      .mockResolvedValueOnce(new Response(providerBody, { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await upsertContactToSegment(
      "resend_test_key",
      EMAIL,
      SEGMENT_ID,
    );

    expect(result).toEqual({
      kind: "failed",
      reason: "GET /contacts/{email} 500",
    });
    expect(JSON.stringify(result)).not.toContain(providerBody);
  });
});

describe("deleteResendContact rate-limit handling", () => {
  let restoreSleep: (() => void) | null = null;

  afterEach(() => {
    restoreSleep?.();
    restoreSleep = null;
    vi.unstubAllGlobals();
  });

  test("retries HTTP 429 in-band honoring Retry-After and succeeds", async () => {
    const sleeps: number[] = [];
    restoreSleep = setResendRetrySleepForTests(async (ms) => {
      sleeps.push(ms);
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("rate limited", { status: 429, headers: { "retry-after": "2" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ deleted: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(deleteResendContact("resend_test_key", EMAIL)).resolves.toBe("deleted");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([2_000]);
  });

  test("preserves Retry-After on ResendContactError when 429 retries exhaust", async () => {
    restoreSleep = setResendRetrySleepForTests(async () => {});
    const fetchMock = vi.fn(async () =>
      new Response("rate limited", { status: 429, headers: { "retry-after": "45" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    let caught: unknown;
    try {
      await deleteResendContact("resend_test_key", EMAIL);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ResendContactError);
    expect((caught as ResendContactError).status).toBe(429);
    expect((caught as ResendContactError).retryAfterMs).toBe(45_000);
  });
});
