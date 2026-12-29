// Umami can return HTTP 200 without storing an event, including for filtered bots.
export function hasCollectorReceipt(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  return ['cache', 'sessionId', 'visitId'].every(key => {
    const field = (value as Record<string, unknown>)[key];
    return typeof field === 'string' && field.trim() !== '';
  });
}

// A tab-local delivery key travels through Umami's asynchronous beforeSend.
// Both fetch adapters remove it before sending the collector request.
export function newCheckoutEntryId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function withCheckoutEntry(data: Record<string, unknown> | undefined, id?: string): Record<string, unknown> | undefined {
  return typeof id === 'string' && /^[a-z0-9-]{10,48}$/.test(id) ? { ...data, _wmEntry: id } : data;
}

export function withoutCheckoutEntry(init: RequestInit): RequestInit {
  if (typeof init.body !== 'string' || !init.body.includes('"_wmEntry"')) return init;
  try {
    const body = JSON.parse(init.body);
    if (!body?.payload?.data?._wmEntry) return init;
    delete body.payload.data._wmEntry;
    return { ...init, body: JSON.stringify(body) };
  } catch {
    return init;
  }
}
