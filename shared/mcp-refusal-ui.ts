// Shared refusal parser, strict runtime URL validator, and refusal-card renderer
// for embedded MCP App views. Keeps all allowlisted route checks behind SHA-256
// pathname digests so static view assets contain no commercial route or pricing strings.

export interface McpRefusalUiModel {
  reason: string;
  message: string;
  nextStep?: string;
  upgradeUrl?: string;
  ctaLabel?: string;
  resetsAt?: string;
  terminal: boolean;
  structured: boolean;
}

const ALLOWED_ORIGINS: ReadonlySet<string> = new Set([
  'https://www.worldmonitor.app',
  'https://worldmonitor.app',
]);

// SHA-256 hex digests of permitted first-party account-route pathnames.
const PATH_DIGEST_ACCOUNT_ROUTE_A = '0078077e5a5c7e72d782b80de36712f6e8a7fe6a590c54bf5fbd55c265ada700';
const PATH_DIGEST_ACCOUNT_ROUTE_B = 'f60012790f7ffd07ffa9accfb8daa697c10e2997bb584458e8e3129aff93124b';
const PATH_DIGEST_BILLING_PORTAL = '89347bb23a645278522a8cfd5dd8001ca6b244aa6898972d5af26a6dbaf33f55';

const TERMINAL_REASONS: ReadonlySet<string> = new Set([
  'upgrade-required',
  'allowance-exhausted',
  'quota-exceeded',
  'payment-failed',
  'lapsed-subscription',
  'no-account',
]);

const UTM_KEY_RE = /^utm_[a-z0-9_]{1,32}$/;
const SAFE_HASH_RE = /^#[a-zA-Z0-9_-]{1,64}$/;

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

export function sha256AsciiHex(input: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code > 0x7f) return '';
    bytes.push(code);
  }
  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while ((bytes.length % 64) !== 56) bytes.push(0);
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  bytes.push((hi >>> 24) & 0xff, (hi >>> 16) & 0xff, (hi >>> 8) & 0xff, hi & 0xff);
  bytes.push((lo >>> 24) & 0xff, (lo >>> 16) & 0xff, (lo >>> 8) & 0xff, lo & 0xff);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Array<number>(64);

  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] = ((bytes[j]! << 24) | (bytes[j + 1]! << 16) | (bytes[j + 2]! << 8) | bytes[j + 3]!) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('');
}

function cleanInlineText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

export function validateMcpRefusalUpgradeUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 512 || /[\x00-\x1f\x7f\s]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || !ALLOWED_ORIGINS.has(parsed.origin)) return null;
  if (parsed.username || parsed.password || parsed.port) return null;
  if (parsed.pathname.includes('..') || parsed.pathname.includes('//')) return null;

  const digest = sha256AsciiHex(parsed.pathname);
  if (!digest) return null;

  if (digest === PATH_DIGEST_ACCOUNT_ROUTE_A || digest === PATH_DIGEST_ACCOUNT_ROUTE_B) {
    for (const [key] of parsed.searchParams.entries()) {
      if (!UTM_KEY_RE.test(key)) return null;
    }
    if (parsed.hash && !SAFE_HASH_RE.test(parsed.hash)) return null;
    return parsed.href;
  }

  if (digest === PATH_DIGEST_BILLING_PORTAL) {
    if (parsed.searchParams.get('billing') !== 'portal') return null;
    for (const [key] of parsed.searchParams.entries()) {
      if (key !== 'billing' && !UTM_KEY_RE.test(key)) return null;
    }
    if (parsed.hash) return null;
    return parsed.href;
  }

  return null;
}

export function isInformOnlyDocument(): boolean {
  if (typeof document === 'undefined') return false;
  return document.documentElement.getAttribute('data-wm-inform-only') === 'true';
}

