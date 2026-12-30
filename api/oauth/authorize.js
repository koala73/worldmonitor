// @ts-expect-error — JS module, no declaration file
import { getClientRateLimitKey } from '../_rate-limit.js';
// @ts-expect-error — JS module, no declaration file
import { getOperatorKeys, timingSafeIncludes, sha256Hex } from '../_crypto.js';
import { loadUpstashRatelimit } from '../_upstash-ratelimit.js';
import { upstashRedisOptions } from '../_upstash-redis-options.js';
import { checkBootstrapUserApiKeyRateLimit, validateBootstrapUserApiKey } from '../_user-api-key.js';
import { isAllowedRedirectUri, redirectDisplayHost } from './_redirect-uri.js';
import { clientAllowsRedirectUri, clientDisplayInfo, describeClientFailure, isClientMetadataDocumentId, resolveOAuthClient } from './_client-metadata.js';
import { isHostedAppOrigin } from '../_cors.js';
import { oauthRateLimitHeaders } from './_rate-limit-headers.js';
import { CLAUDE_MCP_CLIENT_ID, CLAUDE_MCP_REDIRECT_URI, EMA_SETUP_SCOPE } from './_ema-issuer.js';
import {
  hashOAuthBindValue,
  OAUTH_BIND_COOKIE,
  oauthBindCookieHeader,
  requestMatchesOAuthBinding,
  readOAuthBindCookie,
  resolveOAuthBindValue,
} from './_browser-binding.js';

export const config = { runtime: 'edge' };

const CODE_TTL_SECONDS = 600;
const CLIENT_TTL_SECONDS = 90 * 24 * 3600; // 90-day sliding reset

// First-party origin allowlist for the consent POST: the worldmonitor.app apex
// plus any single-label subdomain (www, api, tech, finance, …), matching the
// host-derived OAuth metadata (api/_agent-metadata.ts resolveMetadataOrigin).
// The consent page is served host-derived, so its native form submit (action is
// api.worldmonitor.app) and its JS same-origin fetch both arrive with a
// first-party Origin — which, before this, only matched api.worldmonitor.app and
// 403'd the www/apex discovery flow. Foreign origins are still rejected; the
// single-use CSRF nonce (server-stored, the source of every authoritative value)
// is the primary protection, this is defense-in-depth. Anchored, so it rejects
// worldmonitor.app.evil.example, evilworldmonitor.app, and any :port.
const WM_ORIGIN = /^https:\/\/(?:[a-z0-9-]+\.)?worldmonitor\.app$/;

// RFC 9207 issuer for a flow starting on this request: the host-derived AS
// metadata `issuer`, which named this host's /oauth/authorize. Mirrors
// resolveMetadataOrigin in api/_agent-metadata.ts (this edge .js entry does not
// import TypeScript); tests/oauth-authorize-iss.test.mjs pins the two together.
// Captured on GET into the nonce because the authorization response can leave
// from another host: the native consent submit and the Pro flow both land on
// api.worldmonitor.app.
export function resolveAuthorizationIssuer(req) {
  const host = (req.headers.get('host') ?? new URL(req.url).host).toLowerCase();
  const origin = `https://${host}`;
  return WM_ORIGIN.test(origin) ? origin : 'https://worldmonitor.app';
}

let _rl = null;
async function getRatelimit() {
  if (_rl) return _rl;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  const { Ratelimit, Redis } = await loadUpstashRatelimit();
  _rl = new Ratelimit({
    redis: new Redis(upstashRedisOptions(url, token)),
    limiter: Ratelimit.slidingWindow(10, '60 s'),
    prefix: 'rl:oauth-authorize',
    analytics: false,
  });
  return _rl;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

// Atomic GETDEL — returns null on genuine key-miss; throws on transport/HTTP failure.
async function redisGetDel(key) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Redis not configured');
  const resp = await fetch(`${url}/getdel/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'worldmonitor-edge/1.0' },
    signal: AbortSignal.timeout(3_000),
  });
  if (!resp.ok) throw new Error(`Redis HTTP ${resp.status}`);
  const data = await resp.json();
  if (!data?.result) return null; // key did not exist
  try { return JSON.parse(data.result); } catch { return null; }
}

// Returns null on genuine key-miss; throws on transport/HTTP failure
// so callers can distinguish "key not found" from "storage unavailable".
async function redisGet(key) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Redis not configured');
  const resp = await fetch(`${url}/get/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'worldmonitor-edge/1.0' },
    signal: AbortSignal.timeout(3_000),
  });
  if (!resp.ok) throw new Error(`Redis HTTP ${resp.status}`);
  const data = await resp.json();
  if (!data?.result) return null; // key did not exist
  try { return JSON.parse(data.result); } catch { return null; }
}

