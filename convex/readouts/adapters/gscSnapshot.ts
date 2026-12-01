import type { AdapterResult } from "../types";
import { addUtcDays } from "../types";
import {
  type FetchLike,
  errorAdapterResult,
  okAdapterResult,
  toAdapterError,
} from "./index";

export const DEFAULT_RAW_REPO_BASE =
  "https://raw.githubusercontent.com/koala73/worldmonitor/main";
const GSC_UA = "worldmonitor-convex/1.0 (readout-gsc-snapshot)";

export type RepoFileResult<T = Record<string, unknown>> =
  | { state: "ok"; data: T }
  | { state: "missing"; reason: string }
  | { state: "unavailable"; reason: string };

export interface SeoSnapshotsBundle {
  snapshotDate: string;
  previousDate: string;
  freezeDate: string;
  gsc: RepoFileResult;
  answerrank: RepoFileResult;
  answerrankPrevious: RepoFileResult;
  umami: RepoFileResult;
  freeze: RepoFileResult;
}

/**
 * Returns the most recent Tuesday (UTC) on or before `now`.
 */
export function snapshotTuesdayFor(now: number): string {
  const d = new Date(now);
  const utcDay = d.getUTCDay(); // Sun=0, Mon=1, Tue=2 ...
  const daysSinceTuesday = (utcDay - 2 + 7) % 7;
  const tuesdayMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - daysSinceTuesday);
  return new Date(tuesdayMs).toISOString().slice(0, 10);
}

async function fetchRepoJson(
  url: string,
  label: string,
  deadlineMs: number,
  fetchImpl?: FetchLike,
): Promise<RepoFileResult> {
  const effectiveFetch =
    fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  for (let attempt = 0; attempt <= 1; attempt++) {
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) {
      return { state: "unavailable", reason: "time budget exceeded" };
    }
    const timeoutMs = Math.max(50, Math.min(20_000, remaining));
    let res: Response;
    try {
      res = await effectiveFetch(url, {
        headers: { "User-Agent": GSC_UA },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (attempt === 0 && deadlineMs - Date.now() > 100) continue;
      const errName = err instanceof Error ? err.name : "Error";
      return { state: "unavailable", reason: `fetch failed (${errName})` };
    }

    if (res.status === 404) {
      try {
        await res.body?.cancel();
      } catch {
        // ignore
      }
      return { state: "missing", reason: "not on main" };
    }

    if (res.status >= 400 && res.status < 500) {
      try {
        await res.body?.cancel();
      } catch {
        // ignore
      }
      return { state: "unavailable", reason: `HTTP ${res.status}` };
    }

    if (!res.ok) {
      try {
        await res.body?.cancel();
      } catch {
        // ignore
      }
      if (attempt === 0 && deadlineMs - Date.now() > 100) continue;
      return { state: "unavailable", reason: `HTTP ${res.status}` };
    }

    let rawText: string;
    try {
      rawText = await res.text();
    } catch (err) {
      if (attempt === 0 && deadlineMs - Date.now() > 100) continue;
      const errName = err instanceof Error ? err.name : "Error";
      return { state: "unavailable", reason: `body read failed (${errName})` };
    }

    try {
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { state: "unavailable", reason: "not a JSON object" };
      }
      return { state: "ok", data: parsed as Record<string, unknown> };
    } catch {
      return { state: "unavailable", reason: "invalid JSON" };
    }
  }
  return { state: "unavailable", reason: `${label} failed` };
}

/**
 * Fetches the 5 committed SEO/AI-visibility JSON snapshots from `main` in
 * parallel. Individual missing/unavailable files are captured inside the bundle
 * (rather than throwing) so the SEO evaluator can distinguish red alerts (missing
 * GSC or weekly freeze) from amber incomplete warnings (missing AnswerRank/Umami).
 */
export async function fetchSeoSnapshots(params: {
  snapshotDate?: string;
  rawBaseUrl?: string;
  fetchImpl?: FetchLike;
  budgetMs?: number;
  now?: number;
}): Promise<AdapterResult<SeoSnapshotsBundle>> {
  const now = params.now ?? Date.now();
  const snapshotDate = params.snapshotDate ?? snapshotTuesdayFor(now);
  const previousDate = addUtcDays(snapshotDate, -7);
  const freezeDate = addUtcDays(snapshotDate, -1);
  const base = (params.rawBaseUrl ?? DEFAULT_RAW_REPO_BASE).replace(/\/+$/, "");
  const deadlineMs = Date.now() + (params.budgetMs ?? 45_000);

  try {
    const [gsc, answerrank, answerrankPrevious, umami, freeze] = await Promise.all([
      fetchRepoJson(`${base}/docs/research/seo-ai-visibility/gsc/${snapshotDate}.json`, "gsc", deadlineMs, params.fetchImpl),
      fetchRepoJson(`${base}/docs/research/seo-ai-visibility/answerrank/${snapshotDate}.json`, "answerrank", deadlineMs, params.fetchImpl),
      fetchRepoJson(`${base}/docs/research/seo-ai-visibility/answerrank/${previousDate}.json`, "answerrank-prev", deadlineMs, params.fetchImpl),
      fetchRepoJson(`${base}/docs/research/seo-ai-visibility/umami/${snapshotDate}.json`, "umami", deadlineMs, params.fetchImpl),
      fetchRepoJson(`${base}/docs/snapshots/crawlable-live-pulse-${freezeDate}.json`, "freeze", deadlineMs, params.fetchImpl),
    ]);

    const allUnavailable = [gsc, answerrank, umami, freeze].every((r) => r.state === "unavailable");
    if (allUnavailable) {
      const reason = gsc.state === "unavailable" ? gsc.reason : "unavailable";
      return errorAdapterResult("gsc-snapshot", {
        code: "upstream_unavailable",
        message: `gsc-snapshot: all GitHub raw fetches failed (${reason})`,
        retryable: true,
      });
    }

    const notes: string[] = [];
    if (gsc.state !== "ok") notes.push(`gsc ${gsc.state}: ${gsc.reason}`);
    if (answerrank.state !== "ok") notes.push(`answerrank ${answerrank.state}: ${answerrank.reason}`);
    if (umami.state !== "ok") notes.push(`umami ${umami.state}: ${umami.reason}`);
    if (freeze.state !== "ok") notes.push(`freeze ${freeze.state}: ${freeze.reason}`);

    const snapMs = Date.parse(`${snapshotDate}T09:00:00Z`);
    const ageMs = Math.max(0, now - snapMs);

    return okAdapterResult(
      "gsc-snapshot",
      {
        snapshotDate,
        previousDate,
        freezeDate,
        gsc,
        answerrank,
        answerrankPrevious,
        umami,
        freeze,
      },
      {
        complete: gsc.state === "ok" && answerrank.state === "ok" && umami.state === "ok" && freeze.state === "ok",
        partial: notes.length > 0,
        truncated: false,
        slicesRead: [gsc, answerrank, answerrankPrevious, umami, freeze].filter((r) => r.state === "ok").length,
        slicesTotal: 5,
        notes,
      },
      {
        asOfMs: Number.isFinite(snapMs) ? snapMs : now,
        ageMs: Number.isFinite(ageMs) ? ageMs : 0,
        stale: ageMs > 9 * 24 * 60 * 60 * 1000,
      },
    );
  } catch (err) {
    return errorAdapterResult("gsc-snapshot", toAdapterError(err, "gsc-snapshot"));
  }
}
