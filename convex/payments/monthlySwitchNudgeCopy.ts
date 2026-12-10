/**
 * Copy for the Pro Monthly → Pro Yearly in-place switch nudges (#12150).
 *
 * Pure: no Convex context, so tests render the emails directly. Prices are
 * passed in from PRODUCT_CATALOG by the caller, never written as literals
 * here, so the copy follows #12146's repricing without a code change.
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

export type MonthlySwitchNudgeStage = "day14" | "day25";

export interface MonthlySwitchNudgeInput {
  stage: MonthlySwitchNudgeStage;
  /** Pro Monthly list price, in cents. */
  monthlyPriceCents: number;
  /** Pro Yearly list price, in cents. */
  annualPriceCents: number;
  ctaUrl: string;
  /** Null when the one-click URL could not be signed. */
  unsubscribeUrl: string | null;
}

const SUPPORT_EMAIL = "support@worldmonitor.app";
const UNSUBSCRIBE_MAILTO = `mailto:${SUPPORT_EMAIL}?subject=Unsubscribe%20from%20product%20emails`;

/** "$239.00". No Intl: the output must not depend on the runtime's locale data. */
export function formatUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;
}

export interface SwitchNudgeFigures {
  /** What twelve Pro Monthly periods cost. */
  monthlyYearCents: number;
  /** Pro Yearly divided into twelve, rounded to the cent. */
  annualPerMonthCents: number;
  /** Never negative: a repricing may make yearly no cheaper. */
  savingCents: number;
  savingPercent: number;
}

export function switchNudgeFigures(
  monthlyPriceCents: number,
  annualPriceCents: number,
): SwitchNudgeFigures {
  const monthlyYearCents = monthlyPriceCents * 12;
  const savingCents = Math.max(0, monthlyYearCents - annualPriceCents);
  const savingPercent =
    monthlyYearCents > 0 ? Math.round((savingCents / monthlyYearCents) * 100) : 0;
  return {
    monthlyYearCents,
    annualPerMonthCents: Math.round(annualPriceCents / 12),
    savingCents,
    savingPercent,
  };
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

function nudgeCopy(input: MonthlySwitchNudgeInput): Copy {
  const figures = switchNudgeFigures(input.monthlyPriceCents, input.annualPriceCents);
  const monthly = formatUsd(input.monthlyPriceCents);
  const annual = formatUsd(input.annualPriceCents);
  const perMonth = formatUsd(figures.annualPerMonthCents);
  const savingWords =
    figures.savingPercent > 0 ? `, save ${figures.savingPercent}%` : "";
  const switchLine = `Switch to Pro Yearly (${annual}/yr, about ${perMonth}/mo${savingWords}) in place; Dodo automatically credits your unused days from this month.`;
  const facts: Array<[string, string]> = [
    ["Current plan", "Pro Monthly"],
    ["Price", `${monthly}/mo`],
    ["Pro Yearly", `${annual}/yr`],
    ["Per month", `About ${perMonth}`],
  ];
  if (figures.savingCents > 0) {
    facts.push([
      "Saving",
      `${formatUsd(figures.savingCents)}/yr (${figures.savingPercent}% off)`,
    ]);
  }

  if (input.stage === "day14") {
    return {
      subject:
        figures.savingPercent > 0
          ? `Same Pro, ${figures.savingPercent}% less: switch to Pro Yearly`
          : "Same Pro, billed yearly: switch to Pro Yearly",
      preheader: `Pro Monthly is ${monthly}/mo. Pro Yearly is ${annual}/yr, about ${perMonth}/mo.`,
      heading: "Same Pro. Better billing.",
      intro: `You're on Pro Monthly (${monthly}/mo). ${switchLine}`,
      facts,
      body: "Your account, dashboards and alert rules stay exactly as they are - only the billing period changes.",
      button: "Switch to Pro Yearly",
      note: "You can keep monthly billing: nothing changes unless you switch.",
    };
  }
  return {
    subject:
      figures.savingPercent > 0
        ? `Your Pro Monthly renews soon - save ${figures.savingPercent}% with Pro Yearly`
        : "Your Pro Monthly renews soon - switch to Pro Yearly",
    preheader: `Your next monthly charge is close. Pro Yearly is ${annual}/yr, about ${perMonth}/mo.`,
    heading: "Your next Pro charge is coming up",
    intro: `You're still on Pro Monthly (${monthly}/mo). ${switchLine}`,
    facts,
    body: "Switching keeps your current access and credits the unused days of this month, so you only pay the difference.",
    button: "Switch to Pro Yearly",
    note: "This is the last nudge about billing for this subscription.",
  };
}

export function buildMonthlySwitchNudgeEmail(input: MonthlySwitchNudgeInput): {
  subject: string;
  preheader: string;
  html: string;
  text: string;
} {
  const copy = nudgeCopy(input);
  const reason = "You're receiving this because you have an active World Monitor Pro Monthly subscription.";
  const unsubscribeLabel = input.unsubscribeUrl
    ? "Unsubscribe from World Monitor product emails"
    : "Email support to unsubscribe from product emails";
  const unsubscribeHref = input.unsubscribeUrl ?? UNSUBSCRIBE_MAILTO;

  const factsHtml = emailFacts(
    copy.facts
      .map(([label, value]) => emailFactRow(label, escapeEmailHtml(value)))
      .join(""),
  );
  const bodyHtml = [
    emailHeading(copy.heading, escapeEmailHtml(copy.intro)),
    emailCard(factsHtml),
    emailParagraph(escapeEmailHtml(copy.body)),
    emailButton(input.ctaUrl, copy.button),
    emailNote(escapeEmailHtml(copy.note)),
  ].join("\n      ");

  const html = emailFrame({
    preheader: copy.preheader,
    kicker: "Billing",
    bodyHtml,
    footerNote: `${escapeEmailHtml(reason)}<br /><a href="${escapeEmailHtml(unsubscribeHref)}" style="color: #666; text-decoration: underline;">${escapeEmailHtml(unsubscribeLabel)}</a>`,
  });

  const text = [
    copy.heading,
    "",
    copy.intro,
    "",
    ...copy.facts.map(([label, value]) => `${label}: ${value}`),
    "",
    copy.body,
    `${copy.button}: ${input.ctaUrl}`,
    "",
    copy.note,
    "",
    reason,
    input.unsubscribeUrl
      ? `${unsubscribeLabel}: ${input.unsubscribeUrl}`
      : `To unsubscribe from product emails, write to ${SUPPORT_EMAIL}.`,
  ].join("\n");

  return { subject: copy.subject, preheader: copy.preheader, html, text };
}
