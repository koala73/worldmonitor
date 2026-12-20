// Umami can return HTTP 200 without storing an event, including for filtered bots.
export function hasCollectorReceipt(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  return ['cache', 'sessionId', 'visitId'].every(key => {
    const field = (value as Record<string, unknown>)[key];
    return typeof field === 'string' && field.trim() !== '';
  });
}
