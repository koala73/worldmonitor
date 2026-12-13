import {
  EMAIL_ACCENT,
  EMAIL_AMBER,
  EMAIL_RED,
  emailCard,
  emailFactRow,
  emailFacts,
  emailFrame,
  emailHeading,
  emailNote,
  escapeEmailHtml,
} from "../../shared/email-frame";
import { normalizeFeedText } from "./adapters/index";
import {
  type DetailSlot,
  type DigestActiveRow,
  type DigestDetailSection,
  type DigestFinalItem,
  type DigestNeedsYouItem,
  type DigestRenderedData,
  type ImmediateAlertTrigger,
  READOUT_DIGEST_SCHEDULE,
  type ReadoutVerdict,
  type SlotAccent,
  type SpecSchedule,
} from "./types";

const ACCENT_HEX: Record<SlotAccent, string> = {
  green: EMAIL_ACCENT,
  amber: EMAIL_AMBER,
  red: EMAIL_RED,
};

const VERDICT_COLOR: Record<ReadoutVerdict | "AWAITING", string> = {
  PASS: EMAIL_ACCENT,
  KILL: EMAIL_RED,
  BROKEN: EMAIL_RED,
  INCONCLUSIVE: EMAIL_AMBER,
  AWAITING: "#888",
};

const TH =
  "padding: 0 8px 8px 0; text-align: left; font-size: 10px; color: #666; text-transform: uppercase; letter-spacing: 1.2px; border-bottom: 1px solid #222;";
const THR = TH.replace("text-align: left", "text-align: right");
const TD =
  "padding: 7px 8px 7px 0; font-size: 12px; color: #ccc; border-bottom: 1px solid #1a1a1a; vertical-align: top;";
const TDR = `${TD} text-align: right; font-variant-numeric: tabular-nums;`;

function clean(value: string): string {
  return normalizeFeedText(value);
}