// The client lookup: a DCR registration, or a fetched CIMD document (#9244).
function resolveClient(client_id) {
  return resolveOAuthClient(client_id, {
    redisGet,
    redisSetEx: redisSet,
  });
}

async function redisSet(key, value, exSeconds) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return false;
  try {
    const resp = await fetch(`${url}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'worldmonitor-edge/1.0' },
      body: JSON.stringify([['SET', key, JSON.stringify(value), 'EX', exSeconds]]),
      signal: AbortSignal.timeout(3_000),
    });
    if (!resp.ok) return false;
    const results = await resp.json().catch(() => null);
    return Array.isArray(results) && results[0]?.result === 'OK';
  } catch { return false; }
}

const GLOBE_SVG = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>';

const PAGE_HEADERS = { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY', 'Cache-Control': 'no-store', 'Pragma': 'no-cache' };

// A DCR registration keeps the URIs it was created with, so re-check the
// current allowlist (as mcp-grant-mint.ts does) to honour a removal. A CIMD
// document is fetched fresh and validated on every resolve.
function clientRedirectStillAllowed(client, redirectUri) {
  return clientAllowsRedirectUri(client, redirectUri)
    && (client.cimd || isAllowedRedirectUri(redirectUri));
}

// The grant page (worldmonitor.app/mcp-grant) is where a browser signs in and
// approves. OpenAI's app review rejects plan offers inside ChatGPT, so a
// ChatGPT sign-in names no plan; `surface` only changes the grant page's copy
// and carries no client data.
// OpenID Connect prompt=create (https://openid.net/specs/openid-connect-prompt-create-1_0.html):
// the client asks for account creation, so a signed-out visitor on the grant
// page gets Clerk's sign-up form instead of sign-in. `prompt` is a
// space-delimited list. Other values are ignored: consent is always shown, and
// none and login cannot be honoured because the Clerk session lives only in
// the browser. The AS metadata lists only consent and create for this reason.
// The nonce stores the result as `prompt_create`, so every page that links back
// to the grant page (API-key view, consent retry) keeps the sign-up intent.
function promptAsksForCreate(prompt) {
  return (prompt ?? '').split(/\s+/).includes('create');
}

function grantPageUrl(nonce, redirectUri, create = false) {
  const chatgpt = redirectDisplayHost(redirectUri) === 'chatgpt.com';
  return `https://worldmonitor.app/mcp-grant?nonce=${encodeURIComponent(nonce)}${chatgpt ? '&surface=chatgpt' : ''}${create ? '&prompt=create' : ''}`;
}

// The binding cookie is scoped to Domain=worldmonitor.app only on our own hosts
// (_browser-binding.js), so only there can the grant page redeem the nonce.
function grantPageCanRedeem(req) {
  const host = (req.headers.get('host') ?? new URL(req.url).host).toLowerCase().replace(/:\d+$/, '');
  return host === 'worldmonitor.app' || host.endsWith('.worldmonitor.app');
}

function htmlError(title, detail) {
  return new Response(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Error &#x2014; WorldMonitor MCP</title>
<style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:ui-monospace,'SF Mono','Cascadia Code',monospace;background:#0a0a0a;color:#e8e8e8;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:1.5rem}.wm-logo{display:flex;align-items:center;gap:.5rem;margin-bottom:2rem;text-decoration:none}.wm-logo svg{color:#2d8a6e}.wm-logo-text{font-size:.75rem;color:#555;letter-spacing:.1em;text-transform:uppercase}.card{width:100%;max-width:420px;background:#111;border:1px solid #1e1e1e;padding:2rem}h1{font-size:.95rem;font-weight:600;color:#ef4444;margin-bottom:.75rem;letter-spacing:.02em}p{font-size:.85rem;color:#666;line-height:1.6}.back{display:inline-block;margin-top:1.5rem;font-size:.75rem;color:#444;text-decoration:none;letter-spacing:.03em}.back:hover{color:#888}.footer{margin-top:1.5rem;font-size:.7rem;color:#2a2a2a;text-align:center}.footer a{color:#333;text-decoration:none}.footer a:hover{color:#555}</style></head>
<body><a href="https://www.worldmonitor.app" class="wm-logo" target="_blank" rel="noopener">${GLOBE_SVG}<span class="wm-logo-text">WorldMonitor MCP</span></a>
<div class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p><a href="#" id="back" class="back">&#8592; go back</a></div>
<script>document.getElementById('back').addEventListener('click',function(e){e.preventDefault();history.back();});</script>
<p class="footer"><a href="https://www.worldmonitor.app" target="_blank" rel="noopener">worldmonitor.app</a></p>
</body></html>`, { status: 400, headers: PAGE_HEADERS });
}

// Exported for unit tests (tests/oauth-authorize.test.mjs).
//
// On worldmonitor.app hosts a browser normally sees this page only as the
// API-key view (`apiKeyMode`, GET ?nonce=<n>, linked from /mcp-grant): the
// authorize GET itself redirects to the grant page. Elsewhere (preview
// deployments, where the grant page cannot read the binding cookie) it is the
// first screen, with the API-key form hidden behind a "Use API key instead"
// disclosure. The form is auto-revealed in two cases (handled by the inline
// script):
//   1. When `errorMsg` is truthy (invalid-key retry path at handler line ~302)
//      — the `<p class="error">` element renders with no inline display:none
//      and the script reveals the form whenever `#ke` is non-empty. Hiding
//      the form after a bad-key submit would be hostile to Starter+ users.
//   2. When the URL fragment is `#api-key` — Starter+ users can bookmark
//      `…/oauth/authorize?…#api-key` to skip the disclosure click.
export function consentPage(params, nonce, errorMsg = '', { apiKeyMode = false } = {}) {
  const { client_name, redirect_uri, client_host, requested_scope } = params;
  const requestsWrite = typeof requested_scope === 'string'
    && requested_scope.trim().split(/\s+/).includes('mcp:write');
  const redirectHost = redirectDisplayHost(redirect_uri);
  // CIMD clients also show the host that published their metadata document,
  // since the document's client_name is the vendor's own claim.
  const clientHostLine = client_host ? `<div class="client-host">client ID from ${escapeHtml(client_host)}</div>` : '';
  const emaSetup = requested_scope === EMA_SETUP_SCOPE;
  const scopeLabel = emaSetup ? 'Enterprise admin setup' : requestsWrite ? 'Read access to' : 'Read-only access to';
  // Write access is an optional extra, unticked by default, offered where it
  // can be granted: beside the key form here, and on the grant page.
  const writeOptInField = requestsWrite
    ? '\n<label class="write-optin" for="approve_write"><input type="checkbox" id="approve_write" name="approve_write" value="1"><span><strong>Also allow actions (optional).</strong> Let this client pin investigations, follow their tripwire alerts, and vote Signal or Slop for you. Leave unticked for read-only access.</span></label>'
    : '';
  // U3 contract: bridge URL is apex (no www, no return_to). Apex page reads
  // oauth:nonce:<nonce> itself to recover client metadata + mint a grant.
  // A ChatGPT sign-in names no plan and links nowhere near /pro.
  const chatgpt = redirectHost === 'chatgpt.com';
  const proCtaHref = grantPageUrl(nonce, redirect_uri, params.prompt_create === true);
  const ctaNote = emaSetup
    ? 'Only an admin of your World Monitor Enterprise account can approve.'
    : chatgpt ? 'A free account works.' : 'A free account works. Pro raises the daily allowance.';
  const headline = emaSetup ? `${client_name} wants to set up Enterprise Managed Auth` : `${client_name} wants access`;
  const scopeItems = emaSetup
    ? `<li>Turn on Enterprise Managed Auth for your Enterprise account</li>
<li>Let your Claude organization sign members in to World Monitor without a separate sign-in</li>
<li>Replace any Claude issuers your account trusts today</li>`
    : `<li>Intelligence data from 1401 attributed providers</li>
<li>Real-time news &amp; events</li>
<li>Live flight tracking &amp; AIS vessel positions</li>
<li>Weather alerts, earthquakes &amp; natural disasters</li>
<li>Geopolitical risk indicators &amp; conflict data</li>
<li>Markets: stocks, commodities, crypto &amp; FX</li>`;
  const keyHint = chatgpt ? '' : '\n<p class="hint">No key? <a href="https://www.worldmonitor.app/pro" target="_blank" rel="noopener">Get one at worldmonitor.app/pro &#x2192;</a></p>';
  const footerKeyLink = chatgpt ? '' : ' &middot; <a href="https://www.worldmonitor.app/pro" target="_blank" rel="noopener">Get an API key &#x2192;</a>';
  return new Response(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize &#x2014; WorldMonitor MCP</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:ui-monospace,'SF Mono','Cascadia Code',monospace;background:#0a0a0a;color:#e8e8e8;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:1.5rem}
.wm-logo{display:flex;align-items:center;gap:.5rem;margin-bottom:2rem;text-decoration:none}
.wm-logo svg{color:#2d8a6e}
.wm-logo-text{font-size:.75rem;color:#555;letter-spacing:.1em;text-transform:uppercase}
.card{width:100%;max-width:440px;background:#111;border:1px solid #1e1e1e;padding:2rem}
.client-hd{margin-bottom:1.25rem}
.client-name{font-size:1rem;color:#fff;font-weight:600;margin-bottom:.25rem}
.client-host{font-size:.75rem;color:#444}
hr{border:none;border-top:1px solid #1e1e1e;margin:1.25rem 0}
.scope-label{font-size:.65rem;text-transform:uppercase;letter-spacing:.1em;color:#444;margin-bottom:.6rem}
.scope-list{list-style:none}
.scope-list li{font-size:.8rem;color:#666;padding:.2rem 0;display:flex;align-items:flex-start;gap:.5rem}
.scope-list li::before{content:'→';color:#2d8a6e;flex-shrink:0;margin-top:.05em}
label{display:block;font-size:.65rem;text-transform:uppercase;letter-spacing:.1em;color:#444;margin-bottom:.4rem}
input[type=password]{width:100%;padding:.65rem .75rem;background:#0a0a0a;border:1px solid #2a2a2a;color:#e8e8e8;font-family:inherit;font-size:.9rem;outline:none;border-radius:0}
input[type=password]:focus{border-color:#2d8a6e}
.hint{font-size:.72rem;color:#333;margin-top:.4rem}
.hint a{color:#2d8a6e;text-decoration:none}
.hint a:hover{text-decoration:underline}
.error{color:#ef4444;font-size:.8rem;margin:.5rem 0 0}
button{width:100%;margin-top:1.25rem;padding:.75rem;background:#2563eb;color:#fff;border:none;font-family:inherit;font-size:.9rem;cursor:pointer;font-weight:500;letter-spacing:.02em;border-radius:0}
button:hover{background:#1d4ed8}
button:disabled{opacity:.5;cursor:default}
.pro-cta{display:block;width:100%;padding:.75rem;background:#2d8a6e;color:#fff;border:none;font-family:inherit;font-size:.9rem;font-weight:500;letter-spacing:.02em;text-align:center;text-decoration:none;cursor:pointer;border-radius:0}
.pro-cta:hover{background:#246e58}
.cta-note{font-size:.75rem;color:#8a8a8a;margin-top:.5rem;text-align:center}
.write-optin{display:flex;align-items:flex-start;gap:.5rem;margin-top:1rem;font-size:.75rem;color:#888;line-height:1.5;cursor:pointer;text-transform:none;letter-spacing:0}
.write-optin input{margin-top:.2rem;flex-shrink:0;accent-color:#2d8a6e;color-scheme:dark}
.write-optin strong{color:#e8e8e8;font-weight:500}
.disclosure{margin-top:1rem;text-align:center}
.disclosure a{font-size:.75rem;color:#555;text-decoration:none;letter-spacing:.02em;cursor:pointer}
.disclosure a:hover{color:#888;text-decoration:underline}
.footer{font-size:.7rem;color:#2a2a2a;text-align:center;margin-top:1.25rem}
.footer a{color:#333;text-decoration:none}
.footer a:hover{color:#555}
</style></head>
<body>
<a href="https://www.worldmonitor.app" class="wm-logo" target="_blank" rel="noopener">${GLOBE_SVG}<span class="wm-logo-text">WorldMonitor MCP</span></a>
<div class="card">
<div class="client-hd">
<div class="client-name">${escapeHtml(headline)}</div>
<div class="client-host">via ${escapeHtml(redirectHost)}</div>
${clientHostLine}
</div>
<hr>
<p class="scope-label">${scopeLabel}</p>
<ul class="scope-list">
${scopeItems}
</ul>
<hr>${apiKeyMode ? '' : `
<a id="pc" class="pro-cta" href="${escapeHtml(proCtaHref)}">Sign in to World Monitor</a>
<p class="cta-note">${ctaNote}</p>`}${emaSetup ? '' : `
${apiKeyMode ? '' : '<div class="disclosure" id="dt"><a id="tk" role="button" tabindex="0">Use API key instead</a></div>\n'}<form id="cf" method="POST" action="https://api.worldmonitor.app/oauth/authorize" style="${apiKeyMode ? '' : 'display:none;margin-top:1.25rem'}">
<input type="hidden" name="_nonce" id="nn" value="${escapeHtml(nonce)}">
<input type="hidden" name="_js" id="jf" value="">
<label for="api_key">API Key</label>
<input type="password" id="api_key" name="api_key" placeholder="wm_&#8230;" autocomplete="current-password"${apiKeyMode ? ' required autofocus' : ''}>${keyHint}${writeOptInField}
<p class="error" id="ke"${errorMsg ? '' : ' style="display:none"'}>${errorMsg ? escapeHtml(errorMsg) : ''}</p>
<button type="submit" id="ab">Authorize</button>
</form>${apiKeyMode ? `
<div class="disclosure"><a id="pc" href="${escapeHtml(proCtaHref)}">Sign in with your World Monitor account instead</a></div>` : ''}`}
</div>
<p class="footer"><a href="https://www.worldmonitor.app" target="_blank" rel="noopener">worldmonitor.app</a>${footerKeyLink}</p>
<script>(function(){function showForm(){var f=document.getElementById('cf');if(f)f.style.display='';var d=document.getElementById('dt');if(d)d.style.display='none';var k=document.getElementById('api_key');if(k){k.required=true;try{k.focus();}catch(e){}}}var em=document.getElementById('ke');if(em&&em.textContent&&em.textContent.length>0){showForm();}if(window.location.hash==='#api-key'){showForm();}var tk=document.getElementById('tk');if(tk){tk.addEventListener('click',function(e){e.preventDefault();showForm();});tk.addEventListener('keydown',function(e){if(e.key==='Enter'||e.key===' '){e.preventDefault();showForm();}});}var cf=document.getElementById('cf');if(cf){cf.addEventListener('submit',function(e){e.preventDefault();var jf=document.getElementById('jf');if(jf)jf.value='1';var b=document.getElementById('ab');b.disabled=true;b.textContent='Authorizing…';var d=new URLSearchParams(new FormData(e.target));fetch('/oauth/authorize',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:d}).then(function(r){var c=r.headers.get('Content-Type')||'';if(c.indexOf('json')>=0)return r.json().then(function(j){if(j.location){window.location.replace(j.location);return;}if(j.error==='invalid_key'||j.error==='temporarily_unavailable'){var n=document.getElementById('nn');if(n)n.value=j.nonce||'';var pc=document.getElementById('pc');if(pc&&j.nonce)pc.href=pc.href.replace(/nonce=[^&]*/,'nonce='+encodeURIComponent(j.nonce));var em2=document.getElementById('ke');if(em2){em2.textContent=j.message||'Invalid API key. Please check and try again.';em2.style.display='';}showForm();}b.disabled=false;b.textContent='Authorize';});return r.text().then(function(h){document.open();document.write(h);document.close();});}).catch(function(){b.disabled=false;b.textContent='Authorize';});});}})();</script>
</body></html>`, { status: 200, headers: PAGE_HEADERS });
}

async function retryConsent(req, nonceData, client, isXHR, failure) {
  const retryNonce = crypto.randomUUID();
  // A consumed nonce stays consumed. Only server-held request values are copied.
  const stored = await redisSet(`oauth:nonce:${retryNonce}`, { ...nonceData, created_at: Date.now() }, 600);
  if (!stored) return htmlError('Service Unavailable', 'Authorization service is temporarily unavailable. Please start over shortly.');
  const headers = new Headers({ ...PAGE_HEADERS, ...failure.headers });
  // The retry nonce gets a fresh 10-minute TTL, so renew the binding cookie
  // with it; otherwise the cookie set by the original GET could expire first.
  const bindValue = readOAuthBindCookie(req, nonceData.bind_cookie);
  if (bindValue) headers.append('Set-Cookie', oauthBindCookieHeader(bindValue, req, nonceData.bind_cookie));
  if (isXHR) {
    headers.set('Content-Type', 'application/json');
    return new Response(JSON.stringify({ error: failure.error, message: failure.message, nonce: retryNonce }), {
      status: failure.status,
      headers,
    });
  }
  const page = consentPage({ ...nonceData, ...clientDisplayInfo(client), client_name: client.client_name ?? 'Unknown Client' }, retryNonce, failure.message);
  return new Response(page.body, { status: failure.status === 400 ? 200 : failure.status, headers });
}

// GET ?nonce=<n>: the API-key form for a flow already started in this browser.
// Reads the nonce without spending it; the consent POST spends it. The binding
// check comes before any client lookup, so a forwarded link discloses nothing.
async function apiKeyView(req, nonce) {
  let nonceData;
  try {
    nonceData = await redisGet(`oauth:nonce:${nonce}`);
  } catch {
    return htmlError('Service Unavailable', 'Authorization service is temporarily unavailable. Please try again shortly.');
  }
  if (!nonceData || typeof nonceData.client_id !== 'string' || typeof nonceData.redirect_uri !== 'string') {
    return htmlError('Session Expired', 'Authorization session expired or is invalid. Please start over.');
  }
  if (!(await requestMatchesOAuthBinding(req, nonceData))) {
    return htmlError('Session Mismatch', 'This authorization was started in a different browser. Please start over from your MCP client in this browser.');
  }
  if (nonceData.requested_scope === EMA_SETUP_SCOPE) {
    return htmlError('Sign-In Required', 'Enterprise Managed Auth setup needs an Enterprise account admin to sign in. Start setup again from Claude.');
  }
  const resolved = await resolveClient(nonceData.client_id);
  if (!resolved.ok) {
    return resolved.transient
      ? htmlError('Service Unavailable', describeClientFailure(resolved))
      : htmlError('Unknown Client', describeClientFailure(resolved));
  }
  const { client } = resolved;
  if (!clientRedirectStillAllowed(client, nonceData.redirect_uri)) {
    return htmlError('Redirect URI Mismatch', 'redirect_uri does not match registered set.');
  }
  return consentPage({
    ...nonceData,
    ...clientDisplayInfo(client),
    client_name: client.client_name ?? 'Unknown Client',
  }, nonce, '', { apiKeyMode: true });
}

export default async function handler(req) {
  const method = req.method;

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' } });
  }

  if (method === 'POST') {
    // Origin validation: allow the hosts that actually serve the app (the consent
    // page is served host-derived — apex/www/api/variant — so a same-origin JS
    // fetch or the native form POST to api.worldmonitor.app arrives with any of
    // those Origins), plus absent origin (server/CLI) and 'null' (WebView with
    // opaque/sandboxed origin). The enumerated list, not WM_ORIGIN's any-label
    // wildcard: vendor CNAMEs such as clerk.* are not ours to trust. CSRF nonce
    // and the browser binding provide the actual protection.
    const origin = req.headers.get('origin');
    if (origin && origin !== 'null' && !isHostedAppOrigin(origin)) {
      return new Response('Forbidden', { status: 403 });
    }
  }

  if (method === 'GET' || method === 'POST') {
    const rl = await getRatelimit();
    if (rl) {
      try {
        const decision = await rl.limit(`ip:${getClientRateLimitKey(req)}`);
        if (!decision.success) {
          return new Response('Too Many Requests', {
            status: 429,
            headers: { ...oauthRateLimitHeaders(decision), 'Cache-Control': 'no-store' },
          });
        }
      } catch { /* graceful degradation */ }
    }
  }

  if (method === 'GET') {
    const url = new URL(req.url);
    const p = url.searchParams;
    if (!p.has('client_id') && p.get('nonce')) return apiKeyView(req, p.get('nonce'));
    const client_id = p.get('client_id');
    const redirect_uri = p.get('redirect_uri');
    const response_type = p.get('response_type');
    const code_challenge = p.get('code_challenge');
    const code_challenge_method = p.get('code_challenge_method');
    const state = p.get('state') ?? '';
    const requestedScopes = (p.get('scope') ?? '').trim().split(/\s+/).filter(Boolean);
    // Enterprise Managed Auth express setup is a request for `ema_issuer:manage`
    // alone. Mixed with other scopes it is dropped like any unknown scope, so a
    // client that echoes scopes_supported still gets an ordinary sign-in.
    const emaSetup = requestedScopes.length === 1 && requestedScopes[0] === EMA_SETUP_SCOPE;
    const requested_scope = emaSetup
      ? EMA_SETUP_SCOPE
      : requestedScopes.includes('mcp:write') ? 'mcp mcp:write' : 'mcp';

    if (!client_id || !redirect_uri || response_type !== 'code' || !code_challenge || code_challenge_method !== 'S256') {
      return htmlError('Invalid Authorization Request', 'Missing or invalid required parameters (client_id, redirect_uri, response_type=code, code_challenge, code_challenge_method=S256).');
    }

    // Validate code_challenge format: 43-char base64url
    if (code_challenge.length !== 43 || !/^[A-Za-z0-9\-_]+$/.test(code_challenge)) {
      return htmlError('Invalid Request', 'code_challenge must be a 43-character base64url string.');
    }

    // The setup scope is granted only to Claude's connector, matching its
    // client ID and redirect URI in full.
    if (emaSetup && (client_id !== CLAUDE_MCP_CLIENT_ID || redirect_uri !== CLAUDE_MCP_REDIRECT_URI)) {
      return htmlError('Scope Not Allowed', 'The ema_issuer:manage scope is available only to Claude\'s Enterprise Managed Auth setup.');
    }

    const resolved = await resolveClient(client_id);
    if (!resolved.ok) {
      return resolved.transient
        ? htmlError('Service Unavailable', describeClientFailure(resolved))
        : htmlError('Unknown Client', describeClientFailure(resolved));
    }
    const { client } = resolved;

    if (!clientRedirectStillAllowed(client, redirect_uri)) {
      return htmlError('Redirect URI Mismatch', 'The redirect_uri does not match any registered redirect URI for this client.');
    }

    const nonce = crypto.randomUUID();
    const iss = resolveAuthorizationIssuer(req);
    // Bind the nonce to this browser (see _browser-binding.js): only a request
    // carrying the same cookie can redeem it, so a forwarded consent link is
    // inert in someone else's browser.
    const bind_cookie = `${OAUTH_BIND_COOKIE}_${nonce}`;
    const bindValue = resolveOAuthBindValue(req, bind_cookie);
    const bind_hash = await hashOAuthBindValue(bindValue);
    const prompt_create = promptAsksForCreate(p.get('prompt'));
    const nonceStored = await redisSet(`oauth:nonce:${nonce}`, { client_id, redirect_uri, code_challenge, state, iss, requested_scope, bind_cookie, bind_hash, ...(prompt_create ? { prompt_create } : {}), created_at: Date.now() }, 600);
    if (!nonceStored) {
      return htmlError('Service Unavailable', 'Authorization service is temporarily unavailable. Please try again shortly.');
    }

    // The grant page shows the client, the scopes and the Authorize button, and
    // links back here (?nonce=<n>) for the API-key path, so this page would
    // only repeat it.
    if (grantPageCanRedeem(req)) {
      const headers = new Headers({ Location: grantPageUrl(nonce, redirect_uri, prompt_create), 'Cache-Control': 'no-store' });
      headers.append('Set-Cookie', oauthBindCookieHeader(bindValue, req, bind_cookie));
      return new Response(null, { status: 302, headers });
    }
    const page = consentPage({
      ...clientDisplayInfo(client),
      client_name: client.client_name ?? 'Unknown Client',
      redirect_uri, client_id, response_type: 'code', code_challenge, code_challenge_method: 'S256', state, requested_scope, prompt_create,
    }, nonce);
    page.headers.append('Set-Cookie', oauthBindCookieHeader(bindValue, req, bind_cookie));
    return page;
  }

  if (method === 'POST') {
    let params;
    try {
      params = new URLSearchParams(await req.text());
    } catch {
      return htmlError('Bad Request', 'Could not parse form data.');
    }

    const api_key = params.get('api_key') ?? '';
    const nonce = params.get('_nonce') ?? '';
    // _js=1 is set by the inline script before building FormData — distinguishes
    // the JS/WebView path (needs JSON response) from native form submit (needs 302).
    const isXHR = params.get('_js') === '1';

    if (!nonce) {
      return htmlError('Bad Request', 'Missing session token.');
    }

    // Atomically consume CSRF nonce (GETDEL — prevents concurrent submit race).
    // All security-critical values are derived from nonceData, not from mutable
    // form fields — prevents authorization misbinding via cross-origin form POST.
    let nonceData;
    try {
      nonceData = await redisGetDel(`oauth:nonce:${nonce}`);
    } catch {
      return htmlError('Service Unavailable', 'Authorization service is temporarily unavailable. Please try again shortly.');
    }
    if (!nonceData) {
      return htmlError('Session Expired', 'Authorization session expired or is invalid. Please start over.');
    }
    // The nonce is already consumed, so a mismatched browser cannot retry it.
    if (!(await requestMatchesOAuthBinding(req, nonceData))) {
      return htmlError('Session Mismatch', 'This authorization was started in a different browser. Please start over from your MCP client in this browser.');
    }

    // Express setup needs an admin's World Monitor sign-in (/mcp-grant); an API
    // key proves no account role.
    if (nonceData.requested_scope === EMA_SETUP_SCOPE) {
      return htmlError('Sign-In Required', 'Enterprise Managed Auth setup needs an Enterprise account admin to sign in. Start setup again from Claude.');
    }

    // Authoritative values come exclusively from server-stored nonce.
    const { client_id, redirect_uri, code_challenge, state, iss } = nonceData;

    const resolved = await resolveClient(client_id);
    if (!resolved.ok) {
      // The nonce is spent, so a vendor blip on a CIMD document gets a fresh
      // one rather than sending the user back to their MCP client.
      if (resolved.transient && isClientMetadataDocumentId(client_id)) {
        const placeholder = { client_id, client_name: new URL(client_id).hostname, cimd: true };
        return retryConsent(req, nonceData, placeholder, isXHR, {
          error: 'temporarily_unavailable', message: describeClientFailure(resolved), status: 503,
        });
      }
      return resolved.transient
        ? htmlError('Service Unavailable', describeClientFailure(resolved))
        : htmlError('Unknown Client', resolved.reason === 'unknown_client' ? 'The client registration has expired. Please re-register.' : describeClientFailure(resolved));
    }
    const { client } = resolved;

    if (!clientRedirectStillAllowed(client, redirect_uri)) {
      return htmlError('Redirect URI Mismatch', 'redirect_uri does not match registered set.');
    }

    // Validate API key
    const validKeys = getOperatorKeys();
    const enterpriseKey = await timingSafeIncludes(api_key, validKeys);
    let userKey = null;
    if (!enterpriseKey && api_key.startsWith('wm_')) {
      const guard = await checkBootstrapUserApiKeyRateLimit(req);
      if (!guard.ok) return retryConsent(req, nonceData, client, isXHR, {
        error: 'temporarily_unavailable', message: guard.error, status: guard.status, headers: guard.headers,
      });
      userKey = await validateBootstrapUserApiKey(api_key);
      if (!userKey.ok && userKey.status === 503) {
        return retryConsent(req, nonceData, client, isXHR, {
          error: 'temporarily_unavailable', message: userKey.error, status: 503, headers: userKey.headers,
        });
      }
    }
    if (!enterpriseKey && !userKey?.ok) {
      return retryConsent(req, nonceData, client, isXHR, {
        error: 'invalid_key', message: 'Invalid API key. Please check and try again.', status: 400,
      });
    }

    // Issue authorization code — all fields sourced from nonceData, and
    // mcp:write requires explicit opt-in consent from the authorization form.
    const code = crypto.randomUUID();
    const approvedWrite = params.get('approve_write') === '1';
    const grantedScope = !enterpriseKey && nonceData.requested_scope === 'mcp mcp:write' && approvedWrite
      ? 'mcp mcp:write'
      : 'mcp';
    const codeData = {
      ...(!enterpriseKey ? { kind: 'user_key' } : {}),
      client_id,
      redirect_uri,
      code_challenge,
      scope: grantedScope,
      api_key_hash: await sha256Hex(api_key),
    };
    const stored = await redisSet(`oauth:code:${code}`, codeData, CODE_TTL_SECONDS);
    if (!stored) {
      return htmlError('Server Error', 'Failed to store authorization code. Please try again.');
    }

    // Reset the DCR client TTL. A CIMD client has no stored registration.
    if (!client.cimd) {
      const { cimd: _cimd, ...record } = client;
      await redisSet(`oauth:client:${client_id}`, { ...record, last_used: Date.now() }, CLIENT_TTL_SECONDS);
    }

    const redirectUrl = new URL(redirect_uri);
    redirectUrl.searchParams.set('code', code);
    if (state) redirectUrl.searchParams.set('state', state);
    // Absent only on a nonce stored before issuers were captured.
    if (iss) redirectUrl.searchParams.set('iss', iss);

    // XHR (JavaScript fetch) path: return JSON so the page can navigate the WebView.
    // Native form submit path: return 302 redirect (curl, non-JS fallback).
    if (isXHR) {
      return new Response(JSON.stringify({ location: redirectUrl.toString() }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      });
    }
    return new Response(null, {
      status: 302,
      headers: {
        Location: redirectUrl.toString(),
        'Cache-Control': 'no-store',
        'Pragma': 'no-cache',
      },
    });
  }

  return new Response(null, { status: 405, headers: { Allow: 'GET, POST, OPTIONS' } });
}
