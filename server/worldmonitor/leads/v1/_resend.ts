const SEND_TIMEOUT_MS = 10_000;
const RETRY_DELAYS_MS = [600, 1_200, 2_400];
const MAX_RETRY_AFTER_MS = 5_000;

interface LeadEmail {
  to: string[];
  subject: string;
  html: string;
  reply_to?: string;
}

function retryDelayMs(header: string | null, fallbackMs: number): number {
  const value = header?.trim();
  if (value) {
    const ms = value.endsWith('GMT') ? Date.parse(value) - Date.now() : Number(value) * 1_000;
    if (Number.isFinite(ms) && ms >= 0) return Math.min(ms, MAX_RETRY_AFTER_MS);
  }
  return fallbackMs + Math.random() * 0.2 * fallbackMs;
}

export async function sendLeadEmail(apiKey: string, email: LeadEmail): Promise<Response> {
  // All attempts and waits share the original single-send timeout.
  const deadline = Date.now() + SEND_TIMEOUT_MS;
  const request = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'worldmonitor-leads/1.0',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ from: 'World Monitor <noreply@worldmonitor.app>', ...email }),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  };

  for (let attempt = 0; ; attempt++) {
    const response = await fetch('https://api.resend.com/emails', request);
    // Only a 429 tells us the rate limiter rejected the send. Replaying a
    // network failure could deliver a duplicate.
    const fallbackMs = RETRY_DELAYS_MS[attempt];
    if (response.status !== 429 || fallbackMs === undefined) return response;

    const delay = retryDelayMs(response.headers.get('Retry-After'), fallbackMs);
    if (Date.now() + delay >= deadline) return response;
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
    if (request.signal.aborted || Date.now() >= deadline) return response;
    void response.body?.cancel().catch(() => {});
  }
}
