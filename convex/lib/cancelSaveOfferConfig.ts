/**
 * Settings of the cancel save offer (payments/cancelSaveOffer.ts), kept out of
 * that Convex function module so tests and convex/schema.ts can import the env
 * names, the price and the payload validator without loading its functions.
 */

import { v } from "convex/values";

/** First-year Pro Yearly price the offer quotes, USD cents. */
export const CANCEL_SAVE_OFFER_PRICE_CENTS = 19_900;

/**
 * The Dodo discount code the switch sends. Set it to a code restricted to the
 * Pro Yearly product that brings the first year to CANCEL_SAVE_OFFER_PRICE_CENTS
 * (a flat USD 160.99 off one cycle). The code stays on the server: it is
 * never put in an email, a URL or a client response.
 *
 * Dodo still accepts it like any other code, including on an ordinary hosted
 * checkout (which allows discount codes), so treat it as a secret: a long
 * random name nobody can guess, and a usage limit of one per customer.
 */
export const CANCEL_SAVE_OFFER_CODE_ENV = "CANCEL_SAVE_OFFER_DISCOUNT_CODE";

/** Exactly "true" stops new offers. Offers already sent can still be taken. */
export const CANCEL_SAVE_OFFER_DISABLED_ENV = "CANCEL_SAVE_OFFER_DISABLED";

/**
 * The offer email as stored on the claim until Resend accepts it. The table
 * (schema.ts) and the mutation that writes it both use this one validator.
 */
export const cancelSaveOfferPayloadValidator = v.object({
  to: v.string(),
  subject: v.string(),
  html: v.string(),
  text: v.string(),
  unsubscribeUrl: v.union(v.string(), v.null()),
});

/** The configured code, or null when the offer is not set up. */
export function cancelSaveOfferCode(): string | null {
  const code = process.env[CANCEL_SAVE_OFFER_CODE_ENV]?.trim();
  return code ? code : null;
}

/** New offers go out only with a code configured and the switch not off. */
export function cancelSaveOfferSending(): boolean {
  return cancelSaveOfferCode() !== null && process.env[CANCEL_SAVE_OFFER_DISABLED_ENV] !== "true";
}
