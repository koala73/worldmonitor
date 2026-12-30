import { v } from "convex/values";

export const deliveryAttemptValidator = v.optional(v.object({
  sequence: v.number(),
  pending: v.boolean(),
}));

export const deliveryFailureValidator = v.optional(v.object({
  count: v.number(),
  firstFailedAt: v.number(),
  lastError: v.string(),
  disabledAt: v.optional(v.number()),
}));

export const deliveryResultValidator = v.object({
  channelId: v.string(),
  linkedAt: v.number(),
  sequence: v.optional(v.number()),
  error: v.union(v.string(), v.null()),
});

export function isDeliveryError(value: unknown): value is string {
  return typeof value === "string" && (
    /^HTTP [1-5][0-9]{2}$/.test(value)
    || ["DNS lookup failed", "URL rejected", "Request timed out", "Connection failed", "Decrypt failed", "Delivery failed"].includes(value)
  );
}

/**
 * Delivery workers skip an email or Telegram row whose destination was never
 * proven to belong to the user (rows created before the ownership rollout).
 */
export function lacksOwnershipProof(channel: {
  channelType: string;
  emailOwnership?: string;
  telegramOwnership?: string;
}): boolean {
  return (channel.channelType === "email" && channel.emailOwnership !== "verified_account")
    || (channel.channelType === "telegram" && channel.telegramOwnership !== "verified_callback");
}
