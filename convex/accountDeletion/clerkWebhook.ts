import { parseSignupIntent } from "../../shared/signup-intent";
import { httpAction } from "../_generated/server";
import { internal } from "../_generated/api";
import { requireEnv } from "../lib/env";
import { verifySvixSignature } from "../lib/svixVerify";
import { extractClerkPrimaryEmail, type ClerkUserPayloadLike } from "../users";

/**
 * Replay window for a Svix delivery. This is the only defense against
 * re-playing a validly-signed `user.deleted` against an irreversible erase,
 * so it is exported for the test that pins it rather than duplicated there.
 */
export const CLERK_SKEW_SECONDS = 300;

/**
 * Most `v1` signatures considered per delivery; re-exported from the shared
 * verifier so the test that pins the cap keeps one import site.
 */
export { MAX_SIGNATURE_CANDIDATES } from "../lib/svixVerify";

function readClerkEventData(event: unknown): ClerkUserPayloadLike | null {
  if (!event || typeof event !== "object") return null;
  const data = (event as { data?: unknown }).data;
  return data && typeof data === "object" ? (data as ClerkUserPayloadLike) : null;
}

function readClerkUserId(data: ClerkUserPayloadLike | null): string | null {
  if (!data) return null;
  const id = data.id;
  return typeof id === "string" && id.trim().length > 0 ? id.trim() : null;
}

function readOptionalFiniteMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function readClerkType(event: unknown): string | null {
  if (!event || typeof event !== "object") return null;
  const type = (event as { type?: unknown }).type;
  return typeof type === "string" ? type : null;
}

function readClerkTimestamp(event: unknown): number | undefined {
  if (!event || typeof event !== "object") return undefined;
  return readOptionalFiniteMs((event as { timestamp?: unknown }).timestamp);
}

export const clerkWebhookHandler = httpAction(async (ctx, request) => {
  const secret = requireEnv("CLERK_WEBHOOK_SECRET");
  const rawBody = await request.text();
  const verified = await verifySvixSignature(rawBody, request.headers, secret, {
    skewSeconds: CLERK_SKEW_SECONDS,
  });
  if (!verified.ok) {
    // A secret we cannot decode is our misconfiguration, not a bad delivery:
    // throw so Convex answers 500 and reports it, and Svix keeps retrying.
    if (verified.reason === "malformed_secret") {
      throw new Error("[clerk-webhook] CLERK_WEBHOOK_SECRET is not a valid whsec_ secret");
    }
    console.warn("[clerk-webhook] Invalid signature");
    return new Response("Invalid signature", { status: 401 });
  }

  let event: unknown;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  const type = readClerkType(event);
  if (type === "user.created" || type === "user.updated") {
    const data = readClerkEventData(event);
    const userId = readClerkUserId(data);
    if (!userId) {
      return new Response("Missing user id", { status: 400 });
    }
    const { email, emailVerified } = extractClerkPrimaryEmail(data);
    const createdAt = readOptionalFiniteMs(data?.created_at);
    const updatedAt = readOptionalFiniteMs(data?.updated_at);
    const envelopeTs = readClerkTimestamp(event);
    // Use the event's own freshness timestamp (not delivery time) so delayed
    // webhook retries cannot overwrite a newer primary email saved later.
    const eventTimestampMs =
      type === "user.created"
        ? (createdAt ?? envelopeTs ?? updatedAt)
        : (updatedAt ?? envelopeTs ?? createdAt);
    await ctx.runMutation(internal.users.syncFromClerkWebhook, {
      userId,
      email,
      emailVerified,
      createdAt,
      lastSignInAt: readOptionalFiniteMs(data?.last_sign_in_at),
      eventTimestampMs,
      eventType: type,
      signupIntent: type === "user.created"
        ? parseSignupIntent(data?.unsafe_metadata?.wmSignupIntent)
        : undefined,
    });
    return new Response("OK", { status: 200 });
  }

  if (type !== "user.deleted") {
    return new Response("OK", { status: 200 });
  }

  const userId = readClerkUserId(readClerkEventData(event));
  if (!userId) {
    return new Response("Missing user id", { status: 400 });
  }

  const svixId = request.headers.get("svix-id");
  if (!svixId) {
    return new Response("Invalid signature", { status: 401 });
  }

  await ctx.runMutation(internal.accountDeletion.erase.ingestClerkUserDeleted, {
    webhookId: `clerk:${svixId}`,
    userId,
  });
  return new Response("OK", { status: 200 });
});
