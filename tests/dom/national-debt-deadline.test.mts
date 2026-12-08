/**
 * `getNationalDebtData` bounds its whole call with one 20 s deadline.
 *
 * nationalDebt is an on-demand bootstrap key, so its first read is a network
 * request through `ensureHydrated`. That request must sit inside the deadline:
 * the panel shows "Loading debt data" until this promise settles.
 *
 * Lives under tests/dom/ for the harness, not the DOM (see fx-panel-data).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockEnsureHydrated, mockGetNationalDebt } = vi.hoisted(() => ({
  mockEnsureHydrated: vi.fn(),
  mockGetNationalDebt: vi.fn(),
}));

vi.mock('@/services/bootstrap', () => ({
  ensureHydrated: mockEnsureHydrated,
  getHydratedData: vi.fn(() => undefined),
}));

vi.mock('@/services/generated-rpc-clients', () => ({
  EconomicServiceClient: class {
    getNationalDebt = mockGetNationalDebt;
  },
}));

vi.mock('@/services/panel-gating', () => ({ hasPremiumAccess: () => true }));

async function loadService() {
  vi.resetModules();
  return (await import('@/services/economic')).getNationalDebtData;
}

// Pay the module graph transform outside any test timeout (see fx-panel-data).
await import('@/services/economic');

const never = () => new Promise<never>(() => {});
const DEBT = { entries: [{ iso3: 'USA', debtUsd: 1 }], seededAt: '1', unavailable: false };

describe('getNationalDebtData deadline', () => {
  beforeEach(() => {
    mockEnsureHydrated.mockReset();
    mockGetNationalDebt.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('settles at 20 s when the on-demand read and every fallback stall', async () => {
    vi.useFakeTimers();
    mockEnsureHydrated.mockImplementation(never);
    mockGetNationalDebt.mockImplementation(never);
    vi.stubGlobal('fetch', vi.fn(never));
    const getNationalDebtData = await loadService();

    let settled: unknown;
    void getNationalDebtData().then((value) => { settled = value; });

    await vi.advanceTimersByTimeAsync(20_000);
    expect(settled).toEqual({ entries: [], seededAt: '', unavailable: true });
  });

  it('returns the published snapshot without another bootstrap request', async () => {
    mockEnsureHydrated.mockResolvedValue(DEBT);
    const fetchSpy = vi.fn(never);
    vi.stubGlobal('fetch', fetchSpy);
    const getNationalDebtData = await loadService();

    await expect(getNationalDebtData()).resolves.toEqual(DEBT);
    expect(mockEnsureHydrated).toHaveBeenCalledWith('nationalDebt');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockGetNationalDebt).not.toHaveBeenCalled();
  });

  it('falls back to the RPC when nothing is published, with one bootstrap read', async () => {
    mockEnsureHydrated.mockResolvedValue(undefined);
    mockGetNationalDebt.mockResolvedValue(DEBT);
    const fetchSpy = vi.fn(never);
    vi.stubGlobal('fetch', fetchSpy);
    const getNationalDebtData = await loadService();

    await expect(getNationalDebtData()).resolves.toEqual(DEBT);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockGetNationalDebt).toHaveBeenCalledTimes(1);
  });
});
