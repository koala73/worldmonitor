/**
 * Enterprise account seats in Settings: the account admin invites people by
 * email, sees every seat and removes members or pending invites. Other
 * members see the account name and seat count. Hidden for everyone else.
 * The admin also manages Enterprise Managed Auth (sign in from Claude): the
 * on/off switch, the trusted Claude issuer URLs and the tenant ID.
 * Server side: convex/enterpriseSeats.ts.
 */

import { escapeHtml } from '@/utils/sanitize';
import { setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { showToast } from '@/utils/toast';
import { LEGAL_LINK_ATTR } from '@/utils/legal-links';
import {
  addEnterpriseEmaIssuer,
  getEnterpriseEmaSettings,
  inviteEnterpriseMembers,
  listEnterpriseSeats,
  removeEnterpriseEmaIssuer,
  removeEnterpriseMember,
  setEnterpriseEmaEnabled,
  type EnterpriseEmaSettings,
  type EnterpriseSeat,
  type EnterpriseSeatsView,
} from '@/services/billing';
import { businessInviteErrorKind } from '@/services/business-invite-capture';
import { t } from '@/services/i18n';

/** Server error code to the catalogue key of its copy. */
const ERROR_COPY: Record<string, string> = {
  SEAT_CAP_REACHED: 'settings.account.enterpriseSeats.errors.seatCap',
  INVITEE_DOMAIN_NOT_CORPORATE: 'settings.account.enterpriseSeats.errors.inviteeDomain',
  CANNOT_INVITE_SELF: 'settings.account.enterpriseSeats.errors.self',
  CONTRACT_ENDED: 'settings.account.enterpriseSeats.errors.contractEnded',
  NOT_ACCOUNT_ADMIN: 'settings.account.enterpriseSeats.errors.notAdmin',
  CANNOT_REMOVE_SELF: 'settings.account.enterpriseSeats.errors.removeSelf',
  TOO_MANY_EMAILS: 'settings.account.enterpriseSeats.errors.tooMany',
  INVITE_RATE_LIMITED: 'settings.account.enterpriseSeats.errors.rateLimited',
  EMA_ISSUER_INVALID: 'settings.account.enterpriseSeats.ema.errors.invalid',
  EMA_ISSUER_IN_USE: 'settings.account.enterpriseSeats.ema.errors.inUse',
  EMA_ISSUER_LIMIT: 'settings.account.enterpriseSeats.ema.errors.limit',
};

const EMA_GUIDE_URL = 'https://www.worldmonitor.app/docs/enterprise-managed-auth';

function errorMessage(err: unknown, fallbackKey: string): string {
  const kind = businessInviteErrorKind(err);
  return t((kind && ERROR_COPY[kind]) || fallbackKey);
}

const SCALE = 'var(--wm-panel-effective-scale, 1)';

export class EnterpriseSeatsSection {
  // `undefined` = not asked yet, `null` = asked and not a member.
  private view: EnterpriseSeatsView | null | undefined;
  private loading = false;
  // A refresh asked for while a load is in flight runs once it settles, so an
  // invite or removal is never shown against an older roster.
  private reloadQueued = false;
  private error = '';
  private accountGeneration = 0;
  private readonly removingIds = new Set<string>();
  // Enterprise Managed Auth, loaded for the admin only.
  private ema: EnterpriseEmaSettings | null | undefined;
  private emaGeneration = 0;
  private emaBusy = false;
  private emaError = '';
  // The issuer being added, kept so a refused add does not clear the input.
  private emaDraft = '';

  /** `overlay` is the settings modal root; content renders into `#usEnterpriseSeats`. */
  constructor(private readonly overlay: HTMLElement) {}

  setEmaDraft(value: string): void {
    this.emaDraft = value;
  }

  private captureEmaDraft(): void {
    const input = this.overlay.querySelector<HTMLInputElement>('.enterprise-ema-issuer-input');
    if (input) this.emaDraft = input.value;
  }

  resetForAccountChange(): void {
    this.accountGeneration += 1;
    this.emaGeneration += 1;
    this.view = undefined;
    this.loading = false;
    this.reloadQueued = false;
    this.error = '';
    this.removingIds.clear();
    this.ema = undefined;
    this.emaBusy = false;
    this.emaError = '';
    this.emaDraft = '';
    this.renderInPlace(false);
  }

  async load(): Promise<void> {
    if (this.loading) {
      this.reloadQueued = true;
      return;
    }
    const generation = this.accountGeneration;
    const emaGenAtStart = this.emaGeneration;
    this.loading = true;
    this.error = '';
    try {
      const view = await listEnterpriseSeats();
      if (generation !== this.accountGeneration) return;
      this.view = view;
      if (view?.isAdmin) {
        // Do not overwrite an in-flight or newer EMA mutation with a stale fetch.
        if (!this.emaBusy && emaGenAtStart === this.emaGeneration) {
          await this.loadEma(generation, emaGenAtStart);
        }
      } else {
        this.ema = null;
        this.emaError = '';
      }
    } catch (err) {
      if (generation !== this.accountGeneration) return;
      // Keep a confirmed view on a failed refresh; the error shows inside it.
      this.error = errorMessage(err, 'settings.account.enterpriseSeats.loadFailed');
    } finally {
      if (generation === this.accountGeneration) {
        this.loading = false;
        this.renderInPlace();
        if (this.reloadQueued) {
          this.reloadQueued = false;
          void this.load();
        }
      }
    }
  }

  private async loadEma(generation: number, emaGeneration = this.emaGeneration): Promise<void> {
    try {
      const ema = await getEnterpriseEmaSettings();
      if (generation !== this.accountGeneration || emaGeneration !== this.emaGeneration) return;
      this.ema = ema;
      this.emaError = '';
    } catch (err) {
      if (generation !== this.accountGeneration || emaGeneration !== this.emaGeneration) return;
      this.emaError = errorMessage(err, 'settings.account.enterpriseSeats.ema.errors.loadFailed');
    }
  }

  renderInPlace(preserveDraft = true): void {
    const container = this.overlay.querySelector('#usEnterpriseSeats');
    if (!container) return;
    let focusRestore: { start: number | null; end: number | null; direction: 'forward' | 'backward' | 'none' | null } | null = null;
    if (preserveDraft) {
      const existing = container.querySelector<HTMLInputElement>('.enterprise-ema-issuer-input');
      if (existing) {
        this.emaDraft = existing.value;
        if (document.activeElement === existing) {
          focusRestore = {
            start: existing.selectionStart,
            end: existing.selectionEnd,
            direction: existing.selectionDirection,
          };
        }
      }
    }
    setTrustedHtml(container, trustedHtml(this.renderContent(), 'enterprise seats section'));
    if (focusRestore) {
      const replacement = container.querySelector<HTMLInputElement>('.enterprise-ema-issuer-input');
      if (replacement && !replacement.disabled) {
        replacement.focus({ preventScroll: true });
        if (focusRestore.start !== null && focusRestore.end !== null) {
          try {
            replacement.setSelectionRange(focusRestore.start, focusRestore.end, focusRestore.direction ?? undefined);
          } catch {
            // Some input types/engines disallow setSelectionRange; focus is still restored.
          }
        }
      }
    }
  }

  renderContent(): string {
    const view = this.view;
    if (!view) return '';
    const full = view.seatsUsed >= view.seatCap;
    const header = `
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;">
        <div style="font-size:calc(13px * ${SCALE});font-weight:600;color:#fff;">${escapeHtml(t('settings.account.enterpriseSeats.heading', { account: view.accountName }))}</div>
        <div style="font-size:calc(11px * ${SCALE});color:#888;">${escapeHtml(t('settings.account.seats.used', { used: String(view.seatsUsed), cap: String(view.seatCap) }))}</div>
      </div>`;
    const errorLine = this.error
      ? `<div style="font-size:calc(12px * ${SCALE});color:#ef4444;margin-bottom:12px;">${escapeHtml(this.error)}</div>`
      : '';

    if (!view.isAdmin) {
      return `
        <div class="enterprise-seats-section" style="margin-top:16px;padding:14px 16px;border:1px solid #1a1a1a;border-radius:6px;background:#0d0d0d;">
          ${header}
          <div style="font-size:calc(12px * ${SCALE});color:#999;">${escapeHtml(t('settings.account.enterpriseSeats.memberHint'))}</div>
          ${errorLine}
        </div>`;
    }

    const canInvite = !view.contractEnded && !full;
    const hint = t(view.contractEnded
      ? 'settings.account.enterpriseSeats.errors.contractEnded'
      : full
        ? 'settings.account.enterpriseSeats.hintFull'
        : 'settings.account.enterpriseSeats.hintOpen');

    return `
      <div class="enterprise-seats-section" style="margin-top:16px;padding:14px 16px;border:1px solid #1a1a1a;border-radius:6px;background:#0d0d0d;">
        ${header}
        <div style="font-size:calc(12px * ${SCALE});color:#999;margin-bottom:12px;">${escapeHtml(hint)}</div>
        <div class="enterprise-seats-invite-form" style="display:flex;gap:8px;margin-bottom:12px;">
          <input type="email" class="enterprise-seats-email-input" aria-label="${escapeHtml(t('settings.account.enterpriseSeats.emailLabel'))}" placeholder="colleague@company.com" style="flex:1;min-width:0;padding:8px 10px;background:#111;border:1px solid #1a1a1a;border-radius:4px;color:#fff;font-size:calc(13px * ${SCALE});" ${canInvite ? '' : 'disabled'} />
          <button class="btn btn-primary enterprise-seats-invite-btn" ${canInvite ? '' : 'disabled'}>${escapeHtml(t('settings.account.seats.invite'))}</button>
        </div>
        ${errorLine}
        <div>${view.seats.map((seat) => this.renderSeat(seat)).join('')}</div>
        ${this.renderEma()}
      </div>`;
  }

  private renderEma(): string {
    const ema = this.ema;
    const errorLine = this.emaError
      ? `<div style="font-size:calc(var(--fs-body) * ${SCALE});color:#ef4444;margin-top:8px;">${escapeHtml(this.emaError)}</div>`
      : '';
    if (!ema) return errorLine ? `<div class="enterprise-ema-section" style="margin-top:16px;">${errorLine}</div>` : '';
    const busy = this.emaBusy ? 'disabled' : '';
    const status = ema.enabled
      ? `<span style="font-size:calc(var(--fs-sm) * ${SCALE});color:#22c55e;">${escapeHtml(t('settings.account.enterpriseSeats.ema.statusOn'))}</span>`
      : `<span style="font-size:calc(var(--fs-sm) * ${SCALE});color:#888;">${escapeHtml(t('settings.account.enterpriseSeats.ema.statusOff'))}</span>`;
    const issuers = ema.issuers.length
      ? ema.issuers.map((row) => `
        <div class="enterprise-ema-issuer" style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 10px;border:1px solid #1a1a1a;border-radius:var(--radius-sm);margin-bottom:6px;">
          <code style="font-size:calc(var(--fs-body) * ${SCALE});color:#ddd;overflow-wrap:anywhere;min-width:0;">${escapeHtml(row.issuer)}</code>
          <button class="btn btn-ghost enterprise-ema-remove-btn" data-issuer="${escapeHtml(row.issuer)}" style="font-size:calc(var(--fs-body) * ${SCALE});" ${busy}>${escapeHtml(t('settings.account.seats.remove'))}</button>
        </div>`).join('')
      : `<div style="font-size:calc(var(--fs-body) * ${SCALE});color:#888;margin-bottom:6px;">${escapeHtml(t('settings.account.enterpriseSeats.ema.noIssuers'))}</div>`;
    return `
      <div class="enterprise-ema-section" style="margin-top:16px;padding-top:14px;border-top:1px solid #1a1a1a;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:6px;">
          <div style="display:flex;align-items:center;gap:8px;">
            <div style="font-size:calc(var(--fs-body) * ${SCALE});font-weight:var(--fw-strong);color:#fff;">${escapeHtml(t('settings.account.enterpriseSeats.ema.heading'))}</div>
            ${status}
          </div>
          <button class="btn ${ema.enabled ? 'btn-ghost' : 'btn-primary'} enterprise-ema-toggle-btn" style="font-size:calc(var(--fs-body) * ${SCALE});" ${busy}>${escapeHtml(t(ema.enabled ? 'settings.account.enterpriseSeats.ema.turnOff' : 'settings.account.enterpriseSeats.ema.turnOn'))}</button>
        </div>
        <div style="font-size:calc(var(--fs-body) * ${SCALE});color:#999;margin-bottom:10px;">${escapeHtml(t('settings.account.enterpriseSeats.ema.description'))} <a ${LEGAL_LINK_ATTR} href="${EMA_GUIDE_URL}" target="_blank" rel="noopener noreferrer" style="color:#2d8a6e;">${escapeHtml(t('settings.account.enterpriseSeats.ema.setupGuide'))}</a></div>
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px;flex-wrap:wrap;">
          <span style="font-size:calc(var(--fs-sm) * ${SCALE});color:#888;">${escapeHtml(t('settings.account.enterpriseSeats.ema.tenantId'))}</span>
          <code style="font-size:calc(var(--fs-body) * ${SCALE});color:#ddd;overflow-wrap:anywhere;">${escapeHtml(ema.tenantId)}</code>
          <button class="btn btn-ghost enterprise-ema-copy-btn" style="font-size:calc(var(--fs-body) * ${SCALE});">${escapeHtml(t('settings.account.enterpriseSeats.ema.copy'))}</button>
        </div>
        <div style="font-size:calc(var(--fs-sm) * ${SCALE});color:#888;margin-bottom:6px;">${escapeHtml(t('settings.account.enterpriseSeats.ema.issuersLabel'))}</div>
        ${issuers}
        <div style="display:flex;gap:8px;margin-top:8px;">
          <input type="url" class="enterprise-ema-issuer-input" aria-label="${escapeHtml(t('settings.account.enterpriseSeats.ema.issuerLabel'))}" value="${escapeHtml(this.emaDraft)}" placeholder="https://identity.anthropic.com/issuers/…" style="flex:1;min-width:0;padding:8px 10px;background:#111;border:1px solid #1a1a1a;border-radius:var(--radius-sm);color:#fff;font-size:calc(var(--fs-body) * ${SCALE});" ${busy} />
          <button class="btn btn-primary enterprise-ema-add-btn" ${busy}>${escapeHtml(t('settings.account.enterpriseSeats.ema.add'))}</button>
        </div>
        ${errorLine}
      </div>`;
  }

  /** Runs one admin change, then reloads the settings it changed. */
  private async runEmaChange(change: () => Promise<unknown>, success?: string): Promise<void> {
    const generation = this.accountGeneration;
    if (this.emaBusy) return;
    this.emaGeneration += 1;
    const emaGen = this.emaGeneration;
    // The section re-renders below; keep whatever the admin typed or pasted.
    this.captureEmaDraft();
    this.emaBusy = true;
    this.emaError = '';
    this.renderInPlace();
    try {
      await change();
      if (generation !== this.accountGeneration) return;
      if (success) showToast(t(success));
      await this.loadEma(generation, emaGen);
    } catch (err) {
      if (generation !== this.accountGeneration) return;
      this.emaError = errorMessage(err, 'settings.account.enterpriseSeats.ema.errors.failed');
    } finally {
      if (generation === this.accountGeneration) {
        this.emaBusy = false;
        this.renderInPlace();
      }
    }
  }

  async handleEmaToggle(): Promise<void> {
    const enabled = this.ema?.enabled === true;
    if (enabled && !confirm(t('settings.account.enterpriseSeats.ema.confirmTurnOff'))) return;
    await this.runEmaChange(() => setEnterpriseEmaEnabled(!enabled));
  }

  async handleEmaAdd(): Promise<void> {
    const input = this.overlay.querySelector<HTMLInputElement>('.enterprise-ema-issuer-input');
    const issuer = input?.value.trim();
    if (!issuer) return;
    const generation = this.accountGeneration;
    await this.runEmaChange(async () => {
      await addEnterpriseEmaIssuer(issuer);
      if (generation !== this.accountGeneration) return;
      this.emaDraft = '';
      const liveInput = this.overlay.querySelector<HTMLInputElement>('.enterprise-ema-issuer-input');
      if (liveInput) liveInput.value = '';
    }, 'settings.account.enterpriseSeats.ema.added');
  }

  async handleEmaRemove(issuer: string): Promise<void> {
    if (!confirm(t('settings.account.enterpriseSeats.ema.confirmRemove', { issuer }))) return;
    await this.runEmaChange(() => removeEnterpriseEmaIssuer(issuer), 'settings.account.enterpriseSeats.ema.removed');
  }

  async handleEmaCopyTenant(): Promise<void> {
    const tenantId = this.ema?.tenantId;
    if (!tenantId) return;
    try {
      await navigator.clipboard.writeText(tenantId);
      showToast(t('settings.account.enterpriseSeats.ema.copied'));
    } catch {
      showToast(t('settings.account.enterpriseSeats.ema.copyFailed'));
    }
  }

  private renderSeat(seat: EnterpriseSeat): string {
    const statusLabel = t(seat.status === 'active'
      ? 'settings.account.enterpriseSeats.statusActive'
      : seat.status === 'expired' ? 'settings.account.enterpriseSeats.statusExpired' : 'settings.account.enterpriseSeats.statusInvited');
    const statusColor = seat.status === 'active' ? '#22c55e' : seat.status === 'expired' ? '#666' : '#eab308';
    const detail = seat.status === 'pending' && seat.emailFailed
      ? t('settings.account.enterpriseSeats.emailFailed')
      : seat.status === 'pending' && seat.inviteExpiresAt
        ? t('settings.account.enterpriseSeats.inviteExpires', { date: new Date(seat.inviteExpiresAt).toLocaleDateString() })
        : '';
    const detailColor = seat.status === 'pending' && seat.emailFailed ? '#ef4444' : '#666';
    const role = seat.role === 'admin' ? t('settings.account.enterpriseSeats.roleAdmin') : '';
    const removing = this.removingIds.has(seat.memberId);
    const action = seat.isSelf
      ? `<span style="font-size:calc(11px * ${SCALE});color:#666;">${escapeHtml(t('settings.account.enterpriseSeats.you'))}</span>`
      : `<button class="btn btn-ghost enterprise-seat-remove-btn" data-member-id="${escapeHtml(seat.memberId)}" style="font-size:calc(12px * ${SCALE});" ${removing ? 'disabled' : ''}>${escapeHtml(t(removing
        ? 'settings.account.seats.removing'
        : seat.status === 'active' ? 'settings.account.seats.remove' : 'settings.account.enterpriseSeats.withdraw'))}</button>`;
    return `
      <div class="enterprise-seat-item" style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 12px;border:1px solid #1a1a1a;border-radius:6px;margin-bottom:8px;background:#0d0d0d;">
        <div style="min-width:0;">
          <div style="font-size:calc(13px * ${SCALE});color:#fff;overflow-wrap:anywhere;">${escapeHtml(seat.email ?? t('settings.account.enterpriseSeats.unknownEmail'))}</div>
          <div style="display:flex;align-items:center;gap:6px;margin-top:4px;flex-wrap:wrap;">
            <span style="display:inline-block;width:6px;height:6px;border-radius:50%;background:${statusColor};"></span>
            <span style="font-size:calc(11px * ${SCALE});color:${statusColor};">${escapeHtml(statusLabel)}</span>
            ${role ? `<span style="font-size:calc(11px * ${SCALE});color:#888;">· ${escapeHtml(role)}</span>` : ''}
          </div>
          ${detail ? `<div style="font-size:calc(11px * ${SCALE});color:${detailColor};">${escapeHtml(detail)}</div>` : ''}
        </div>
        ${action}
      </div>`;
  }

  async handleInvite(): Promise<void> {
    const generation = this.accountGeneration;
    const input = this.overlay.querySelector<HTMLInputElement>('.enterprise-seats-email-input');
    const btn = this.overlay.querySelector<HTMLButtonElement>('.enterprise-seats-invite-btn');
    const email = input?.value.trim();
    if (!email || !btn || btn.disabled) return;
    btn.disabled = true;
    btn.textContent = t('settings.account.seats.inviting');
    this.error = '';
    try {
      const result = await inviteEnterpriseMembers([email]);
      if (generation !== this.accountGeneration) return;
      const status = result.invited[0]?.status;
      showToast(t(status === 'created'
        ? 'settings.account.seats.inviteSent'
        : status === 'already_active' ? 'settings.account.enterpriseSeats.alreadyMember' : 'settings.account.seats.alreadyInvited'));
      // Restore the form now; the refresh below can wait behind a load already
      // in flight, and the re-render applies the seat-cap and contract limits.
      if (input) input.value = '';
      this.renderInPlace();
      await this.load();
    } catch (err) {
      if (generation !== this.accountGeneration) return;
      this.error = errorMessage(err, 'settings.account.enterpriseSeats.inviteFailed');
      this.renderInPlace();
    }
  }

  async handleRemove(memberId: string): Promise<void> {
    const generation = this.accountGeneration;
    if (this.removingIds.has(memberId)) return;
    const seat = this.view?.seats.find((s) => s.memberId === memberId);
    const email = seat?.email;
    const question = seat?.status === 'active'
      ? (email ? t('settings.account.enterpriseSeats.confirmRemove', { email }) : t('settings.account.enterpriseSeats.confirmRemoveUnknown'))
      : (email ? t('settings.account.enterpriseSeats.confirmWithdraw', { email }) : t('settings.account.enterpriseSeats.confirmWithdrawUnknown'));
    if (!confirm(question)) return;
    this.removingIds.add(memberId);
    this.renderInPlace();
    try {
      await removeEnterpriseMember(memberId);
      if (generation !== this.accountGeneration) return;
      showToast(t(seat?.status === 'active' ? 'settings.account.enterpriseSeats.removed' : 'settings.account.enterpriseSeats.withdrawn'));
      await this.load();
    } catch (err) {
      if (generation !== this.accountGeneration) return;
      this.error = errorMessage(err, 'settings.account.enterpriseSeats.removeFailed');
      this.renderInPlace();
    } finally {
      if (generation === this.accountGeneration) {
        this.removingIds.delete(memberId);
        this.renderInPlace();
      }
    }
  }
}