/** Rejects non-https: URLs so untrusted specs/data can never inject javascript:/data: links. */
export function sanitizeHttpsUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function fmtUtcTime(ms: number | null): string {
  if (ms === null) return "never";
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function fmtTitleWithIssue(title: string, issue: number | null): string {
  const cleaned = clean(title);
  if (!issue || cleaned.includes(`#${issue}`)) return cleaned;
  return `${cleaned} (#${issue})`;
}

function formatScheduleLine(schedule: SpecSchedule): string {
  const parts = [`Readout: ${clean(schedule.readout)}`, `Upstream: ${clean(schedule.upstream)}`];
  if (schedule.settlement) parts.push(`Settle: ${clean(schedule.settlement)}`);
  return parts.join(" · ");
}

/**
 * Builds the deterministic daily digest subject from verdict and action counts.
 * Never embeds untrusted external headlines in the subject line.
 */
export function buildDigestSubject(date: string, counts: DigestRenderedData["counts"]): string {
  const hasRed = counts.broken > 0 || counts.guardrailAlerts > 0 || counts.kill > 0;
  const prefix = hasRed ? "[WM] [ALERT]" : "[WM]";

  const parts: string[] = [];
  if (counts.readyToClose > 0) parts.push(`${counts.readyToClose} ready to close`);
  if (counts.kill > 0) parts.push(`${counts.kill} KILL`);
  if (counts.broken > 0) parts.push(`${counts.broken} BROKEN`);
  if (counts.guardrailAlerts > 0) {
    parts.push(`${counts.guardrailAlerts} guardrail ${counts.guardrailAlerts === 1 ? "breach" : "breaches"}`);
  }
  if (counts.inconclusiveAction > 0) parts.push(`${counts.inconclusiveAction} inconclusive`);
  if (counts.running > 0) parts.push(`${counts.running} running`);

  const summary = parts.length > 0 ? parts.join(", ") : "all clear";
  return `${prefix} Daily readout ${date}: ${summary}`;
}

function renderSlotHtml(slot: DetailSlot): string {
  switch (slot.kind) {
    case "alert_card": {
      const color = slot.severity === "red" ? EMAIL_RED : EMAIL_AMBER;
      const textColor = slot.severity === "red" ? "#fca5a5" : "#fde68a";
      const body = slot.lines
        .map((line) => escapeEmailHtml(clean(line)))
        .filter(Boolean)
        .join("<br>");
      return emailCard(
        `<div style="font-size: 13px; color: ${textColor}; line-height: 1.5;">${body}</div>`,
        { label: clean(slot.label), color },
      );
    }

    case "facts": {
      const rowsHtml = slot.rows
        .map((r) => emailFactRow(clean(r.label), escapeEmailHtml(clean(r.value))))
        .join("");
      const noteHtml = slot.note ? emailNote(escapeEmailHtml(clean(slot.note))) : "";
      return emailCard(`${emailFacts(rowsHtml)}${noteHtml}`, {
        label: clean(slot.title),
        color: ACCENT_HEX[slot.accent ?? "green"],
      });
    }

    case "table": {
      const headerHtml = slot.headers
        .map((h, i) => `<th style="${i === 0 ? TH : THR}">${escapeEmailHtml(clean(h))}</th>`)
        .join("");
      const bodyHtml = slot.rows
        .map(
          (row) =>
            `<tr>${row
              .map((cell, i) => `<td style="${i === 0 ? TD : TDR}">${escapeEmailHtml(clean(cell))}</td>`)
              .join("")}</tr>`,
        )
        .join("\n");
      const tableHtml = `<div style="overflow-x: auto; -webkit-overflow-scrolling: touch;"><table cellpadding="0" cellspacing="0" border="0" width="100%" role="presentation"><tr>${headerHtml}</tr>${bodyHtml}</table></div>`;
      const noteHtml = slot.note ? emailNote(escapeEmailHtml(clean(slot.note))) : "";
      return emailCard(`${tableHtml}${noteHtml}`, {
        label: clean(slot.title),
        color: ACCENT_HEX[slot.accent ?? "green"],
      });
    }

    case "list": {
      const itemsHtml = slot.items
        .map(
          (item) =>
            `<div style="padding: 7px 0; border-bottom: 1px solid #1a1a1a;">` +
            `<div style="font-size: 13px; color: #e0e0e0; line-height: 1.4;">${escapeEmailHtml(clean(item.headline))}</div>` +
            `<div style="font-size: 11px; color: #777; margin-top: 2px;">${escapeEmailHtml(clean(item.meta))}</div>` +
            `</div>`,
        )
        .join("");
      const noteHtml = slot.note ? emailNote(escapeEmailHtml(clean(slot.note))) : "";
      return emailCard(`${itemsHtml || emailNote("None")}${noteHtml}`, {
        label: clean(slot.title),
        color: ACCENT_HEX[slot.accent ?? "green"],
      });
    }

    case "links": {
      const safeLinks = slot.links
        .map((link) => {
          const safeHref = sanitizeHttpsUrl(link.href);
          if (!safeHref) return null;
          return `<a href="${escapeEmailHtml(safeHref)}" style="color: ${EMAIL_ACCENT}; text-decoration: none;">${escapeEmailHtml(clean(link.label))}</a>`;
        })
        .filter((x): x is string => x !== null);
      if (safeLinks.length === 0) return "";
      const noteHtml = slot.note ? emailNote(escapeEmailHtml(clean(slot.note))) : "";
      return emailCard(
        `<div style="font-size: 13px; line-height: 1.7;">${safeLinks.join(" &middot; ")}</div>${noteHtml}`,
        { label: clean(slot.title), color: EMAIL_ACCENT },
      );
    }

    case "note": {
      const linesHtml = slot.lines
        .map((line) => `<div style="font-size: 12px; color: #888; line-height: 1.5; margin-bottom: 4px;">&bull; ${escapeEmailHtml(clean(line))}</div>`)
        .join("");
      return emailCard(linesHtml, {
        label: slot.title ? clean(slot.title) : "Notes",
        color: ACCENT_HEX[slot.accent ?? "amber"],
      });
    }
  }
}

function renderSlotText(slot: DetailSlot): string {
  switch (slot.kind) {
    case "alert_card":
      return `[${slot.severity.toUpperCase()}: ${clean(slot.label)}]\n${slot.lines.map((l) => `  - ${clean(l)}`).join("\n")}`;

    case "facts": {
      const lines = [
        `${clean(slot.title)}:`,
        ...slot.rows.map((r) => `  ${clean(r.label)}: ${clean(r.value)}`),
      ];
      if (slot.note) lines.push(`  Note: ${clean(slot.note)}`);
      return lines.join("\n");
    }

    case "table": {
      const lines = [
        `${clean(slot.title)}:`,
        `  ${slot.headers.map(clean).join(" | ")}`,
        ...slot.rows.map((row) => `  ${row.map(clean).join(" | ")}`),
      ];
      if (slot.note) lines.push(`  Note: ${clean(slot.note)}`);
      return lines.join("\n");
    }

    case "list": {
      const lines = [
        `${clean(slot.title)}:`,
        ...slot.items.map((item) => `  - ${clean(item.headline)} (${clean(item.meta)})`),
      ];
      if (slot.note) lines.push(`  Note: ${clean(slot.note)}`);
      return lines.join("\n");
    }

    case "links": {
      const safe = slot.links
        .map((link) => {
          const href = sanitizeHttpsUrl(link.href);
          return href ? `  - ${clean(link.label)}: ${href}` : null;
        })
        .filter((x): x is string => x !== null);
      if (safe.length === 0) return "";
      return [`${clean(slot.title)}:`, ...safe].join("\n");
    }

    case "note":
      return [
        `${slot.title ? clean(slot.title) : "Notes"}:`,
        ...slot.lines.map((l) => `  - ${clean(l)}`),
      ].join("\n");
  }
}

function renderNeedsYouHtml(items: DigestNeedsYouItem[]): string {
  if (items.length === 0) {
    return emailCard(
      `<div style="font-size: 13px; color: #86efac; line-height: 1.5;">Nothing needs your action today. All active experiments and monitors are clean.</div>`,
      { label: "Needs you", color: EMAIL_ACCENT },
    );
  }
  return items
    .map((item) => {
      const color = item.severity === "red" ? EMAIL_RED : EMAIL_AMBER;
      const headlineColor = item.severity === "red" ? "#fca5a5" : "#fde68a";
      const header = `${fmtTitleWithIssue(item.title, item.linkedIssue)} — ${item.verdict}${item.phase === "final" ? " (FINAL)" : ""}`;
      const actionLine = item.nextAction
        ? `<div style="font-size: 13px; color: #fff; font-weight: 700; margin-top: 6px;">Next: ${escapeEmailHtml(clean(item.nextAction))}</div>`
        : "";
      return emailCard(
        `<div style="font-size: 14px; font-weight: 700; color: ${headlineColor}; line-height: 1.4;">${escapeEmailHtml(header)}</div>` +
          `<div style="font-size: 13px; color: #ccc; line-height: 1.45; margin-top: 4px;">${escapeEmailHtml(clean(item.cause))}</div>` +
          actionLine,
        { label: `Needs you · ${clean(item.label)}`, color },
      );
    })
    .join("\n");
}

function renderActiveTableHtml(rows: DigestActiveRow[]): string {
  if (rows.length === 0) {
    return emailCard(`<div style="font-size: 13px; color: #888;">No active specs today.</div>`, {
      label: "Active specs",
      color: EMAIL_ACCENT,
    });
  }
  const body = rows
    .map((row) => {
      const vColor = VERDICT_COLOR[row.verdict];
      const titleLine = `<strong style="color: #fff;">${escapeEmailHtml(fmtTitleWithIssue(row.title, row.linkedIssue))}</strong>`;
      const cadenceLabel = row.schedule ? clean(row.schedule.readout) : row.cadence;
      const subLine =
        row.cadence === "weekly" && row.nextDueDate
          ? `<div style="font-size: 11px; color: #777; margin-top: 2px;">${escapeEmailHtml(cadenceLabel)} · evaluated ${escapeEmailHtml(fmtUtcTime(row.lastEvaluatedAt))} · next due ${escapeEmailHtml(row.nextDueDate)}</div>`
          : `<div style="font-size: 11px; color: #777; margin-top: 2px;">${escapeEmailHtml(cadenceLabel)} · evaluated ${escapeEmailHtml(fmtUtcTime(row.lastEvaluatedAt))}</div>`;
      const awaitingUpstreamLine =
        row.verdict === "AWAITING" && row.schedule?.upstream
          ? `<div style="font-size: 11px; color: #666; margin-top: 2px;">upstream: ${escapeEmailHtml(clean(row.schedule.upstream))}</div>`
          : "";
      const metricLine =
        `<div>${escapeEmailHtml(clean(row.primaryValue))}</div>` +
        `<div style="font-size: 11px; color: #777; margin-top: 2px;">${escapeEmailHtml(clean(row.vsPassKill))}</div>`;
      return (
        `<tr>` +
        `<td style="${TD}">${titleLine}${subLine}${awaitingUpstreamLine}</td>` +
        `<td style="${TDR}"><span style="color: ${vColor}; font-weight: 700;">${row.verdict}</span></td>` +
        `<td style="${TD}">${metricLine}</td>` +
        `<td style="${TDR}">${escapeEmailHtml(clean(row.windowProgress))}</td>` +
        `<td style="${TDR}">${escapeEmailHtml(clean(row.changeSinceYesterday))}</td>` +
        `</tr>`
      );
    })
    .join("\n");

  const tableHtml =
    `<div style="overflow-x: auto; -webkit-overflow-scrolling: touch;"><table cellpadding="0" cellspacing="0" border="0" width="100%" role="presentation">` +
    `<tr><th style="${TH}">Spec</th><th style="${THR}">Status</th><th style="${TH}">Primary vs lines</th><th style="${THR}">Window</th><th style="${THR}">vs Yesterday</th></tr>` +
    `${body}</table></div>`;

  return emailCard(tableHtml, { label: `Active specs (${rows.length})`, color: EMAIL_ACCENT });
}

function renderFinalReadoutsHtml(items: DigestFinalItem[]): string {
  if (items.length === 0) return "";
  const rows = items
    .map((item) => {
      const color = VERDICT_COLOR[item.verdict];
      return emailFactRow(
        fmtTitleWithIssue(item.title, item.linkedIssue),
        `<strong style="color: ${color};">${item.verdict}</strong> · ${escapeEmailHtml(clean(item.primaryValue))} (${escapeEmailHtml(clean(item.vsPassKill))})<br><span style="color: #fff;">Next: ${escapeEmailHtml(clean(item.nextAction))}</span>`,
      );
    })
    .join("");
  return emailCard(
    `${emailFacts(rows)}${emailNote("These experiments reached a final verdict today and will leave tomorrow's digest.")}`,
    { label: `Final readouts (${items.length})`, color: EMAIL_ACCENT },
  );
}

function fmtSectionPeriod(section: DigestDetailSection): string {
  const period = clean(section.period);
  return section.evaluatedAt === undefined ? period : `${period} · evaluated ${fmtUtcTime(section.evaluatedAt)}`;
}

function renderDetailSectionHtml(section: DigestDetailSection): string {
  const scheduleHtml = section.schedule
    ? `<div style="font-size: 11px; color: #888; margin-top: 4px; line-height: 1.4;">${escapeEmailHtml(formatScheduleLine(section.schedule))}</div>`
    : "";
  const header =
    `<div style="margin: 24px 0 10px; padding-bottom: 6px; border-bottom: 1px solid #222;">` +
    `<span style="font-size: 14px; font-weight: 700; color: #fff;">${escapeEmailHtml(fmtTitleWithIssue(section.title, section.linkedIssue))}</span> ` +
    `<span style="font-size: 11px; color: ${VERDICT_COLOR[section.verdict]}; font-weight: 700; margin-left: 6px;">${section.verdict}</span> ` +
    `<span style="font-size: 11px; color: #666; margin-left: 6px;">${escapeEmailHtml(fmtSectionPeriod(section))}</span>` +
    scheduleHtml +
    `</div>`;
  const slotsHtml = section.slots.map(renderSlotHtml).filter(Boolean).join("\n");
  return `${header}\n${slotsHtml}`;
}

/**
 * Renders the full daily readout digest into HTML (on `shared/email-frame.ts`)
 * and a mirrored plain-text email. Strictly generic — zero spec-ID branching.
 */
export function renderDailyDigestEmail(data: DigestRenderedData): {
  subject: string;
  html: string;
  text: string;
} {
  const subject = data.subject || buildDigestSubject(data.date, data.counts);
  const digestSchedule = clean(data.digestSchedule ?? READOUT_DIGEST_SCHEDULE.summary);
  const hasRed = data.needsYou.some((i) => i.severity === "red");
  const hasAmber = !hasRed && data.needsYou.some((i) => i.severity === "amber");
  const accent = hasRed ? EMAIL_RED : hasAmber ? EMAIL_AMBER : EMAIL_ACCENT;

  const preheader = `Daily readout ${data.date}: ${data.needsYou.length} needing attention, ${data.activeRows.length} active specs`;
  const intro = `Generated ${fmtUtcTime(data.generatedAt)} · ${digestSchedule} · ${data.activeRows.length} active · ${data.finalReadouts.length} final`;

  const bodyHtml = [
    emailHeading(`Daily readout — ${data.date}`, escapeEmailHtml(intro)),
    renderNeedsYouHtml(data.needsYou),
    renderActiveTableHtml(data.activeRows),
    renderFinalReadoutsHtml(data.finalReadouts),
    ...data.detailSections.map(renderDetailSectionHtml),
  ]
    .filter(Boolean)
    .join("\n");

  const html = emailFrame({
    preheader,
    kicker: "Daily readout",
    accent,
    bodyHtml,
    footerNote: "Automated WorldMonitor experiment & acceptance daily digest. Replies are not monitored.",
  });

  const textLines: string[] = [
    subject,
    `Generated: ${fmtUtcTime(data.generatedAt)}`,
    `Schedule: ${digestSchedule}`,
    "",
    "=== NEEDS YOU ===",
  ];
  if (data.needsYou.length === 0) {
    textLines.push("Nothing needs your action today.");
  } else {
    for (const item of data.needsYou) {
      textLines.push(
        `[${item.severity.toUpperCase()}] ${fmtTitleWithIssue(item.title, item.linkedIssue)} — ${item.verdict}${item.phase === "final" ? " (FINAL)" : ""}`,
      );
      textLines.push(`  Cause: ${clean(item.cause)}`);
      if (item.nextAction) textLines.push(`  Next: ${clean(item.nextAction)}`);
    }
  }

  textLines.push("", `=== ACTIVE SPECS (${data.activeRows.length}) ===`);
  for (const row of data.activeRows) {
    const cadenceLabel = row.schedule ? clean(row.schedule.readout) : row.cadence;
    const duePart =
      row.cadence === "weekly" && row.nextDueDate ? ` | next due ${row.nextDueDate}` : "";
    const awaitingUpstreamPart =
      row.verdict === "AWAITING" && row.schedule?.upstream
        ? ` | upstream: ${clean(row.schedule.upstream)}`
        : "";
    textLines.push(
      `- ${fmtTitleWithIssue(row.title, row.linkedIssue)} [${row.verdict}] | ${cadenceLabel} | ${clean(row.primaryValue)} (${clean(row.vsPassKill)}) | ${clean(row.windowProgress)} | vs yesterday: ${clean(row.changeSinceYesterday)} | evaluated ${fmtUtcTime(row.lastEvaluatedAt)}${duePart}${awaitingUpstreamPart}`,
    );
  }

  if (data.finalReadouts.length > 0) {
    textLines.push("", `=== FINAL READOUTS (${data.finalReadouts.length}) ===`);
    for (const item of data.finalReadouts) {
      textLines.push(
        `- ${fmtTitleWithIssue(item.title, item.linkedIssue)}: ${item.verdict} | ${clean(item.primaryValue)} | Next: ${clean(item.nextAction)}`,
      );
    }
  }

  for (const section of data.detailSections) {
    textLines.push(
      "",
      `=== ${fmtTitleWithIssue(section.title, section.linkedIssue)} [${section.verdict}] (${fmtSectionPeriod(section)}) ===`,
    );
    if (section.schedule) {
      textLines.push(`Schedule: ${formatScheduleLine(section.schedule)}`);
    }
    for (const slot of section.slots) {
      const rendered = renderSlotText(slot);
      if (rendered) textLines.push(rendered);
    }
  }

  return {
    subject,
    html,
    text: `${textLines.join("\n").trim()}\n`,
  };
}

/**
 * Renders an immediate `[WM] [ALERT]` email for a red guardrail breach or
 * zero-data outage. Always uses `EMAIL_RED` accent and notes that the event
 * will also appear in today's daily digest.
 */
export function renderImmediateAlertEmail(opts: {
  specTitle: string;
  linkedIssue: number | null;
  date: string;
  generatedAt: number;
  schedule?: SpecSchedule;
  trigger: ImmediateAlertTrigger;
}): { subject: string; html: string; text: string } {
  const subject = `[WM] [ALERT] ${clean(opts.trigger.subjectDetail)}`;
  const preheader = `${fmtTitleWithIssue(opts.specTitle, opts.linkedIssue)}: ${clean(opts.trigger.label)}`;
  const scheduleLine = opts.schedule ? formatScheduleLine(opts.schedule) : null;

  const bodyParts = [
    emailHeading(
      fmtTitleWithIssue(opts.specTitle, opts.linkedIssue),
      escapeEmailHtml(`Immediate red alert · ${fmtUtcTime(opts.generatedAt)}`),
    ),
    emailCard(
      `<div style="font-size: 13px; color: #fca5a5; line-height: 1.5;">${escapeEmailHtml(clean(opts.trigger.summary))}</div>` +
        (scheduleLine ? emailNote(`Schedule: ${escapeEmailHtml(scheduleLine)}`) : "") +
        emailNote("This event will also appear in today's daily readout digest."),
      { label: clean(opts.trigger.label), color: EMAIL_RED },
    ),
    ...(opts.trigger.detailSlots ?? []).map(renderSlotHtml).filter(Boolean),
  ];

  const html = emailFrame({
    preheader,
    kicker: "Ops alert",
    accent: EMAIL_RED,
    bodyHtml: bodyParts.join("\n"),
    footerNote: "Immediate red guardrail alert from WorldMonitor readout engine.",
  });

  const textLines = [
    subject,
    `Time: ${fmtUtcTime(opts.generatedAt)}`,
    `Spec: ${fmtTitleWithIssue(opts.specTitle, opts.linkedIssue)}`,
    `Alert: ${clean(opts.trigger.label)}`,
    ...(scheduleLine ? [`Schedule: ${scheduleLine}`] : []),
    "",
    clean(opts.trigger.summary),
    "This event will also appear in today's daily readout digest.",
  ];
  for (const slot of opts.trigger.detailSlots ?? []) {
    const rendered = renderSlotText(slot);
    if (rendered) textLines.push("", rendered);
  }

  return {
    subject,
    html,
    text: `${textLines.join("\n").trim()}\n`,
  };
}
