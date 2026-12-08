/**
 * Settings section for Enterprise contract-account seats
 * (src/components/EnterpriseSeatsSection.ts, server: convex/enterpriseSeats.ts).
 * The server decides membership and admin rights; the section renders what
 * listMySeats returns and routes invite/remove to the admin mutations.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EnterpriseEmaSettings, EnterpriseSeatsView } from '@/services/billing';

import { initTestI18n } from './helpers/i18n.mts';

let view: EnterpriseSeatsView | null = null;
const inviteEnterpriseMembers = vi.fn(async (_emails: string[]) => ({
  invited: [{ email: 'new@hexion.com', memberId: 'm3', status: 'created' as const }],
}));
const removeEnterpriseMember = vi.fn(async (_memberId: string) => ({ ok: true as const, status: 'removed' as const }));

let ema: EnterpriseEmaSettings | null = null;
const getEnterpriseEmaSettings = vi.fn(async () => ema);
const setEnterpriseEmaEnabled = vi.fn(async (enabled: boolean) => {
  if (ema) ema = { ...ema, enabled };
  return { enabled };
});
const addEnterpriseEmaIssuer = vi.fn(async (issuer: string) => {
  if (ema) ema = { ...ema, issuers: [...ema.issuers, { issuer, createdAt: 2 }] };
  return { status: 'added' as const };
});
const removeEnterpriseEmaIssuer = vi.fn(async (issuer: string) => {
  if (ema) ema = { ...ema, issuers: ema.issuers.filter((row) => row.issuer !== issuer) };
  return { removed: true };
});

vi.mock('@/services/billing', () => ({
  listEnterpriseSeats: async () => view,
  inviteEnterpriseMembers: (emails: string[]) => inviteEnterpriseMembers(emails),
  removeEnterpriseMember: (memberId: string) => removeEnterpriseMember(memberId),
  getEnterpriseEmaSettings: () => getEnterpriseEmaSettings(),
  setEnterpriseEmaEnabled: (enabled: boolean) => setEnterpriseEmaEnabled(enabled),
  addEnterpriseEmaIssuer: (issuer: string) => addEnterpriseEmaIssuer(issuer),
  removeEnterpriseEmaIssuer: (issuer: string) => removeEnterpriseEmaIssuer(issuer),
}));
vi.mock('@/utils/toast', () => ({ showToast: vi.fn() }));

const { EnterpriseSeatsSection } = await import('@/components/EnterpriseSeatsSection');

function adminView(overrides: Partial<EnterpriseSeatsView> = {}): EnterpriseSeatsView {
  return {
    accountName: 'Hexion',
    isAdmin: true,
    seatCap: 5,
    seatsUsed: 3,
    contractEnd: Date.UTC(2027, 10, 2),
    contractEnded: false,
    seats: [
      { memberId: 'm1', email: 'admin@hexion.com', status: 'active', role: 'admin', isSelf: true, invitedAt: 1, joinedAt: 1, inviteExpiresAt: null, emailFailed: false },
      { memberId: 'm2', email: 'analyst@hexion.com', status: 'active', role: 'member', isSelf: false, invitedAt: 1, joinedAt: 1, inviteExpiresAt: null, emailFailed: false },
      { memberId: 'm4', email: 'pending@hexion.com', status: 'pending', role: 'member', isSelf: false, invitedAt: 1, joinedAt: null, inviteExpiresAt: Date.UTC(2026, 10, 20), emailFailed: false },
    ],
    ...overrides,
  };
}

let overlay: HTMLElement;

beforeAll(async () => {
  await initTestI18n();
});
let section: InstanceType<typeof EnterpriseSeatsSection>;

beforeEach(() => {
  overlay = document.createElement('div');
  overlay.innerHTML = '<div id="usEnterpriseSeats"></div>';
  document.body.appendChild(overlay);
  section = new EnterpriseSeatsSection(overlay);
  vi.stubGlobal('confirm', vi.fn(() => true));
});

afterEach(() => {
  overlay.remove();
  view = null;
  ema = null;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('EnterpriseSeatsSection', () => {
  it('renders nothing before the server answers and for non-members', async () => {
    expect(section.renderContent()).toBe('');
    view = null;
    await section.load();
    expect(section.renderContent()).toBe('');
  });

  it('shows the admin the roster, seat count and invite form; no remove button on their own seat', async () => {
    view = adminView();
    await section.load();
    const root = overlay.querySelector('#usEnterpriseSeats')!;
    expect(root.textContent).toContain('Hexion Enterprise seats');
    expect(root.textContent).toContain('3 / 5 used');
    expect(root.querySelectorAll('.enterprise-seat-item')).toHaveLength(3);
    const buttons = [...root.querySelectorAll<HTMLButtonElement>('.enterprise-seat-remove-btn')];
    expect(buttons.map((b) => [b.dataset.memberId, b.textContent])).toEqual([['m2', 'Remove'], ['m4', 'Withdraw']]);
    expect(root.querySelector<HTMLInputElement>('.enterprise-seats-email-input')!.disabled).toBe(false);
  });

  it('disables inviting when every seat is used or the contract has ended', async () => {
    view = adminView({ seatsUsed: 5 });
    await section.load();
    expect(overlay.querySelector<HTMLButtonElement>('.enterprise-seats-invite-btn')!.disabled).toBe(true);
    view = adminView({ contractEnded: true });
    await section.load();
    expect(overlay.querySelector<HTMLButtonElement>('.enterprise-seats-invite-btn')!.disabled).toBe(true);
    expect(overlay.textContent).toContain('contract has ended');
  });

  it('shows members the account and seat count but no roster or controls', async () => {
    view = adminView({ isAdmin: false, seats: [] });
    await section.load();
    expect(overlay.textContent).toContain('Your account admin adds and removes people');
    expect(overlay.querySelector('.enterprise-seats-invite-form')).toBeNull();
    expect(overlay.querySelector('.enterprise-seat-remove-btn')).toBeNull();
  });

  it('invites the typed address and refreshes', async () => {
    view = adminView();
    await section.load();
    overlay.querySelector<HTMLInputElement>('.enterprise-seats-email-input')!.value = ' new@hexion.com ';
    await section.handleInvite();
    expect(inviteEnterpriseMembers).toHaveBeenCalledWith(['new@hexion.com']);
  });

  it('tells the admin when an invite email was not sent', async () => {
    const base = adminView();
    view = adminView({ seats: base.seats.map((seat) => (seat.memberId === 'm4' ? { ...seat, emailFailed: true } : seat)) });
    await section.load();
    expect(overlay.textContent).toContain('The invite email could not be sent');
  });

  it('restores the invite form at once and refreshes after a load already in flight', async () => {
    view = adminView();
    await section.load();
    let release: () => void = () => {};
    const slow = new Promise<void>((resolve) => { release = resolve; });
    const billing = await import('@/services/billing');
    const spy = vi.spyOn(billing, 'listEnterpriseSeats');
    const stale = view;
    spy.mockImplementationOnce(async () => { await slow; return stale; });
    const inFlight = section.load();

    overlay.querySelector<HTMLInputElement>('.enterprise-seats-email-input')!.value = 'new@hexion.com';
    view = adminView({ seatsUsed: 4 });
    await section.handleInvite();
    const btn = overlay.querySelector<HTMLButtonElement>('.enterprise-seats-invite-btn')!;
    expect(btn.textContent).toBe('Invite');
    expect(btn.disabled).toBe(false);
    expect(overlay.querySelector<HTMLInputElement>('.enterprise-seats-email-input')!.value).toBe('');

    release();
    await inFlight;
    await vi.waitFor(() => expect(overlay.textContent).toContain('4 / 5 used'));
  });

  it('shows the seat-cap rejection in plain words', async () => {
    view = adminView();
    await section.load();
    inviteEnterpriseMembers.mockRejectedValueOnce(Object.assign(new Error('x'), { data: { kind: 'SEAT_CAP_REACHED' } }));
    overlay.querySelector<HTMLInputElement>('.enterprise-seats-email-input')!.value = 'new@hexion.com';
    await section.handleInvite();
    expect(overlay.textContent).toContain('All seats are in use');
  });

  it('removes a member after confirmation', async () => {
    view = adminView();
    await section.load();
    await section.handleRemove('m2');
    expect(globalThis.confirm).toHaveBeenCalledWith(expect.stringContaining('analyst@hexion.com'));
    expect(removeEnterpriseMember).toHaveBeenCalledWith('m2');
  });

  it('escapes emails from the server', async () => {
    view = adminView({
      seats: [{ memberId: 'x', email: '<img src=x onerror=alert(1)>@hexion.com', status: 'pending', role: 'member', isSelf: false, invitedAt: 1, joinedAt: null, inviteExpiresAt: null, emailFailed: false }],
    });
    await section.load();
    expect(overlay.querySelector('img')).toBeNull();
  });
});

describe('EnterpriseSeatsSection — sign in from Claude', () => {
  const ISSUER = 'https://identity.anthropic.com/issuers/acme';
  const OTHER_ISSUER = 'https://identity.anthropic.com/issuers/other';
  const root = () => overlay.querySelector('#usEnterpriseSeats')!;
  const emaBlock = () => root().querySelector('.enterprise-ema-section');

  it('shows the admin the status, tenant ID, guide link and trusted issuers', async () => {
    view = adminView();
    ema = { tenantId: 'acct_123', enabled: true, issuers: [{ issuer: ISSUER, createdAt: 1 }] };
    await section.load();
    const block = emaBlock()!;
    expect(block.textContent).toContain('Sign in from Claude');
    expect(block.textContent).toContain('acct_123');
    expect([...block.querySelectorAll('.enterprise-ema-issuer code')].map((n) => n.textContent)).toEqual([ISSUER]);
    expect(block.querySelector<HTMLAnchorElement>('a')!.href).toBe('https://www.worldmonitor.app/docs/enterprise-managed-auth');
    // Desktop opens it in the OS browser only through the legal-link handoff.
    expect(block.querySelector('a')!.hasAttribute('data-legal-link')).toBe(true);
    expect(block.querySelector('.enterprise-ema-toggle-btn')!.textContent).toBe('Turn off');
  });

  it('is hidden from members and never loads their settings', async () => {
    view = adminView({ isAdmin: false });
    await section.load();
    expect(emaBlock()).toBeNull();
    expect(getEnterpriseEmaSettings).not.toHaveBeenCalled();
  });

  it('turns on, adds and removes issuers through the admin mutations', async () => {
    view = adminView();
    ema = { tenantId: 'acct_123', enabled: false, issuers: [] };
    await section.load();
    expect(emaBlock()!.textContent).toContain('No issuers yet');

    await section.handleEmaToggle();
    expect(setEnterpriseEmaEnabled).toHaveBeenCalledWith(true);
    expect(emaBlock()!.querySelector('.enterprise-ema-toggle-btn')!.textContent).toBe('Turn off');

    root().querySelector<HTMLInputElement>('.enterprise-ema-issuer-input')!.value = `  ${ISSUER} `;
    await section.handleEmaAdd();
    expect(addEnterpriseEmaIssuer).toHaveBeenCalledWith(ISSUER);
    expect(root().querySelector<HTMLInputElement>('.enterprise-ema-issuer-input')!.value).toBe('');
    expect(emaBlock()!.querySelectorAll('.enterprise-ema-issuer')).toHaveLength(1);

    await section.handleEmaRemove(ISSUER);
    expect(removeEnterpriseEmaIssuer).toHaveBeenCalledWith(ISSUER);
    expect(emaBlock()!.querySelectorAll('.enterprise-ema-issuer')).toHaveLength(0);
  });

  it('asks before turning off and changes nothing when declined', async () => {
    view = adminView();
    ema = { tenantId: 'acct_123', enabled: true, issuers: [] };
    await section.load();
    vi.stubGlobal('confirm', vi.fn(() => false));
    await section.handleEmaToggle();
    expect(setEnterpriseEmaEnabled).not.toHaveBeenCalled();
  });

  it('keeps a pasted issuer while the admin turns EMA on or removes another issuer', async () => {
    view = adminView();
    ema = { tenantId: 'acct_123', enabled: false, issuers: [{ issuer: OTHER_ISSUER, createdAt: 1 }] };
    await section.load();
    const input = () => root().querySelector<HTMLInputElement>('.enterprise-ema-issuer-input')!;
    input().value = ISSUER;
    await section.handleEmaToggle();
    expect(input().value).toBe(ISSUER);
    await section.handleEmaRemove(OTHER_ISSUER);
    expect(input().value).toBe(ISSUER);
  });

  it('explains a refused issuer and keeps what the admin typed', async () => {
    view = adminView();
    ema = { tenantId: 'acct_123', enabled: true, issuers: [] };
    await section.load();
    addEnterpriseEmaIssuer.mockRejectedValueOnce(Object.assign(new Error('x'), { data: { kind: 'EMA_ISSUER_IN_USE' } }));
    root().querySelector<HTMLInputElement>('.enterprise-ema-issuer-input')!.value = ISSUER;
    await section.handleEmaAdd();
    expect(emaBlock()!.textContent).toContain('Another World Monitor account already trusts this issuer');
    expect(root().querySelector<HTMLInputElement>('.enterprise-ema-issuer-input')!.value).toBe(ISSUER);
  });

  it('ignores a stale concurrent loadEma response that resolves after a newer EMA toggle', async () => {
    view = adminView();
    ema = { tenantId: 'acct_123', enabled: false, issuers: [] };
    await section.load();

    let releaseStaleEma: (value: EnterpriseEmaSettings) => void = () => {};
    getEnterpriseEmaSettings.mockImplementationOnce(
      () => new Promise<EnterpriseEmaSettings>((resolve) => { releaseStaleEma = resolve; }),
    );
    const staleLoad = section.load();
    await vi.waitFor(() => expect(getEnterpriseEmaSettings).toHaveBeenCalledTimes(2));

    await section.handleEmaToggle();
    expect(emaBlock()!.querySelector('.enterprise-ema-toggle-btn')!.textContent).toBe('Turn off');

    releaseStaleEma({ tenantId: 'acct_123', enabled: false, issuers: [] });
    await staleLoad;
    expect(emaBlock()!.querySelector('.enterprise-ema-toggle-btn')!.textContent).toBe('Turn off');
  });

  it('clears a stale EMA error once a subsequent reload succeeds', async () => {
    view = adminView();
    ema = { tenantId: 'acct_123', enabled: true, issuers: [] };
    getEnterpriseEmaSettings.mockRejectedValueOnce(new Error('transient'));
    await section.load();
    expect(emaBlock()!.textContent).toContain('Could not load');

    await section.load();
    expect(emaBlock()!.textContent).not.toContain('Could not load');
    expect(emaBlock()!.textContent).toContain('acct_123');
  });

  it('keeps an unsaved issuer draft and restores focus across background refreshes and seat removals', async () => {
    view = adminView();
    ema = { tenantId: 'acct_123', enabled: true, issuers: [] };
    await section.load();
    const input = () => root().querySelector<HTMLInputElement>('.enterprise-ema-issuer-input')!;
    input().value = ISSUER;
    input().focus();
    input().setSelectionRange(5, 10);

    await section.load();
    expect(input().value).toBe(ISSUER);
    expect(document.activeElement).toBe(input());
    expect(input().selectionStart).toBe(5);
    expect(input().selectionEnd).toBe(10);

    await section.handleRemove('m2');
    expect(input().value).toBe(ISSUER);

    section.setEmaDraft(OTHER_ISSUER);
    expect(section.renderContent()).toContain(OTHER_ISSUER);
  });

  it('does not clear a new draft if an earlier issuer add resolves after an account switch', async () => {
    view = adminView();
    ema = { tenantId: 'acct_123', enabled: true, issuers: [] };
    await section.load();

    let finishAdd: () => void = () => {};
    addEnterpriseEmaIssuer.mockImplementationOnce(
      () => new Promise<{ status: 'added' }>((resolve) => { finishAdd = () => resolve({ status: 'added' }); }),
    );
    root().querySelector<HTMLInputElement>('.enterprise-ema-issuer-input')!.value = ISSUER;
    const staleAdd = section.handleEmaAdd();

    section.resetForAccountChange();
    await section.load();
    root().querySelector<HTMLInputElement>('.enterprise-ema-issuer-input')!.value = OTHER_ISSUER;
    section.setEmaDraft(OTHER_ISSUER);

    finishAdd();
    await staleAdd;
    expect(root().querySelector<HTMLInputElement>('.enterprise-ema-issuer-input')!.value).toBe(OTHER_ISSUER);
  });
});
