import {
  EMAIL_ACCENT,
  EMAIL_AMBER,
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
import { formatUsd } from "../payments/checkoutRecoveryEmailCopy";

export const LIFECYCLE_STAGES = ["s0", "s1", "s2", "s3", "s4"] as const;
export type LifecycleStage = (typeof LIFECYCLE_STAGES)[number];

const APP_ORIGIN = "https://www.worldmonitor.app";
const SUPPORT_EMAIL = "support@worldmonitor.app";
const UNSUBSCRIBE_MAILTO = `mailto:${SUPPORT_EMAIL}?subject=Unsubscribe%20from%20product%20emails`;

export type LifecycleEmailInput =
  | { stage: "s0"; unsubscribeUrl: string | null }
  | { stage: "s1"; trialEligible?: boolean; sampleBrief?: boolean; unsubscribeUrl: string | null }
  | {
      stage: "s2";
      proMonthlyPriceCents: number;
      promoPriceCents?: number;
      trialEndsAt?: number;
      unsubscribeUrl: string | null;
    }
  | {
      stage: "s3";
      proMonthlyPriceCents: number;
      unsubscribeUrl: string | null;
    }
  | {
      stage: "s4";
      countryCode: string;
      countryName: string;
      eventCount: number;
      eventCountCapped?: boolean;
      highlights: readonly string[];
      unsubscribeUrl: string | null;
    };

const UTC_MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
] as const;

function formatUtcDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCDate()} ${UTC_MONTHS[d.getUTCMonth()]!} ${d.getUTCFullYear()}`;
}

export type BuiltLifecycleEmail = {
  stage: LifecycleStage;
  subject: string;
  preheader: string;
  ctaUrl: string;
  html: string;
  text: string;
};

function lifecycleUrl(path: string, stage: LifecycleStage, extraParams?: Record<string, string>): string {
  const params = new URLSearchParams(extraParams);
  params.set("utm_source", "email");
  params.set("utm_medium", "lifecycle");
  params.set("utm_campaign", "signup-lifecycle");
  params.set("utm_content", stage);
  return `${APP_ORIGIN}${path}?${params.toString()}`;
}

type StageCopy = {
  kicker: string;
  accent?: string;
  subject: string;
  preheader: string;
  heading: string;
  intro: string;
  cardLabel?: string;
  facts?: Array<[string, string]>;
  bullets?: readonly string[];
  cardNote?: string;
  body: string;
  buttonLabel: string;
  ctaUrl: string;
  secondaryLink?: { label: string; url: string };
  note: string;
};

function buildStageCopy(input: LifecycleEmailInput): StageCopy {
  switch (input.stage) {
    case "s0": {
      const ctaUrl = lifecycleUrl("/dashboard", "s0", { settings: "notifications" });
      const proUrl = lifecycleUrl("/pro", "s0");
      return {
        kicker: "Welcome",
        subject: "Your WorldMonitor account is ready — set up your country watch",
        preheader: "Follow up to 3 countries free with critical alerts, or unlock full Pro intelligence and daily AI briefs.",
        heading: "Your WorldMonitor account is live",
        intro: "Your free dashboard tracks live conflicts, markets, infrastructure, and country risk in one view.",
        cardLabel: "Free vs. Pro intelligence",
        facts: [
          ["Free account", "Live global map plus instant critical alerts for up to 3 followed countries"],
          ["Pro plan", "Daily AI intelligence briefs, WM Analyst, Slack/Telegram/Discord/webhook alerts, and all Pro layers"],
        ],
        body: "Choose up to 3 countries to watch and turn on free critical alerts in Notification Settings.",
        buttonLabel: "Set up your country watch",
        ctaUrl,
        secondaryLink: {
          label: "Explore Pro plans",
          url: proUrl,
        },
        note: "Your live map, country pages, and watched-country alerts stay open whenever you return.",
      };
    }

    case "s1": {
      const alertsUrl = lifecycleUrl("/dashboard", "s1", { settings: "notifications" });
      if (input.trialEligible === false) {
        return {
          kicker: "Country watch",
          subject: "Pick up to 3 countries to watch on WorldMonitor",
          preheader: "Get free critical alerts for the countries and flashpoints you follow.",
          heading: "Follow the countries you care about",
          intro: "WorldMonitor can send free real-time alerts when a critical event hits a country you watch.",
          cardLabel: "Free watched-country alerts",
          facts: [
            ["Coverage", "Up to 3 followed countries on your free account"],
            ["Delivery", "Instant email or browser push when critical events break"],
          ],
          body: "Open Notification Settings to choose your watched countries and alert channels.",
          buttonLabel: "Choose countries to watch",
          ctaUrl: alertsUrl,
          note: "You can change or mute watched countries anytime in Notification Settings.",
        };
      }
      const ctaUrl = lifecycleUrl("/dashboard", "s1", { action: "start-digest-trial" });
      if (input.sampleBrief) {
        return {
          kicker: "Pro Daily Brief",
          subject: "Inside a Pro brief | Why delays outlasted the Suez blockage",
          preheader: "A sample from the Suez Canal blockage. Try 7 morning briefs free, no card needed.",
          heading: "The canal reopened. When would cargo arrive?",
          intro: "Here’s a sample morning brief from the day the Suez Canal reopened.",
          cardLabel: "Historical example",
          bullets: [
            "29 March 2021 — Crews freed the Ever Given after six days. Hundreds of ships were waiting to pass through Suez.",
            "Ships that normally arrive days apart could reach European ports together, moving the queue to the docks.",
            "Watch Rotterdam. If ships wait longer for a berth as the canal clears, expect delivery delays to continue.",
          ],
          body: "Get a morning brief on global events and the countries you follow. Confirm on your dashboard. No card required. The trial stops after 7 days.",
          buttonLabel: "Start 7-day free trial",
          ctaUrl,
          secondaryLink: { label: "Or set up free critical country alerts", url: alertsUrl },
          note: "You can change your email preferences in Notification Settings.",
        };
      }
      return {
        kicker: "7-day Pro brief trial",
        subject: "Still exploring WorldMonitor? Try the daily Pro brief free for 7 days",
        preheader: "No card needed. Daily AI briefs synthesized across global events and your watched countries.",
        heading: "Try the daily Pro intelligence brief for 7 days",
        intro: "If you have not set up a daily watch yet, sample our morning Pro AI intelligence brief free for 7 days.",
        cardLabel: "7-day Pro digest trial",
        facts: [
          ["Included", "Daily AI intelligence brief emailed every morning for 7 days"],
          ["Billing", "No card required; stops automatically after day 7"],
        ],
        body: "Open the dashboard below to confirm and start your 7-day digest trial.",
        buttonLabel: "Start 7-day free trial",
        ctaUrl,
        secondaryLink: {
          label: "Or set up free critical country alerts",
          url: alertsUrl,
        },
        note: "Prefer real-time alerts only? Follow up to 3 countries free anytime in Notification Settings.",
      };
    }

    case "s2": {
      const ctaUrl = lifecycleUrl("/pro", "s2");
      const priceText =
        input.promoPriceCents !== undefined
          ? `${formatUsd(input.promoPriceCents)} first month, then ${formatUsd(input.proMonthlyPriceCents)}/month`
          : `${formatUsd(input.proMonthlyPriceCents)} a month`;
      const endDate =
        input.trialEndsAt !== undefined ? formatUtcDate(input.trialEndsAt) : null;
      const subjectPrice =
        input.promoPriceCents !== undefined
          ? `${formatUsd(input.promoPriceCents)} for your first month`
          : `${formatUsd(input.proMonthlyPriceCents)}/mo to keep it`;
      return {
        kicker: "Trial day 6 of 7",
        accent: EMAIL_AMBER,
        subject: `Your Pro digest trial ends ${endDate ? `on ${endDate}` : "in under two days"} (${subjectPrice})`,
        preheader: `Day 6 of your 7-day digest trial${endDate ? ` (ends ${endDate} UTC)` : ""}. Upgrade to Pro at ${priceText} to keep daily briefs running.`,
        heading: endDate ? `Your digest trial ends on ${endDate}` : "Your digest trial wraps up soon",
        intro: `You are on day 6 of your 7-day Pro digest trial${endDate ? `, which ends on ${endDate} (UTC)` : ""}. Once day 7 finishes, daily AI briefs pause automatically and you will not be charged.`,
        cardLabel: "Keep daily briefs with Pro",
        facts: [
          ...(endDate ? ([["Trial ends", `${endDate} (UTC)`]] as [string, string][]) : []),
          ["Pro Monthly", priceText],
          ["What continues", "Daily, twice-daily, and weekly AI briefs plus full Pro dashboard access"],
        ],
        cardNote: "Your country may add tax at checkout.",
        body: `Upgrade before ${endDate ?? "day 7 finishes"} if you want your morning brief to continue without interruption.`,
        buttonLabel: "Keep the digest",
        ctaUrl,
        note: "If you do not upgrade, your free live map, country pages, and free critical alerts keep working.",
      };
    }

    case "s3": {
      const ctaUrl = lifecycleUrl("/pro", "s3");
      const freeAlertsUrl = lifecycleUrl("/dashboard", "s3", { settings: "notifications" });
      return {
        kicker: "Trial ended",
        subject: "Your 7-day digest trial has ended — here is what stays free",
        preheader: "Daily AI briefs have stopped. Upgrade to Pro anytime, or keep using free country alerts.",
        heading: "Your daily digest trial has stopped",
        intro: "Your 7-day Pro digest trial finished and daily AI briefs are now paused. Nothing was billed.",
        cardLabel: "What stays open on your free account",
        facts: [
          ["Live dashboard", "Global map, live feeds, and country intelligence pages"],
          ["Free alerts", "Critical real-time alerts for up to 3 followed countries"],
          ["Pro upgrade", `${formatUsd(input.proMonthlyPriceCents)}/month restores daily AI digests and full Pro tools`],
        ],
        body: "Upgrade to Pro to resume daily briefs, or keep your free real-time country alerts active.",
        buttonLabel: "Upgrade to Pro",
        ctaUrl,
        secondaryLink: {
          label: "Keep free alerts in Notification Settings",
          url: freeAlertsUrl,
        },
        note: "Reply to this email if you had any feedback on the digest during your trial.",
      };
    }

    case "s4": {
      const code = input.countryCode.toUpperCase();
      const ctaUrl = lifecycleUrl("/dashboard", "s4", { country: code });
      const countLabel = input.eventCountCapped
        ? `${input.eventCount}+`
        : String(input.eventCount);
      const noun = !input.eventCountCapped && input.eventCount === 1
        ? "development"
        : "developments";
      const safeHighlights = input.highlights
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
        .slice(0, 3);
      return {
        kicker: input.countryName,
        subject: `${countLabel} new ${noun} in ${input.countryName} over the past 7 days`,
        preheader: safeHighlights[0] ?? `Recent activity recorded in ${input.countryName} on WorldMonitor.`,
        heading: `What changed in ${input.countryName}`,
        intro: `WorldMonitor logged ${countLabel} ${noun} in ${input.countryName} over the past week while you were away.`,
        cardLabel: `Recent ${input.countryName} activity`,
        bullets: safeHighlights,
        body: `Open the ${input.countryName} view on WorldMonitor to review the full timeline, map layers, and source links.`,
        buttonLabel: "Open the country page",
        ctaUrl,
        note: `You are seeing ${input.countryName} because it is on your followed-countries watchlist.`,
      };
    }
  }
}

export function buildLifecycleEmail(input: LifecycleEmailInput): BuiltLifecycleEmail {
  const copy = buildStageCopy(input);
  const reason = "You received this email because you created a WorldMonitor account.";
  const unsubscribeLabel = input.unsubscribeUrl
    ? "Unsubscribe from WorldMonitor product emails"
    : "Email support to unsubscribe from product emails";
  const unsubscribeHref = input.unsubscribeUrl ?? UNSUBSCRIBE_MAILTO;

  const cardParts: string[] = [];
  if (copy.facts && copy.facts.length > 0) {
    cardParts.push(
      emailFacts(
        copy.facts
          .map(([label, value]) => emailFactRow(label, escapeEmailHtml(value)))
          .join(""),
      ),
    );
  }
  if (copy.bullets && copy.bullets.length > 0) {
    const items = copy.bullets
      .map(
        (bullet) =>
          `<li style="margin: 0 0 6px; font-size: 13px; color: #d4d4d4; line-height: 1.45;">${escapeEmailHtml(bullet)}</li>`,
      )
      .join("");
    cardParts.push(`<ul style="margin: 0; padding-left: 18px;">${items}</ul>`);
  }
  if (copy.cardNote) {
    cardParts.push(emailNote(escapeEmailHtml(copy.cardNote)));
  }

  const secondaryHtml = copy.secondaryLink
    ? emailNote(
        `<a href="${escapeEmailHtml(copy.secondaryLink.url)}" style="color: ${EMAIL_ACCENT}; text-decoration: underline;">${escapeEmailHtml(copy.secondaryLink.label)}</a>`,
      )
    : "";

  const bodyHtml = [
    emailHeading(copy.heading, escapeEmailHtml(copy.intro)),
    cardParts.length > 0
      ? emailCard(cardParts.join(""), { label: copy.cardLabel, color: copy.accent ?? EMAIL_ACCENT })
      : "",
    emailParagraph(escapeEmailHtml(copy.body)),
    emailButton(copy.ctaUrl, copy.buttonLabel, copy.accent ?? EMAIL_ACCENT),
    secondaryHtml,
    emailNote(escapeEmailHtml(copy.note)),
  ]
    .filter(Boolean)
    .join("\n      ");

  const html = emailFrame({
    preheader: copy.preheader,
    kicker: copy.kicker,
    accent: copy.accent ?? EMAIL_ACCENT,
    bodyHtml,
    footerNote: `${escapeEmailHtml(reason)}<br /><a href="${escapeEmailHtml(unsubscribeHref)}" style="color: #666; text-decoration: underline;">${escapeEmailHtml(unsubscribeLabel)}</a>`,
  });

  const textLines: string[] = [
    copy.heading,
    "",
    copy.intro,
    "",
    ...(copy.facts ? copy.facts.map(([label, value]) => `${label}: ${value}`) : []),
    ...(copy.bullets ? copy.bullets.map((bullet) => `- ${bullet}`) : []),
    ...(copy.cardNote ? [copy.cardNote] : []),
    "",
    copy.body,
    `${copy.buttonLabel}: ${copy.ctaUrl}`,
    ...(copy.secondaryLink ? [`${copy.secondaryLink.label}: ${copy.secondaryLink.url}`] : []),
    "",
    copy.note,
    "",
    reason,
    input.unsubscribeUrl
      ? `${unsubscribeLabel}: ${input.unsubscribeUrl}`
      : `To unsubscribe from product emails, write to ${SUPPORT_EMAIL}.`,
  ];

  return {
    stage: input.stage,
    subject: copy.subject,
    preheader: copy.preheader,
    ctaUrl: copy.ctaUrl,
    html,
    text: textLines.join("\n"),
  };
}

function normalizeWords(raw: string): string[] {
  return raw
    .replace(/<[^>]*>/g, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

function threeWordShingles(strings: readonly string[]): Set<string> {
  const shingles = new Set<string>();
  for (const str of strings) {
    const words = normalizeWords(str);
    for (let i = 0; i + 2 < words.length; i += 1) {
      shingles.add(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
    }
  }
  return shingles;
}

/**
 * Detects any normalized, case-insensitive 3-word phrase shared between our
 * lifecycle copy and a list of competitor strings.
 */
export function findThreeWordOverlaps(
  copyStrings: readonly string[],
  rivalStrings: readonly string[],
): string[] {
  const ours = threeWordShingles(copyStrings);
  const theirs = threeWordShingles(rivalStrings);
  const overlaps: string[] = [];
  for (const shingle of ours) {
    if (theirs.has(shingle)) overlaps.push(shingle);
  }
  overlaps.sort();
  return overlaps;
}

/** Extracts subject, preheader, and plain-text copy strings across lifecycle inputs for overlap auditing. */
export function collectLifecycleCopyStrings(inputs: readonly LifecycleEmailInput[]): string[] {
  const out: string[] = [];
  for (const input of inputs) {
    const built = buildLifecycleEmail(input);
    out.push(built.subject, built.preheader, built.text);
  }
  return out;
}
