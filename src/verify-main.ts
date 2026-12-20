/**
 * `/verify` page bootstrap (#9092): paste a claim, see who is reporting it.
 *
 * Each check searches every fresh headline in WorldMonitor's feed caches for
 * the claim's words, then builds the same evidence card the verify_claim MCP
 * tool returns, in the browser. It works signed out. The claim lives in
 * `?claim=` so a result can be shared as a link.
 */
import './bootstrap/abort-signal-fallbacks';
import './bootstrap/dom-fallbacks';
import './bootstrap/first-touch-page';
import {
  renderClaimCardHtml,
  renderFactChecksHtml,
  renderPhysicalVerificationHtml,
} from '@/components/claim-card';
import {
  CLAIM_MAX_CHARS,
  PHYSICAL_CLAIM_TIME_ERROR,
  checkClaim,
  fetchClaimSearch,
  fetchFactChecks,
  fetchPhysicalVerification,
  isSupportedClaimedAtMs,
  normalizeClaim,
  sanitizePhysicalOptions,
  unavailablePhysicalResult,
  type ClaimSearch,
  type PhysicalVerificationOptions,
} from '@/services/verify-claim';
import { isImeEnter, setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { safeStorageGet } from '@/utils/safe-storage';

if (safeStorageGet('worldmonitor-theme') === 'light') document.documentElement.dataset.theme = 'light';

const form = document.getElementById('verifyForm') as HTMLFormElement;
const input = document.getElementById('claimInput') as HTMLTextAreaElement;
const latInput = document.getElementById('claimLat') as HTMLInputElement | null;
const lonInput = document.getElementById('claimLon') as HTMLInputElement | null;
const timeInput = document.getElementById('claimTime') as HTMLInputElement | null;
const mediaInput = document.getElementById('claimMediaUrls') as HTMLTextAreaElement | null;
const physicalOptionsDetails = document.getElementById('physicalOptions') as HTMLDetailsElement | null;
const submit = document.getElementById('verifySubmit') as HTMLButtonElement;
const status = document.getElementById('digestStatus') as HTMLParagraphElement;
const result = document.getElementById('result') as HTMLDivElement;

input.maxLength = CLAIM_MAX_CHARS;

// Only the latest check may touch the page: a slow earlier search must not
// paint over a newer one, or over a URL with no claim. The status line has its
// own counter, so only the latest search to start may write it.
let latestRun = 0;
let latestStatus = 0;
let activeController: AbortController | null = null;
let preservedClaimedAt: { formattedValue: string; exactMs: number } | null = null;
let preservedRejectedTime: { error: string; rawParam: string } | null = null;

const clearPreservedTimeState = (): void => {
  preservedClaimedAt = null;
  preservedRejectedTime = null;
};

timeInput?.addEventListener('input', clearPreservedTimeState);
timeInput?.addEventListener('change', clearPreservedTimeState);

const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/;

function hasValidIsoCalendarDate(value: string): boolean {
  const match = ISO_DATE_PREFIX_RE.exec(value);
  if (!match) return true;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() + 1 === month &&
    probe.getUTCDate() === day
  );
}

type ResolvedPhysicalOptions = {
  readonly options: PhysicalVerificationOptions;
  readonly timeError: string | null;
  readonly rawRejectedTime?: string;
};