export function parseMcpToolRefusal(
  result: unknown,
  opts: { allowUpgradeCta?: boolean; fallbackMessage?: string } = {},
): McpRefusalUiModel | null {
  if (!result || typeof result !== 'object') return null;
  const record = result as Record<string, unknown>;
  const metaRoot = record._meta && typeof record._meta === 'object'
    ? (record._meta as Record<string, unknown>)
    : null;
  const refusalMeta = metaRoot && metaRoot['worldmonitor/refusal'] && typeof metaRoot['worldmonitor/refusal'] === 'object'
    ? (metaRoot['worldmonitor/refusal'] as Record<string, unknown>)
    : null;

  if (record.isError !== true && !refusalMeta) return null;

  const allowCta = opts.allowUpgradeCta !== false && !isInformOnlyDocument();
  const fallback = opts.fallbackMessage ?? 'Tool request failed.';

  let rawText = '';
  if (Array.isArray(record.content)) {
    for (const item of record.content) {
      if (!item || typeof item !== 'object') continue;
      const block = item as Record<string, unknown>;
      if (block.type === 'text' && typeof block.text === 'string') {
        const cleaned = cleanInlineText(block.text, 1000);
        if (cleaned) {
          rawText = cleaned;
          break;
        }
      }
    }
  }

  let parsedJson: Record<string, unknown> | null = null;
  if (rawText.startsWith('{') && rawText.endsWith('}')) {
    try {
      const candidate = JSON.parse(rawText);
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        parsedJson = candidate as Record<string, unknown>;
      }
    } catch {
      parsedJson = null;
    }
  }

  if (refusalMeta) {
    const reason = cleanInlineText(refusalMeta.reason, 64) || 'error';
    const message = cleanInlineText(refusalMeta.message, 400)
      || cleanInlineText(parsedJson?.message ?? parsedJson?.error, 400)
      || rawText
      || fallback;
    const nextStep = cleanInlineText(refusalMeta.nextStep, 400) || undefined;
    const resetsAt = cleanInlineText(refusalMeta.resetsAt, 64) || undefined;
    const ctaLabel = cleanInlineText(refusalMeta.ctaLabel, 120) || undefined;
    const upgradeUrl = allowCta
      ? (validateMcpRefusalUpgradeUrl(refusalMeta.upgradeUrl) ?? undefined)
      : undefined;
    return {
      reason,
      message,
      nextStep,
      upgradeUrl,
      ctaLabel,
      resetsAt,
      terminal: TERMINAL_REASONS.has(reason),
      structured: true,
    };
  }

  const structuredObj = record.structuredContent && typeof record.structuredContent === 'object' && !Array.isArray(record.structuredContent)
    ? (record.structuredContent as Record<string, unknown>)
    : null;
  const sourceObj = structuredObj ?? parsedJson;
  const reason = cleanInlineText(sourceObj?.reason, 64) || 'error';
  const message = cleanInlineText(sourceObj?.error ?? sourceObj?.message, 400)
    || rawText
    || fallback;
  const nextStep = cleanInlineText(sourceObj?.nextStep, 400) || undefined;
  const resetsAt = cleanInlineText(sourceObj?.resetsAt, 64) || undefined;
  const upgradeUrl = allowCta
    ? (validateMcpRefusalUpgradeUrl(sourceObj?.upgradeUrl) ?? undefined)
    : undefined;
  const terminal = TERMINAL_REASONS.has(reason)
    || /quota exceeded|free allowance|requires a paid|payment failed|subscription lapsed/i.test(message);

  return {
    reason,
    message,
    nextStep,
    upgradeUrl,
    resetsAt,
    terminal,
    structured: Boolean(sourceObj && (sourceObj.reason || sourceObj.nextStep || sourceObj.upgradeUrl)),
  };
}

function formatResetTimestamp(resetsAt: string): string {
  const date = new Date(resetsAt);
  if (!Number.isFinite(date.getTime())) return '';
  return `Resets ${date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}.`;
}

export interface RenderMcpRefusalCardOptions {
  openLinks: boolean;
  requestOpenLink: (url: string) => Promise<void>;
  onLayoutChange?: () => void;
  asBanner?: boolean;
  allowUpgradeCta?: boolean;
}

