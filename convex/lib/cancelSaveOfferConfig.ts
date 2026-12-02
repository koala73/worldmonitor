/**
 * Settings shared by the cancel save offer (payments/cancelSaveOffer.ts) and
 * the plan-change runner (payments/billing.ts), kept here so neither module
 * imports the other.
 */

/** First-year Pro Yearly price the offer quotes, USD cents. */
export const CANCEL_SAVE_OFFER_PRICE_CENTS = 19_900;

/**
 * The Dodo discount code the switch sends. Set it to a code restricted to the
 * Pro Yearly product that brings the first year to CANCEL_SAVE_OFFER_PRICE_CENTS
 * (a flat USD 160.99 off one cycle). The code stays on the server: it is
 * never put in an email, a URL or a client response.
 */
export const CANCEL_SAVE_OFFER_CODE_ENV = "CANCEL_SAVE_OFFER_DISCOUNT_CODE";

/** Exactly "true" stops new offers. Offers already sent can still be taken. */
export const CANCEL_SAVE_OFFER_DISABLED_ENV = "CANCEL_SAVE_OFFER_DISABLED";

/** The configured code, or null when the offer is not set up. */
export function cancelSaveOfferCode(): string | null {
  const code = process.env[CANCEL_SAVE_OFFER_CODE_ENV]?.trim();
  return code ? code : null;
}

/** New offers go out only with a code configured and the switch not off. */
export function cancelSaveOfferSending(): boolean {
  return cancelSaveOfferCode() !== null && process.env[CANCEL_SAVE_OFFER_DISABLED_ENV] !== "true";
}