function parseFiniteInput(el: HTMLInputElement | null): number | undefined {
  const raw = el?.value.trim() ?? '';
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function formatDatetimeLocalValue(ms: number): string {
  const d = new Date(ms);
  const pad = (v: number) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function resolveClaimedAtValue(
  raw: string | null,
  allowEpochMs: boolean,
): { ms?: number; displayMs?: number; timeError: string | null } {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return { timeError: null };
  if (!hasValidIsoCalendarDate(trimmed)) {
    return { timeError: PHYSICAL_CLAIM_TIME_ERROR };
  }
  const parsed =
    allowEpochMs && /^-?\d+$/.test(trimmed) ? Number(trimmed) : Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    return { timeError: PHYSICAL_CLAIM_TIME_ERROR };
  }
  const truncMs = Math.trunc(parsed);
  if (!isSupportedClaimedAtMs(truncMs)) {
    return { displayMs: truncMs, timeError: PHYSICAL_CLAIM_TIME_ERROR };
  }
  return { ms: truncMs, displayMs: truncMs, timeError: null };
}

function readPhysicalOptionsFromForm(): ResolvedPhysicalOptions {
  const lat = parseFiniteInput(latInput);
  const lon = parseFiniteInput(lonInput);
  const rawTime = timeInput?.value.trim() ?? '';
  const timeResolution: { ms?: number; timeError: string | null; rawRejectedTime?: string } =
    preservedRejectedTime !== null
      ? { timeError: preservedRejectedTime.error, rawRejectedTime: preservedRejectedTime.rawParam }
      : rawTime
        ? preservedClaimedAt && rawTime === preservedClaimedAt.formattedValue && isSupportedClaimedAtMs(preservedClaimedAt.exactMs)
          ? { ms: preservedClaimedAt.exactMs, timeError: null }
          : (() => {
              const r = resolveClaimedAtValue(rawTime, false);
              return r.timeError ? { timeError: r.timeError, rawRejectedTime: rawTime } : { ms: r.ms, timeError: null };
            })()
        : { timeError: null };
  const mediaUrls = (mediaInput?.value ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return {
    options: sanitizePhysicalOptions({
      lat,
      lon,
      claimedAtMs: timeResolution.ms,
      mediaUrls,
    }),
    timeError: timeResolution.timeError,
    ...(timeResolution.rawRejectedTime !== undefined ? { rawRejectedTime: timeResolution.rawRejectedTime } : {}),
  };
}

function syncUrlWithRun(text: string, resolved: ResolvedPhysicalOptions): void {
  const { options } = resolved;
  const url = new URL(location.href);
  url.searchParams.set('claim', text);
  url.searchParams.delete('lat');
  url.searchParams.delete('lon');
  url.searchParams.delete('claimed_at');
  url.searchParams.delete('media');
  if (options.lat !== undefined && options.lon !== undefined) {
    url.searchParams.set('lat', String(options.lat));
    url.searchParams.set('lon', String(options.lon));
  }
  if (options.claimedAtMs !== undefined) {
    url.searchParams.set('claimed_at', String(options.claimedAtMs));
  } else if (resolved.rawRejectedTime) {
    url.searchParams.set('claimed_at', resolved.rawRejectedTime);
  }
  for (const mediaUrl of options.mediaUrls ?? []) {
    url.searchParams.append('media', mediaUrl);
  }
  history.pushState(null, '', url);
}

function showCounts(search: ClaimSearch | null, statusId: number): void {
  if (statusId !== latestStatus) return;
  status.textContent = search ? describeSearch(search) : 'The live headlines are unavailable right now.';
}

/** The status line with no claim: an empty claim returns only the counts. */
function loadCounts(): void {
  const statusId = ++latestStatus;
  fetchClaimSearch('').then((search) => showCounts(search, statusId), () => showCounts(null, statusId));
}

function describeSearch(search: ClaimSearch): string {
  const age = search.readAt ? Math.round((Date.now() - Date.parse(search.readAt)) / 60_000) : NaN;
  const updated = Number.isFinite(age) && age >= 0 ? `, updated ${age < 1 ? 'just now' : `${age} min ago`}` : '';
  return `Searching ${search.searched.toLocaleString('en-US')} live headlines from ${search.feeds} feeds${updated}.`;
}

function resetSubmit(): void {
  submit.disabled = false;
  submit.textContent = 'Check coverage';
}

async function run(
  claim: string,
  { push, resolvedOptions }: { push: boolean; resolvedOptions?: ResolvedPhysicalOptions },
): Promise<void> {
  const runId = ++latestRun;
  activeController?.abort();
  activeController = new AbortController();
  const signal = activeController.signal;

  const text = normalizeClaim(claim);
  if (!text) {
    result.replaceChildren();
    resetSubmit();
    loadCounts();
    return;
  }
  const resolved = resolvedOptions ?? readPhysicalOptionsFromForm();
  if (push) {
    syncUrlWithRun(text, resolved);
  }
  submit.disabled = true;
  submit.textContent = 'Checking…';
  // #9094 & #11764: published fact-checks and physical corroboration run in parallel
  // beside the headline search and hydrate their own slots independently.
  setTrustedHtml(
    result,
    trustedHtml(
      '<div id="headlineCoverage"><p class="vc-note">Searching live headlines…</p></div><div id="physicalVerification"></div><div id="factChecks"></div>',
      'static result slot containers',
    ),
  );
  const coverageSlot = document.getElementById('headlineCoverage') as HTMLDivElement;
  const physSlot = document.getElementById('physicalVerification') as HTMLDivElement;
  const factSlot = document.getElementById('factChecks') as HTMLDivElement;

  if (resolved.timeError) {
    setTrustedHtml(
      physSlot,
      trustedHtml(
        renderPhysicalVerificationHtml(unavailablePhysicalResult(resolved.timeError)),
        'physical date validation error card escapes error text',
      ),
    );
  } else {
    setTrustedHtml(physSlot, trustedHtml(renderPhysicalVerificationHtml(null), 'static physical loading state'));
    void fetchPhysicalVerification(text, resolved.options, signal).then((physical) => {
      if (runId !== latestRun) return;
      setTrustedHtml(
        physSlot,
        trustedHtml(
          renderPhysicalVerificationHtml(physical),
          'physical panel escapes every observation, provenance, and trace field',
        ),
      );
    });
  }

  setTrustedHtml(factSlot, trustedHtml(renderFactChecksHtml(null), 'static loading text'));
  void fetchFactChecks(text, signal).then((found) => {
    if (runId !== latestRun) return;
    setTrustedHtml(
      factSlot,
      trustedHtml(renderFactChecksHtml(found), 'fact-check card escapes every fact-check string'),
    );
  });

  const statusId = ++latestStatus;
  try {
    const search = await fetchClaimSearch(text, signal);
    showCounts(search, statusId);
    if (runId !== latestRun) return;
    setTrustedHtml(
      coverageSlot,
      trustedHtml(renderClaimCardHtml(checkClaim(text, search)), 'claim card escapes every headline and claim string'),
    );
  } catch {
    showCounts(null, statusId);
    if (runId !== latestRun) return;
    coverageSlot.replaceChildren();
    const error = document.createElement('p');
    error.className = 'vc-error';
    error.setAttribute('role', 'alert');
    error.textContent = 'The live headlines could not be searched. Try again in a moment.';
    coverageSlot.append(error);
  } finally {
    if (runId === latestRun) resetSubmit();
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  void run(input.value, { push: true });
});

input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    if (isImeEnter(event)) return;
    form.requestSubmit();
  }
});