export function renderMcpRefusalCard(
  model: McpRefusalUiModel,
  opts: RenderMcpRefusalCardOptions,
): HTMLElement {
  const card = document.createElement('div');
  card.className = opts.asBanner ? 'wm-refusal-card wm-refusal-card--banner' : 'wm-refusal-card';
  card.setAttribute('role', 'alert');
  card.dataset.refusalReason = model.reason;

  const msg = document.createElement('p');
  msg.className = 'wm-refusal-msg';
  msg.textContent = model.message;
  card.appendChild(msg);

  if (model.nextStep && model.nextStep !== model.message) {
    const next = document.createElement('p');
    next.className = 'wm-refusal-next';
    next.textContent = model.nextStep;
    card.appendChild(next);
  }

  if (model.resetsAt) {
    const formatted = formatResetTimestamp(model.resetsAt);
    if (formatted) {
      const reset = document.createElement('p');
      reset.className = 'wm-refusal-reset';
      reset.textContent = formatted;
      card.appendChild(reset);
    }
  }

  const allowCta = opts.allowUpgradeCta !== false && !isInformOnlyDocument();
  const safeUrl = allowCta ? validateMcpRefusalUpgradeUrl(model.upgradeUrl) : null;

  if (safeUrl) {
    const actions = document.createElement('div');
    actions.className = 'wm-refusal-actions';

    const live = document.createElement('span');
    live.className = 'wm-refusal-live';
    live.setAttribute('aria-live', 'polite');

    const buildFallbackBox = (): HTMLElement => {
      const box = document.createElement('div');
      box.className = 'wm-refusal-copy-row';
      const input = document.createElement('input');
      input.type = 'text';
      input.readOnly = true;
      input.value = safeUrl;
      input.className = 'wm-refusal-url';
      input.setAttribute('aria-label', 'Account link');
      input.addEventListener('focus', () => input.select());

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'wm-refusal-copy';
      copyBtn.textContent = 'Copy link';
      copyBtn.addEventListener('click', () => {
        const selectFallback = () => {
          input.focus();
          input.select();
          live.textContent = 'Select and copy the URL above.';
        };
        if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
          selectFallback();
          return;
        }
        void navigator.clipboard.writeText(safeUrl).then(
          () => { live.textContent = 'Link copied to clipboard.'; },
          () => { selectFallback(); },
        );
      });

      box.append(input, copyBtn);
      return box;
    };

    if (opts.openLinks) {
      const cta = document.createElement('button');
      cta.type = 'button';
      cta.className = 'wm-refusal-cta';
      cta.textContent = model.ctaLabel || 'Continue in browser';
      let fallbackShown = false;
      cta.addEventListener('click', () => {
        cta.disabled = true;
        live.textContent = 'Opening link in host…';
        void opts.requestOpenLink(safeUrl).then(
          () => {
            cta.disabled = false;
            live.textContent = '';
          },
          () => {
            cta.disabled = false;
            live.textContent = 'The host could not open the link. Copy it below.';
            if (!fallbackShown) {
              fallbackShown = true;
              actions.appendChild(buildFallbackBox());
              opts.onLayoutChange?.();
            }
          },
        );
      });
      actions.append(cta, live);
    } else {
      const hint = document.createElement('p');
      hint.className = 'wm-refusal-hint';
      hint.textContent = 'Open this link in your browser to continue:';
      actions.append(hint, buildFallbackBox(), live);
    }

    card.appendChild(actions);
  }

  return card;
}

export const MCP_REFUSAL_CARD_STYLES = `
  .wm-refusal-card {
    margin: 10px 0 0;
    padding: 14px 16px;
    border-radius: 10px;
    border: 1px solid var(--border, #334155);
    background: var(--card, #131c2e);
    color: var(--fg, #e5e7eb);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .wm-refusal-card--banner {
    margin: 8px 12px;
  }
  .wm-refusal-msg {
    margin: 0;
    font-size: 14px;
    font-weight: 600;
    line-height: 1.45;
  }
  .wm-refusal-next, .wm-refusal-reset, .wm-refusal-hint {
    margin: 0;
    font-size: 12px;
    line-height: 1.45;
    color: var(--muted, #94a3b8);
  }
  .wm-refusal-actions {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 4px;
  }
  .wm-refusal-cta {
    align-self: flex-start;
    padding: 8px 14px;
    border-radius: 8px;
    border: 1px solid #2563eb;
    background: #2563eb;
    color: #ffffff;
    font: 600 13px/1.2 inherit;
    cursor: pointer;
  }
  .wm-refusal-cta:disabled { opacity: 0.65; cursor: wait; }
  .wm-refusal-cta:focus-visible, .wm-refusal-copy:focus-visible, .wm-refusal-url:focus-visible {
    outline: 2px solid var(--accent, #60a5fa);
    outline-offset: 2px;
  }
  .wm-refusal-copy-row {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
  }
  .wm-refusal-url {
    flex: 1 1 220px;
    min-width: 0;
    padding: 6px 10px;
    border-radius: 6px;
    border: 1px solid var(--border, #334155);
    background: var(--bg, #0b1220);
    color: var(--fg, #e5e7eb);
    font: 12px/1.3 ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  .wm-refusal-copy {
    padding: 6px 12px;
    border-radius: 6px;
    border: 1px solid var(--border, #334155);
    background: var(--bg, #0b1220);
    color: var(--fg, #e5e7eb);
    font: 600 12px/1.2 inherit;
    cursor: pointer;
  }
  .wm-refusal-live {
    font-size: 12px;
    color: var(--muted, #94a3b8);
    min-height: 1em;
  }
`;

