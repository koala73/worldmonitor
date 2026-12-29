/**
 * Read the payload and stable code of a thrown ConvexError.
 *
 * Convex's runtime serializes `error.data` to a JSON string before re-throwing
 * across a function boundary (see registration_impl::serializeConvexErrorData),
 * so by the time an http action's catch block sees the error, `err.data` is a
 * JSON-encoded string. A ConvexError re-thrown across two boundaries
 * (internalMutation -> internalAction -> httpAction) is encoded once per hop.
 * Handled shapes:
 *   - `throw new ConvexError("PRO_REQUIRED")`  -> data = '"PRO_REQUIRED"' -> "PRO_REQUIRED"
 *   - `throw new ConvexError({code: "X", ...})` -> data = '{"code":"X",...}' -> "X"
 *   - the same payloads encoded twice by a second hop.
 */
export function parseConvexErrorData(err: unknown): unknown {
  const raw: unknown = (err as { data?: unknown } | undefined)?.data;
  if (typeof raw !== "string") return raw ?? null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw;
  }
  // A second layer exists only when the first decode produced another JSON
  // document (an encoded string, object or array). A plain decoded code such
  // as "123" or "true" is the value itself and must not be decoded again.
  if (typeof parsed === "string" && /^\s*["{[]/.test(parsed)) {
    try {
      return JSON.parse(parsed);
    } catch {
      return parsed;
    }
  }
  return parsed;
}

export function extractConvexErrorCode(err: unknown): string | null {
  const parsed = parseConvexErrorData(err);
  if (typeof parsed === "string") return parsed;
  if (parsed && typeof parsed === "object") {
    const data = parsed as Record<string, unknown>;
    const code = data.code ?? data.kind;
    if (typeof code === "string") return code;
  }
  return null;
}
