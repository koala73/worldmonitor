export const EMBED_CREDENTIAL_SOURCE = 'worldmonitor-embed';
export const EMBED_CREDENTIAL_READY_TYPE = 'ready';
export const EMBED_API_KEY_PLACEHOLDER = 'YOUR_WM_API_KEY';
export const EMBED_CREDENTIAL_WAIT_MS = 3000;

interface EmbedCredentialMessage {
  source?: unknown;
  type?: unknown;
  key?: unknown;
}

/**
 * The partner's key and the origin of the page that posted it. `origin` is the
 * browser-set `event.origin` of the credential message, so the embedding page
 * cannot choose it. Empty when the browser reports an opaque origin.
 */
export interface EmbedCredential {
  key: string;
  origin: string;
}

export interface EmbedCredentialHost {
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  parent: { postMessage(message: unknown, targetOrigin: string): void };
  setTimeout(handler: () => void, timeout: number): number;
}

function readEmbeddingApiKey(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const message = data as EmbedCredentialMessage;
  if (message.source !== EMBED_CREDENTIAL_SOURCE || message.type !== 'credential') return null;
  if (typeof message.key !== 'string') return null;
  const key = message.key.trim();
  if (!key || key === EMBED_API_KEY_PLACEHOLDER) return null;
  return key;
}

/**
 * Wait for the partner loader to post the embedding account's API key.
 * The iframe URL must never carry the key; only `window.parent` may supply it.
 * Resolves with the key and the origin that posted it, which the server checks
 * against the key's declared origins.
 *
 * `host` is injectable so Node tests can drive the handshake without jsdom.
 * Production callers omit it and use the iframe `window`.
 */
export function waitForEmbeddingCredential(
  timeoutMs = EMBED_CREDENTIAL_WAIT_MS,
  host: EmbedCredentialHost = window,
  parentOrigin = readEmbeddingParentOrigin(),
): Promise<EmbedCredential | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (credential: EmbedCredential | null): void => {
      if (settled) return;
      settled = true;
      host.removeEventListener('message', onMessage);
      resolve(credential);
    };
    const onMessage = (event: MessageEvent): void => {
      if (event.source !== host.parent) return;
      if (parentOrigin && event.origin !== parentOrigin) return;
      const key = readEmbeddingApiKey(event.data);
      if (!key) return;
      const origin = typeof event.origin === 'string' && event.origin !== 'null' ? event.origin : '';
      finish({ key, origin });
    };
    host.addEventListener('message', onMessage);
    try {
      host.parent.postMessage(
        { source: EMBED_CREDENTIAL_SOURCE, type: EMBED_CREDENTIAL_READY_TYPE },
        parentOrigin || '*',
      );
    } catch {
      // Tests and sandboxed frames may lack a parent postMessage target.
    }
    host.setTimeout(() => finish(null), timeoutMs);
  });
}

function readEmbeddingParentOrigin(): string {
  // For an iframe, the referrer identifies the embedding document. If policy
  // strips it, retain the existing source-only check so legitimate embeds do
  // not fail closed without a usable origin signal.
  try {
    return new URL(document.referrer).origin;
  } catch {
    return '';
  }
}