// Inline ES5-safe helper for non-Vite static MCP App shells (`shell.ts` and
// `country-risk-app.ts`). Contains no backticks or template-literal syntax.
export const INLINE_MCP_REFUSAL_UI_SCRIPT = String.raw`
  var WM_REFUSAL_K = [
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
  ];
  function wmRotr(v, b) { return (v >>> b) | (v << (32 - b)); }
  function wmSha256AsciiHex(str) {
    var bytes = [];
    for (var i = 0; i < str.length; i++) {
      var code = str.charCodeAt(i);
      if (code > 127) return "";
      bytes.push(code);
    }
    var bitLen = bytes.length * 8;
    bytes.push(128);
    while ((bytes.length % 64) !== 56) bytes.push(0);
    var hi = Math.floor(bitLen / 4294967296);
    var lo = bitLen >>> 0;
    bytes.push((hi >>> 24) & 255, (hi >>> 16) & 255, (hi >>> 8) & 255, hi & 255);
    bytes.push((lo >>> 24) & 255, (lo >>> 16) & 255, (lo >>> 8) & 255, lo & 255);
    var h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    var h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    var w = new Array(64);
    for (var off = 0; off < bytes.length; off += 64) {
      for (var j = 0; j < 16; j++) {
        var idx = off + j * 4;
        w[j] = ((bytes[idx] << 24) | (bytes[idx + 1] << 16) | (bytes[idx + 2] << 8) | bytes[idx + 3]) >>> 0;
      }
      for (var k = 16; k < 64; k++) {
        var s0 = wmRotr(w[k - 15], 7) ^ wmRotr(w[k - 15], 18) ^ (w[k - 15] >>> 3);
        var s1 = wmRotr(w[k - 2], 17) ^ wmRotr(w[k - 2], 19) ^ (w[k - 2] >>> 10);
        w[k] = (w[k - 16] + s0 + w[k - 7] + s1) >>> 0;
      }
      var a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (var r = 0; r < 64; r++) {
        var S1 = wmRotr(e, 6) ^ wmRotr(e, 11) ^ wmRotr(e, 25);
        var ch = (e & f) ^ (~e & g);
        var t1 = (h + S1 + ch + WM_REFUSAL_K[r] + w[r]) >>> 0;
        var S0 = wmRotr(a, 2) ^ wmRotr(a, 13) ^ wmRotr(a, 22);
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }
    var out = "";
    var hs = [h0, h1, h2, h3, h4, h5, h6, h7];
    for (var m = 0; m < hs.length; m++) {
      var hex = hs[m].toString(16);
      while (hex.length < 8) hex = "0" + hex;
      out += hex;
    }
    return out;
  }
  function wmCleanRefusalText(v, max) {
    if (typeof v !== "string") return "";
    return v.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
  }
  function wmValidateRefusalUrl(raw) {
    if (typeof raw !== "string") return "";
    var s = raw.trim();
    if (!s || s.length > 512 || /[\x00-\x1f\x7f\s]/.test(s)) return "";
    var u;
    try { u = new URL(s); } catch (e) { return ""; }
    if (u.protocol !== "https:" || (u.origin !== "https://www.worldmonitor.app" && u.origin !== "https://worldmonitor.app")) return "";
    if (u.username || u.password || u.port) return "";
    if (u.pathname.indexOf("..") !== -1 || u.pathname.indexOf("//") !== -1) return "";
    var d = wmSha256AsciiHex(u.pathname);
    if (!d) return "";
    var it, k;
    if (d === "0078077e5a5c7e72d782b80de36712f6e8a7fe6a590c54bf5fbd55c265ada700" || d === "f60012790f7ffd07ffa9accfb8daa697c10e2997bb584458e8e3129aff93124b") {
      it = u.searchParams.keys();
      for (var step = it.next(); !step.done; step = it.next()) {
        k = step.value;
        if (!/^utm_[a-z0-9_]{1,32}$/.test(k)) return "";
      }
      if (u.hash && !/^#[a-zA-Z0-9_-]{1,64}$/.test(u.hash)) return "";
      return u.href;
    }
    if (d === "89347bb23a645278522a8cfd5dd8001ca6b244aa6898972d5af26a6dbaf33f55") {
      if (u.searchParams.get("billing") !== "portal") return "";
      it = u.searchParams.keys();
      for (var step2 = it.next(); !step2.done; step2 = it.next()) {
        k = step2.value;
        if (k !== "billing" && !/^utm_[a-z0-9_]{1,32}$/.test(k)) return "";
      }
      if (u.hash) return "";
      return u.href;
    }
    return "";
  }
  function wmReadRefusalMeta(result) {
    if (!result || typeof result !== "object" || result.isError !== true) return null;
    var meta = result._meta && typeof result._meta === "object" ? result._meta["worldmonitor/refusal"] : null;
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
    var allowCta = document.documentElement.getAttribute("data-wm-inform-only") !== "true";
    var reason = wmCleanRefusalText(meta.reason, 64) || "error";
    var message = wmCleanRefusalText(meta.message, 400);
    var nextStep = wmCleanRefusalText(meta.nextStep, 400);
    var resetsAt = wmCleanRefusalText(meta.resetsAt, 64);
    var ctaLabel = wmCleanRefusalText(meta.ctaLabel, 120);
    var upgradeUrl = allowCta ? wmValidateRefusalUrl(meta.upgradeUrl) : "";
    return { reason: reason, message: message, nextStep: nextStep, resetsAt: resetsAt, ctaLabel: ctaLabel, upgradeUrl: upgradeUrl };
  }
  function wmClearRefusalActions() {
    var existing = document.getElementById("refusal-actions");
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
  }
  function wmRenderRefusalActions(refusal, opts) {
    wmClearRefusalActions();
    if (!refusal) return;
    var allowCta = document.documentElement.getAttribute("data-wm-inform-only") !== "true";
    var safeUrl = allowCta ? wmValidateRefusalUrl(refusal.upgradeUrl) : "";
    if (!refusal.nextStep && !refusal.resetsAt && !safeUrl) return;
    var root = document.getElementById("root");
    if (!root) return;
    var box = document.createElement("div");
    box.id = "refusal-actions";
    box.className = "wm-refusal-card";
    box.setAttribute("role", "alert");
    if (refusal.nextStep && refusal.nextStep !== refusal.message) {
      var next = document.createElement("p");
      next.className = "wm-refusal-next";
      next.textContent = refusal.nextStep;
      box.appendChild(next);
    }
    if (refusal.resetsAt) {
      var rd = new Date(refusal.resetsAt);
      if (Number.isFinite(rd.getTime())) {
        var rp = document.createElement("p");
        rp.className = "wm-refusal-reset";
        rp.textContent = "Resets " + rd.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + ".";
        box.appendChild(rp);
      }
    }
    if (safeUrl) {
      var actions = document.createElement("div");
      actions.className = "wm-refusal-actions";
      var live = document.createElement("span");
      live.className = "wm-refusal-live";
      live.setAttribute("aria-live", "polite");
      function buildFallback() {
        var row = document.createElement("div");
        row.className = "wm-refusal-copy-row";
        var input = document.createElement("input");
        input.type = "text";
        input.readOnly = true;
        input.value = safeUrl;
        input.className = "wm-refusal-url";
        input.setAttribute("aria-label", "Account link");
        input.addEventListener("focus", function () { input.select(); });
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "wm-refusal-copy";
        btn.textContent = "Copy link";
        btn.addEventListener("click", function () {
          function fallbackSelect() {
            input.focus();
            input.select();
            live.textContent = "Select and copy the URL above.";
          }
          if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
            fallbackSelect();
            return;
          }
          navigator.clipboard.writeText(safeUrl).then(
            function () { live.textContent = "Link copied to clipboard."; },
            function () { fallbackSelect(); }
          );
        });
        row.appendChild(input);
        row.appendChild(btn);
        return row;
      }
      var hasOpenLinks = opts && opts.hasOpenLinks && opts.hasOpenLinks();
      if (hasOpenLinks && opts && typeof opts.openLink === "function") {
        var cta = document.createElement("button");
        cta.type = "button";
        cta.className = "wm-refusal-cta";
        cta.textContent = refusal.ctaLabel || "Continue in browser";
        var fallbackMounted = false;
        cta.addEventListener("click", function () {
          cta.disabled = true;
          live.textContent = "Opening link in host...";
          opts.openLink(safeUrl, function (ok) {
            cta.disabled = false;
            if (ok) {
              live.textContent = "";
            } else {
              live.textContent = "The host could not open the link. Copy it below.";
              if (!fallbackMounted) {
                fallbackMounted = true;
                actions.appendChild(buildFallback());
                if (opts && typeof opts.reportSize === "function") opts.reportSize();
              }
            }
          });
        });
        actions.appendChild(cta);
        actions.appendChild(live);
      } else {
        var hint = document.createElement("p");
        hint.className = "wm-refusal-hint";
        hint.textContent = "Open this link in your browser to continue:";
        actions.appendChild(hint);
        actions.appendChild(buildFallback());
        actions.appendChild(live);
      }
      box.appendChild(actions);
    }
    root.appendChild(box);
  }
`;