function runFromLocation(): void {
  const params = new URLSearchParams(location.search);
  const claim = params.get('claim') ?? '';
  input.value = normalizeClaim(claim);
  const latParam = params.get('lat');
  const lonParam = params.get('lon');
  const claimedAtParam = params.get('claimed_at');
  const hasCoordParams =
    latParam !== null && lonParam !== null && latParam.trim() !== '' && lonParam.trim() !== '';
  const mediaParams = params.getAll('media').map((m) => m.trim()).filter(Boolean);
  const timeResolution = resolveClaimedAtValue(claimedAtParam, true);
  const cleanOpts = sanitizePhysicalOptions({
    lat: hasCoordParams ? Number(latParam) : undefined,
    lon: hasCoordParams ? Number(lonParam) : undefined,
    claimedAtMs: timeResolution.ms,
    mediaUrls: mediaParams,
  });
  if (latInput) latInput.value = cleanOpts.lat !== undefined ? String(cleanOpts.lat) : '';
  if (lonInput) lonInput.value = cleanOpts.lon !== undefined ? String(cleanOpts.lon) : '';
  if (cleanOpts.claimedAtMs !== undefined) {
    const formatted = formatDatetimeLocalValue(cleanOpts.claimedAtMs);
    if (timeInput) timeInput.value = formatted;
    preservedClaimedAt = { formattedValue: timeInput?.value ?? formatted, exactMs: cleanOpts.claimedAtMs };
    preservedRejectedTime = null;
  } else if (timeResolution.timeError !== null) {
    if (timeInput) {
      timeInput.value =
        timeResolution.displayMs !== undefined ? formatDatetimeLocalValue(timeResolution.displayMs) : '';
    }
    preservedClaimedAt = null;
    preservedRejectedTime = { error: timeResolution.timeError, rawParam: (claimedAtParam ?? '').trim() };
  } else {
    if (timeInput) timeInput.value = '';
    preservedClaimedAt = null;
    preservedRejectedTime = null;
  }
  if (mediaInput) mediaInput.value = cleanOpts.mediaUrls.join('\n');
  if (physicalOptionsDetails) {
    physicalOptionsDetails.open =
      cleanOpts.lat !== undefined ||
      cleanOpts.claimedAtMs !== undefined ||
      timeResolution.timeError !== null ||
      cleanOpts.mediaUrls.length > 0;
  }
  void run(claim, {
    push: false,
    resolvedOptions: { options: cleanOpts, timeError: timeResolution.timeError },
  });
}

window.addEventListener('popstate', runFromLocation);

runFromLocation();
