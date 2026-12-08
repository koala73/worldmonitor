/**
 * Copy for the checkout recovery emails (#4815). Pure: no Convex context, so
 * tests and the render script can call it directly.
 *
 * Both emails have one action, the button, and show the price that button
 * charges. When the latest payment attempt failed or stalled on 3DS / bank
 * verification (`authFailure`), the copy explains that verification did not
 * clear and suggests trying Apple Pay, Google Pay, or a different card.
 * Otherwise D1 is worded to be true whether the buyer left the payment form
 * or was declined.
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

export type RecoveryPlan = {
  /** Catalog display name, e.g. "Pro Monthly". */
  planName: string;
  /** List price in cents for one billing period. */
  priceCents: number;
  period: "monthly" | "annual";
  /** Set while a promotion discounts the first period of this plan. */
  promo?: { priceCents: number; endsAtMs: number };
};

export type CheckoutRecoveryEmailInput = {
  step: "d1" | "d2";
  /** The plan the buyer picked. */
  chosen: RecoveryPlan;
  /** The plan the button opens: `chosen` on D1, its annual plan on D2. */
  offered: RecoveryPlan;
  ctaUrl: string;
  /** Null when the one-click URL could not be signed. */
  unsubscribeUrl: string | null;
  /** True when the latest charge in the episode failed or stalled on 3DS / bank verification. */
  authFailure?: boolean;
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const SUPPORT_EMAIL = "support@worldmonitor.app";
const UNSUBSCRIBE_MAILTO = `mailto:${SUPPORT_EMAIL}?subject=Unsubscribe%20from%20product%20emails`;

export function formatUsd(cents: number): string {
  // No Intl: the output must not depend on the runtime's locale data.
  return `$${(cents / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;
}

function formatUtcMinute(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

function periodWords(plan: RecoveryPlan): { each: string; first: string } {
  return plan.period === "annual"
    ? { each: "a year", first: "for the first year" }
    : { each: "a month", first: "for the first month" };
}

/** What the button charges, in words: "$39.99 a month". */
export function priceLine(plan: RecoveryPlan): string {
  const words = periodWords(plan);
  if (plan.promo) {
    return `${formatUsd(plan.promo.priceCents)} ${words.first}, then ${formatUsd(plan.priceCents)} ${words.each}`;
  }
  return `${formatUsd(plan.priceCents)} ${words.each}`;
}

/** The first period's charge: the promotion price while one runs. */
function firstPeriodCents(plan: RecoveryPlan): number {
  return plan.promo?.priceCents ?? plan.priceCents;
}

type Copy = {
  subject: string;
  preheader: string;
  heading: string;
  intro: string;
  facts: Array<[label: string, value: string]>;
  body: string;
  button: string;
  note: string;
};

const WALLET_FALLBACK_TIP =
  "Trying Apple Pay, Google Pay, or a different card usually avoids the bank verification step.";

function d1Copy(chosen: RecoveryPlan, authFailure: boolean): Copy {
  if (authFailure) {
    return {
      subject: `Your ${chosen.planName} checkout did not clear bank verification`,
      preheader: `Try Apple Pay, Google Pay, or another card — ${chosen.planName} is ${priceLine(chosen)}.`,
      heading: `Your ${chosen.planName} checkout did not clear bank verification`,
      intro: `Your bank or card issuer did not finish verifying your ${chosen.planName} payment, so the plan is not active yet.`,
      facts: [
        ["Plan", chosen.planName],
        ["Price", priceLine(chosen)],
      ],
      body: `The button below opens checkout again for the same plan. ${WALLET_FALLBACK_TIP}`,
      button: "Finish checkout",
      note: "If checkout still will not go through, reply to this email and we will help.",
    };
  }
  return {
    subject: `Your ${chosen.planName} checkout is not finished`,
    preheader: `${chosen.planName} is ${priceLine(chosen)}. The button opens checkout for the same plan.`,
    heading: `Your ${chosen.planName} checkout is not finished`,
    intro: `You started a checkout for ${chosen.planName} and the payment did not complete, so the plan is not active yet.`,
    facts: [
      ["Plan", chosen.planName],
      ["Price", priceLine(chosen)],
    ],
    body: "The button below opens checkout again for the same plan.",
    button: "Finish checkout",
    note: "If the payment step failed or something looked wrong, reply to this email and we will help.",
  };
}

function d2Copy(chosen: RecoveryPlan, offered: RecoveryPlan, authFailure: boolean): Copy {
  const yearCents = firstPeriodCents(offered);
  const savingCents = chosen.period === "monthly" && offered.period === "annual" ? chosen.priceCents * 12 - yearCents : 0;
  const perMonth = formatUsd(Math.round(yearCents / 12));
  const last = "This is the last email about this checkout.";
  if (savingCents <= 0) {
    return {
      subject: `${offered.planName} is ${priceLine(offered)}`,
      preheader: authFailure
        ? `Your ${offered.planName} payment stopped at bank verification. Try Apple Pay, Google Pay, or another card.`
        : `Your ${offered.planName} checkout is still unfinished. The button opens it again.`,
      heading: `Your ${offered.planName} checkout is still unfinished`,
      intro: authFailure
        ? `Your ${offered.planName} payment did not clear bank verification, so the plan is not active yet.`
        : `You started a checkout for ${offered.planName} and the payment did not complete.`,
      facts: [
        ["Plan", offered.planName],
        ["Price", priceLine(offered)],
        ...(offered.period === "annual" ? [["Per month", `About ${perMonth}`] as [string, string]] : []),
      ],
      body: authFailure
        ? `The button below opens checkout again for the same plan. ${WALLET_FALLBACK_TIP}`
        : "The button below opens checkout again for the same plan.",
      button: "Finish checkout",
      note: last,
    };
  }
  const span = offered.promo ? "in the first year" : "a year";
  return {
    subject: `${offered.planName}: ${formatUsd(yearCents)} ${offered.promo ? "for the first year" : "a year"}, ${formatUsd(savingCents)} less than paying monthly`,
    preheader: `About ${perMonth} a month, against ${formatUsd(chosen.priceCents)} on ${chosen.planName}.`,
    heading: "The yearly plan costs less",
    intro: authFailure
      ? `Your ${chosen.planName} checkout at ${priceLine(chosen)} did not clear bank verification. The same plan billed yearly costs less.`
      : `You started a checkout for ${chosen.planName} at ${priceLine(chosen)} and the payment did not complete. The same plan billed yearly costs less.`,
    facts: [
      ["Plan", offered.planName],
      ["Price", priceLine(offered)],
      ["Per month", `About ${perMonth}`],
      ["Saving", `${formatUsd(savingCents)} ${span}, against paying monthly`],
    ],
    body: authFailure
      ? `The button below opens checkout for ${offered.planName}. ${WALLET_FALLBACK_TIP}`
      : `The button below opens checkout for ${offered.planName}.`,
    button: `Get ${offered.planName}`,
    note: `${chosen.planName} is still ${priceLine(chosen)} on the pricing page. ${last}`,
  };
}

export function buildCheckoutRecoveryEmail(input: CheckoutRecoveryEmailInput): {
  subject: string;
  preheader: string;
  html: string;
  text: string;
} {
  const authFailure = input.authFailure ?? false;
  const copy = input.step === "d1" ? d1Copy(input.chosen, authFailure) : d2Copy(input.chosen, input.offered, authFailure);
  const promoLine = input.offered.promo
    ? `The first-${input.offered.period === "annual" ? "year" : "month"} price applies to checkouts finished before ${formatUtcMinute(input.offered.promo.endsAtMs)}.`
    : null;
  const taxLine = "Your country may add tax at checkout.";
  const reason = "You got this email because you started a checkout on worldmonitor.app.";
  const unsubscribeLabel = input.unsubscribeUrl
    ? "Unsubscribe from World Monitor product emails"
    : "Email support to unsubscribe from product emails";
  const unsubscribeHref = input.unsubscribeUrl ?? UNSUBSCRIBE_MAILTO;

  const factsHtml = emailFacts(copy.facts.map(([label, value]) => emailFactRow(label, escapeEmailHtml(value))).join(""));
  const bodyHtml = [
    emailHeading(copy.heading, escapeEmailHtml(copy.intro)),
    emailCard(`${factsHtml}${emailNote(escapeEmailHtml([promoLine, taxLine].filter(Boolean).join(" ")))}`),
    emailParagraph(escapeEmailHtml(copy.body)),
    emailButton(input.ctaUrl, copy.button),
    emailNote(escapeEmailHtml(copy.note)),
  ].join("\n      ");

  const html = emailFrame({
    preheader: copy.preheader,
    kicker: "Checkout",
    bodyHtml,
    footerNote: `${escapeEmailHtml(reason)}<br /><a href="${escapeEmailHtml(unsubscribeHref)}" style="color: #666; text-decoration: underline;">${escapeEmailHtml(unsubscribeLabel)}</a>`,
  });

  const text = [
    copy.heading,
    "",
    copy.intro,
    "",
    ...copy.facts.map(([label, value]) => `${label}: ${value}`),
    ...(promoLine ? [promoLine] : []),
    taxLine,
    "",
    copy.body,
    `${copy.button}: ${input.ctaUrl}`,
    "",
    copy.note,
    "",
    reason,
    input.unsubscribeUrl ? `${unsubscribeLabel}: ${input.unsubscribeUrl}` : `To unsubscribe from product emails, write to ${SUPPORT_EMAIL}.`,
  ].join("\n");

  return { subject: copy.subject, preheader: copy.preheader, html, text };
}
