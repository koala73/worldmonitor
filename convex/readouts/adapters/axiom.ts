import type { AdapterResult } from "../types";
import { type FetchLike, errorAdapterResult, fetchJsonWithPolicy, okAdapterResult, toAdapterError } from "./index";

/**
 * Axiom's edge query endpoint, column-major `tabular` layout. `wm_api_usage`
 * lives in the us-east-1 edge deployment; another deployment rejects the query
 * with a region mismatch. The api.axiom.co `/v1/datasets/_apl` endpoint reaches
 * end of life on 2026-12-31 and is not used here.
 */
export const AXIOM_TABULAR_QUERY_URL = "https://us-east-1.aws.edge.axiom.co/v1/query/_apl?format=tabular";
const AXIOM_USER_AGENT = "worldmonitor-convex/1.0 (readout-axiom)";

export type AxiomCell = string | number | boolean | null;
export type AxiomRow = Record<string, AxiomCell>;

export interface AxiomTabularResult {
  rows: AxiomRow[];
  /** Events the query's filters matched, from `status.rowsMatched`; null when Axiom omits it. */
  rowsMatched: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCell(value: unknown): value is AxiomCell {
  return value === null || ["string", "number", "boolean"].includes(typeof value);
}

/**
 * Zips the first table of a `format=tabular` response into rows. Returns null
 * for any body that cannot be read as one complete result: an error envelope,
 * a partial or estimated result, error messages, or columns that do not line
 * up with the fields. A result Axiom marks partial would understate counts.
 */
export function parseAxiomTabular(body: unknown): AxiomTabularResult | null {
  if (!isRecord(body) || !isRecord(body.status)) return null;
  const status = body.status;
  if (status.isPartial !== false) return null;
  if (status.isEstimate !== undefined && status.isEstimate !== false) return null;
  if (
    Array.isArray(status.messages) &&
    status.messages.some((m) => isRecord(m) && (m.priority === "error" || m.priority === "fatal"))
  ) {
    return null;
  }
  if (!Array.isArray(body.tables) || body.tables.length === 0) return null;
  const table = body.tables[0];
  if (!isRecord(table) || !Array.isArray(table.fields) || !Array.isArray(table.columns)) return null;

  const names: string[] = [];
  for (const field of table.fields) {
    if (!isRecord(field) || typeof field.name !== "string" || field.name === "") return null;
    names.push(field.name);
  }
  // Matched events must land in some group: no groups with a non-zero match
  // count is a contradiction, not zero traffic.
  const matchedSomething = typeof status.rowsMatched === "number" && status.rowsMatched > 0;
  // An empty group-by result may come back with no columns at all.
  if (table.columns.length === 0) {
    return matchedSomething
      ? null
      : { rows: [], rowsMatched: typeof status.rowsMatched === "number" ? status.rowsMatched : null };
  }
  if (table.columns.length !== names.length) return null;
  const columns = table.columns;
  if (!columns.every((col): col is unknown[] => Array.isArray(col))) return null;
  const rowCount = columns[0]!.length;
  if (!columns.every((col) => col.length === rowCount)) return null;
  if (rowCount === 0 && matchedSomething) return null;

  const rows: AxiomRow[] = [];
  for (let r = 0; r < rowCount; r++) {
    const row: AxiomRow = {};
    for (let c = 0; c < names.length; c++) {
      const cell = columns[c]![r];
      if (!isCell(cell)) return null;
      row[names[c]!] = cell;
    }
    rows.push(row);
  }

  const rowsMatched = status.rowsMatched;
  if (rowsMatched !== undefined && (typeof rowsMatched !== "number" || !Number.isInteger(rowsMatched) || rowsMatched < 0)) {
    return null;
  }
  return { rows, rowsMatched: typeof rowsMatched === "number" ? rowsMatched : null };
}

export interface AxiomQueryParams {
  apl: string;
  windowStartMs: number;
  windowEndMs: number;
  /** Defaults to AXIOM_QUERY_TOKEN, then AXIOM_API_TOKEN, as the plan-limit scanner reads them. */
  token?: string;
  fetchImpl?: FetchLike;
  budgetMs: number;
  now: number;
}

export function resolveAxiomQueryToken(env?: Record<string, string | undefined>): string | undefined {
  return (
    env?.AXIOM_QUERY_TOKEN ||
    env?.AXIOM_API_TOKEN ||
    process.env.AXIOM_QUERY_TOKEN ||
    process.env.AXIOM_API_TOKEN ||
    undefined
  );
}

/** Runs one APL query over [windowStartMs, windowEndMs) and returns its first table as rows. */
export async function fetchAxiomTabular(params: AxiomQueryParams): Promise<AdapterResult<AxiomTabularResult>> {
  const token = params.token;
  if (!token) {
    return errorAdapterResult("axiom", {
      code: "missing_axiom_query_token",
      message: "axiom: AXIOM_QUERY_TOKEN is not set in the Convex environment",
      retryable: false,
    });
  }
  try {
    const body = await fetchJsonWithPolicy<unknown>({
      url: AXIOM_TABULAR_QUERY_URL,
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        apl: params.apl,
        startTime: new Date(params.windowStartMs).toISOString(),
        endTime: new Date(params.windowEndMs).toISOString(),
      }),
      label: "axiom query",
      fetchImpl: params.fetchImpl,
      deadlineMs: Date.now() + Math.max(1_000, params.budgetMs),
      perRequestTimeoutMs: 30_000,
      userAgent: AXIOM_USER_AGENT,
    });
    const parsed = parseAxiomTabular(body);
    if (parsed === null) {
      return errorAdapterResult("axiom", {
        code: "axiom_unexpected_body",
        message: "axiom: response was partial, an error, or not a tabular result",
        retryable: true,
      });
    }
    return okAdapterResult("axiom", parsed, { complete: true }, { asOfMs: params.now, ageMs: 0, stale: false });
  } catch (err) {
    return errorAdapterResult("axiom", toAdapterError(err, "axiom"));
  }
}
