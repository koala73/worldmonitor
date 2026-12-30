/** Fixture responses for the Yahoo cookie + crumb handshake used by quoteSummary. */
export const YAHOO_TEST_COOKIE = 'A3=test-yahoo-cookie';
export const YAHOO_TEST_CRUMB = 'testcrumb';

export function requestUrl(input: RequestInfo | URL): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
}

export function yahooQuoteSummaryAuthResponse(url: string): Response | null {
  if (url.includes('fc.yahoo.com')) {
    return new Response('', {
      status: 404,
      headers: { 'set-cookie': `${YAHOO_TEST_COOKIE}; Path=/` },
    });
  }
  if (url.includes('/v1/test/getcrumb')) {
    return new Response(YAHOO_TEST_CRUMB, { status: 200 });
  }
  return null;
}

export function withYahooQuoteSummaryAuth(
  handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> | Response,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const auth = yahooQuoteSummaryAuthResponse(requestUrl(input));
    if (auth) return auth;
    return handler(input, init);
  }) as typeof fetch;
}
