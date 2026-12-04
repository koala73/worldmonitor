/**
 * Copy for the cancel save offer email (payments/cancelSaveOffer.ts). Pure: no
 * Convex context, so tests and the render script can call it directly.
 *
 * One action, the button, which opens Settings → Account where the exact
 * charge is quoted before anything is paid. Prices here are the USD list
 * figures; the quote in Settings is in the subscriber's own currency and
 * takes off the unused part of the current month.
 */

import {
  emailButton,
  emailCard,
  emailFactRow,
  emailFacts,
  emailFrame,
  emailHeading,
  emailNote,
  emailParagraph,
  escapeEmailHtml,
} from "../../shared/email-frame";
import { formatUsd } from "./checkoutRecoveryEmailCopy";

export type CancelSaveOfferEmailInput = {
  /** First-year Pro Yearly price under the offer, USD cents. */
  offerCents: number;
  /** Pro Yearly list price, USD cents (the renewal). */
  listCents: number;
  /** Pro Monthly list price, USD cents. */
  monthlyCents: number;
  /** When the paid month ends; the offer closes then. */
  offerEndsAtMs: number;
  ctaUrl: string;
  /** Null when the one-click URL could not be signed. */
  unsubscribeUrl: string | null;
};

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const SUPPORT_EMAIL = "support@worldmonitor.app";
const UNSUBSCRIBE_MAILTO = `mailto:${SUPPORT_EMAIL}?subject=Unsubscribe%20from%20product%20emails`;

/** The close, to the minute in UTC: a day alone reads a day late west of UTC. */
function formatUtcDeadline(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${hh}:${mm} UTC`;
}

export function buildCancelSaveOfferEmail(input: CancelSaveOfferEmailInput): {
  subject: string;
  preheader: string;
  html: string;
  text: string;
} {
  const offer = formatUsd(input.offerCents);
  const list = formatUsd(input.listCents);
  const perMonth = formatUsd(Math.round(input.offerCents / 12));
  const monthly = formatUsd(input.monthlyCents);
  const endsOn = formatUtcDeadline(input.offerEndsAtMs);

  const subject = `Keep Pro for ${offer} for your first year`;
  const preheader = `Pro Yearly for ${offer} instead of ${list}. The offer is open until ${endsOn}.`;
  const heading = "Keep Pro for less";
  const intro = `You cancelled Pro Monthly and said the price was too high. If you want to keep Pro, you can switch to Pro Yearly for ${offer} for your first year instead of ${list}.`;
  const facts: Array<[string, string]> = [
    ["First year", `${offer} (${perMonth} a month, instead of ${monthly})`],
    ["Then", `${list} a year. Cancel anytime.`],
    ["Offer open until", endsOn],
  ];
  const quoteNote = `Prices are in US dollars. Settings shows the exact amount in your currency before you confirm, less the unused part of this month.`;
  const body = "Switching keeps your Pro access without a break and withdraws your cancellation. If you do nothing, your plan ends as scheduled and you will not be charged again.";
  const button = `Keep Pro for ${offer}`;
  const reason = "You got this email because you cancelled your World Monitor Pro Monthly subscription.";
  const unsubscribeLabel = input.unsubscribeUrl
    ? "Unsubscribe from World Monitor product emails"
    : "Email support to unsubscribe from product emails";
  const unsubscribeHref = input.unsubscribeUrl ?? UNSUBSCRIBE_MAILTO;

  const factsHtml = emailFacts(facts.map(([label, value]) => emailFactRow(label, escapeEmailHtml(value))).join(""));
  const bodyHtml = [
    emailHeading(heading, escapeEmailHtml(intro)),
    emailCard(`${factsHtml}${emailNote(escapeEmailHtml(quoteNote))}`),
    emailParagraph(escapeEmailHtml(body)),
    emailButton(input.ctaUrl, button),
  ].join("\n      ");

  const html = emailFrame({
    preheader,
    kicker: "Your subscription",
    bodyHtml,
    footerNote: `${escapeEmailHtml(reason)}<br /><a href="${escapeEmailHtml(unsubscribeHref)}" style="color: #666; text-decoration: underline;">${escapeEmailHtml(unsubscribeLabel)}</a>`,
  });

  const text = [
    heading,
    "",
    intro,
    "",
    ...facts.map(([label, value]) => `${label}: ${value}`),
    quoteNote,
    "",
    body,
    `${button}: ${input.ctaUrl}`,
    "",
    reason,
    input.unsubscribeUrl ? `${unsubscribeLabel}: ${input.unsubscribeUrl}` : `To unsubscribe from product emails, write to ${SUPPORT_EMAIL}.`,
  ].join("\n");

  return { subject, preheader, html, text };
}
