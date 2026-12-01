import { Panel } from './Panel';
import { t } from '@/services/i18n';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { balanceStreamingMarkdown, postProcessAnalystHtml } from '@/utils/analyst-markdown';
import { yieldToMain } from '@/utils/after-paint';
import { LatestRequestGuard } from '@/utils/latest-request-guard';
import { premiumFetch } from '@/services/premium-fetch';
import { getAuthState } from '@/services/auth-state';
import { getEntitlementState, isEntitlementActive } from '@/services/entitlements';
import { readClientEntitlementBelief, readPremiumAccessGrant } from '@/services/panel-gating';
import {
  analystDenialMessage,
  isBillingVerificationDenial,
  PRO_VERIFICATION_RETRY_MESSAGE,
} from '@/services/analyst-denial';
import { classifyDenialResponse, type ClientEntitlementBelief } from '@/services/premium-denial';
import { reportEntitlementDesync } from '@/services/entitlement-desync-telemetry';
import {
  bucketAnalystTier,
  trackAnalystControlAction,
  trackAnalystQuestionSent,
} from '@/services/analytics';
import { h, isImeEnter, replaceChildren, setTrustedHtml, trustedHtml, type TrustedHtml } from '@/utils/dom-utils';
import {
  isDashboardControlAction,
  parseAgentBusAction,
  type AgentBusAction,
  type DashboardControlAction,
} from '../../shared/agent-bus-actions';

const API_URL = '/api/chat-analyst';
const MAX_HISTORY = 20;
const DASHBOARD_CONTROL_STORAGE_KEY = 'wm-analyst-dashboard-control-enabled';
let nextOptionsDrawerId = 0;

interface QuickAction {
  label: string;
  query: string;
}

const QUICK_ACTIONS: QuickAction[] = [
  { label: 'Situation', query: "Summarize today's geopolitical situation" },
  { label: 'Risks',     query: 'Highest risk countries and instability hotspots' },
  { label: 'Markets',   query: 'Key market moves, macro signals, and commodity moves today' },
  { label: 'Conflicts', query: 'Top active conflicts and military developments' },
  { label: 'Forecasts', query: 'Active forecasts and prediction market outlook' },
];

const DOMAINS = [
  { id: 'all', label: 'All' },
  { id: 'geo', label: 'Geo' },
  { id: 'market', label: 'Market' },
  { id: 'military', label: 'Military' },
  { id: 'economic', label: 'Economic' },
];

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

interface MetaEvent {
  sources: string[];
  degraded: boolean;
}

type DashboardControlStatus = 'applied' | 'denied' | 'invalid' | 'skipped';

/**
 * Turn a failed /api/chat-analyst response into user-facing copy.
 *
 * A 403 has several causes and only one of them is "you need to buy Pro":
 * the route 403s on a missing plan (api/chat-analyst.ts:126), and the shared
 * gateway also 403s an unidentified caller and a failed entitlement lookup.
 * Telling a customer who paid minutes ago to buy a subscription — which is
 * what the old blanket `status === 403` branch did during the #5600 poison
 * window — is worse than saying nothing (#5608).
 *
 * Consumes the response body, so it is only called on the !ok path where the
 * stream is never read.
 */
async function describeDenial(
  res: Response,
  requestBelief: ClientEntitlementBelief,
  requestUserId: string | null,
): Promise<string> {
  const requestIdentityChanged = () => (getAuthState().user?.id ?? null) !== requestUserId;
  if (requestIdentityChanged()) throw new DOMException('account changed during analyst request', 'AbortError');
  // #5622: the route now answers an entitlement it could not VERIFY with a
  // retryable 503 + `X-Billing-Verification` instead of flattening it into the
  // 403 upsell. Both this check and the verdict-to-copy mapping live in
  // src/services/analyst-denial.ts so they are reachable from a test — this
  // module imports DOMPurify at scope and cannot be loaded by `tsx --test`.
  if (isBillingVerificationDenial(res.status, res.headers.get('X-Billing-Verification'))) {
    return PRO_VERIFICATION_RETRY_MESSAGE;
  }
  const verdict = await classifyDenialResponse(res, requestBelief);
  if (requestIdentityChanged()) throw new DOMException('account changed while reading analyst denial', 'AbortError');
  if (verdict === 'entitlement_desync') reportEntitlementDesync('chat-analyst');
  return analystDenialMessage(res.status, verdict);
}

interface DashboardControlResult {
  ok: boolean;
  status: DashboardControlStatus;
  actionType?: DashboardControlAction['type'];
  label?: string;
  reason?: string;
  message: string;
  targets: Array<{ target: string; status: DashboardControlStatus; reason?: string }>;
}

type DashboardActionHandler = (
  action: DashboardControlAction,
) => DashboardControlResult | Promise<DashboardControlResult>;

// Narrow allowlist: text formatting + tables only. No img/a/iframe so
// prompt-injected or hallucinated URLs cannot trigger third-party requests.
const ANALYST_PURIFY_CONFIG = {
  ALLOWED_TAGS: ['p', 'strong', 'em', 'b', 'i', 'br', 'hr',
    'ul', 'ol', 'li', 'code', 'pre',
    'table', 'thead', 'tbody', 'tr', 'th', 'td',
    'div', 'span'],
  ALLOWED_ATTR: ['class'],
  ALLOW_DATA_ATTR: false,
  // DOMPurify keeps aria-* even when ALLOWED_ATTR omits them; an injected
  // aria-hidden would hide the analysis from screen readers (parity with DeductionPanel).
  ALLOW_ARIA_ATTR: false,
};

function renderMarkdown(raw: string): TrustedHtml {
  const sanitized = DOMPurify.sanitize(marked.parse(raw) as string, ANALYST_PURIFY_CONFIG);
  return trustedHtml(
    postProcessAnalystHtml(sanitized as string),
    'Chat analyst markdown is sanitized by DOMPurify before insertion',
  );
}

function loadDashboardControlEnabled(): boolean {
  try {
    return globalThis.localStorage?.getItem(DASHBOARD_CONTROL_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function saveDashboardControlEnabled(enabled: boolean): void {
  try {
    globalThis.localStorage?.setItem(DASHBOARD_CONTROL_STORAGE_KEY, enabled ? 'true' : 'false');
  } catch { /* storage unavailable */ }
}

export class ChatAnalystPanel extends Panel {
  private history: ChatMessage[] = [];
  private domainFocus = 'all';
  private streamAbort: AbortController | null = null;
  private streamGuard = new LatestRequestGuard();
  private isStreaming = false;
  private dashboardActionHandler: DashboardActionHandler | null = null;
  private dashboardControlEnabled = loadDashboardControlEnabled();
  private dashboardControlPaused = false;
  private optionsOpen = false;
  private hasConversation = false;
  private messagesEl!: HTMLElement;
  private emptyStateEl: HTMLElement | null = null;
  private inputEl: HTMLTextAreaElement | null = null;
  private optionsToggleEl: HTMLButtonElement | null = null;
  private optionsSummaryEl: HTMLElement | null = null;
  private optionsDrawerEl: HTMLElement | null = null;
  private clearBtnEl: HTMLButtonElement | null = null;
  private exportBtnEl: HTMLButtonElement | null = null;
  private controlToggleEl: HTMLInputElement | null = null;
  private controlStatusEl: HTMLElement | null = null;
  private controlPauseBtn: HTMLButtonElement | null = null;
  private contentDelegationAttached = false;

  constructor() {
    super({
      id: 'chat-analyst',
      title: 'WM Analyst',
      premium: 'locked',
      infoTooltip: t('components.chatAnalyst.infoTooltip'),
    });
    this.buildUI();
  }

  public setDashboardActionHandler(handler: DashboardActionHandler): void {
    this.dashboardActionHandler = handler;
  }

  public focusInput(): void {
    if (this.isLocked || !this.inputEl) return;
    this.inputEl.focus();
  }

  public submitBriefQuery(query: string): void {
    if (this.isLocked || this.isStreaming) return;
    const trimmed = query.trim();
    if (!trimmed) return;
    void this.send(trimmed);
  }

  private buildUI(): void {
    const wrapper = h('div', { className: 'chat-analyst-wrapper' });
    this.optionsOpen = false;

    // Compact utility toolbar: Options toggle on the left, Export / Clear on the right
    const toolbar = h('div', { className: 'chat-analyst-toolbar' });

    const optionsDrawerId = `wm-analyst-options-drawer-${++nextOptionsDrawerId}`;
    const optionsToggle = h('button', {
      className: 'chat-options-toggle',
      type: 'button',
      dataset: { action: 'toggle-options' },
    }) as HTMLButtonElement;
    optionsToggle.setAttribute('aria-expanded', 'false');
    optionsToggle.setAttribute('aria-controls', optionsDrawerId);
    const optionsLabel = h('span', { className: 'chat-options-toggle-label' }, 'Options');
    const optionsSummary = h('span', { className: 'chat-options-summary' });
    optionsSummary.hidden = true;
    const optionsChevron = h('span', { className: 'chat-options-chevron' }, '\u25BE');
    optionsChevron.setAttribute('aria-hidden', 'true');
    optionsToggle.appendChild(optionsLabel);
    optionsToggle.appendChild(optionsSummary);
    optionsToggle.appendChild(optionsChevron);
    this.optionsToggleEl = optionsToggle;
    this.optionsSummaryEl = optionsSummary;

    const toolbarActions = h('div', { className: 'chat-analyst-toolbar-actions' });
    const exportBtn = h('button', {
      className: 'chat-analyst-export',
      type: 'button',
      dataset: { action: 'export' },
      title: 'Export conversation as Markdown',
    }, 'Export') as HTMLButtonElement;
    exportBtn.setAttribute('aria-label', 'Export conversation as Markdown');
    this.exportBtnEl = exportBtn;

    const clearBtn = h('button', {
      className: 'chat-analyst-clear',
      type: 'button',
      dataset: { action: 'clear' },
      title: 'Clear conversation',
    }, 'Clear') as HTMLButtonElement;
    clearBtn.setAttribute('aria-label', 'Clear conversation');
    this.clearBtnEl = clearBtn;

    toolbarActions.appendChild(exportBtn);
    toolbarActions.appendChild(clearBtn);
    toolbar.appendChild(optionsToggle);
    toolbar.appendChild(toolbarActions);

    // Collapsible Options drawer (domain focus + dashboard control)
    const optionsDrawer = h('div', {
      className: 'chat-analyst-options',
      id: optionsDrawerId,
    });
    optionsDrawer.hidden = true;
    this.optionsDrawerEl = optionsDrawer;

    const focusGroup = h('div', { className: 'chat-options-section' });
    focusGroup.appendChild(h('div', { className: 'chat-options-heading' }, 'Focus'));
    const chipBar = h('div', { className: 'panel-filters chat-analyst-chips' });
    for (const d of DOMAINS) {
      const chip = h('button', {
        className: `panel-filter chat-chip${d.id === this.domainFocus ? ' active' : ''}`,
        type: 'button',
        dataset: { domain: d.id },
      }, d.label);
      chipBar.appendChild(chip);
    }
    focusGroup.appendChild(chipBar);
    focusGroup.appendChild(
      h('p', { className: 'chat-options-hint' }, 'Narrows which live feeds inform your next reply.'),
    );

    const controlGroup = h('div', { className: 'chat-options-section' });
    controlGroup.appendChild(h('div', { className: 'chat-options-heading' }, 'Dashboard control'));
    controlGroup.appendChild(this.createDashboardControlBar());
    controlGroup.appendChild(
      h(
        'p',
        { className: 'chat-options-hint' },
        'Allows replies to open panels (Markets, Risk, Forecasts) or pan the map when you ask.',
      ),
    );

    optionsDrawer.appendChild(focusGroup);
    optionsDrawer.appendChild(controlGroup);

    // Messages container (holds empty welcome state + starter prompts when empty)
    const messages = h('div', { className: 'chat-analyst-messages' });
    this.messagesEl = messages;

    // Input row (just the composer + Send button)
    const inputRow = h('div', { className: 'chat-analyst-input-row' });
    const textarea = document.createElement('textarea');
    textarea.className = 'chat-analyst-input';
    textarea.placeholder = 'Ask the analyst...';
    textarea.rows = 2;
    textarea.setAttribute('aria-label', 'Ask WM Analyst');
    this.inputEl = textarea;

    const sendBtn = h('button', {
      className: 'chat-analyst-send',
      type: 'button',
      dataset: { action: 'send' },
      title: 'Send message (Enter)',
    }, 'Send') as HTMLButtonElement;
    sendBtn.setAttribute('aria-label', 'Send message');

    inputRow.appendChild(textarea);
    inputRow.appendChild(sendBtn);

    wrapper.appendChild(toolbar);
    wrapper.appendChild(optionsDrawer);
    wrapper.appendChild(messages);
    wrapper.appendChild(inputRow);

    // Route through the sanctioned helper (#6557): the chat UI IS the panel's
    // authoritative content — atomic replace with error-state clear.
    this.setContentNodes(wrapper);

    this.showWelcome();
    this.updateDashboardControlUi();
    this.updateOptionsSummary();
    this.attachListeners();
  }

  private createDashboardControlBar(): HTMLElement {
    const bar = h('div', { className: 'chat-analyst-control-bar' });
    const label = h('label', { className: 'chat-control-toggle-label' });
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.className = 'chat-control-toggle';
    toggle.dataset.controlToggle = 'dashboard';
    this.controlToggleEl = toggle;
    label.appendChild(toggle);
    label.appendChild(document.createTextNode('Let analyst navigate dashboard'));

    const status = h('span', { className: 'chat-control-status' });
    this.controlStatusEl = status;

    const pauseBtn = h('button', {
      className: 'chat-control-pause',
      dataset: { action: 'toggle-control-pause' },
      type: 'button',
    }, 'Pause') as HTMLButtonElement;
    this.controlPauseBtn = pauseBtn;

    bar.appendChild(label);
    bar.appendChild(status);
    bar.appendChild(pauseBtn);
    return bar;
  }

  private attachListeners(): void {
    // Click + keydown are both delegated on this.content (the persistent
    // panel content div), so attaching exactly once survives every buildUI()
    // re-render — including the FREE→PRO unlock rebuild path. Re-attaching
    // would duplicate handlers and fire send() N times per Enter.
    if (this.contentDelegationAttached) return;
    this.contentDelegationAttached = true;

    this.content.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;

      const chip = target.closest('[data-domain]') as HTMLElement | null;
      if (chip) {
        this.setDomain(chip.dataset.domain ?? 'all');
        return;
      }

      const qa = target.closest('[data-quick-action]') as HTMLElement | null;
      if (qa) {
        const query = qa.dataset.quickAction ?? '';
        if (query) this.send(query);
        return;
      }

      const action = target.closest('[data-action]') as HTMLElement | null;
      if (action) {
        const a = action.dataset.action;
        if (a === 'send') this.sendFromInput();
        else if (a === 'clear') this.clear();
        else if (a === 'export') this.exportChat();
        else if (a === 'toggle-options') this.setOptionsOpen(!this.optionsOpen);
        else if (a === 'toggle-control-pause') this.toggleDashboardControlPause();
      }
    });

    this.content.addEventListener('change', (e) => {
      const target = e.target as HTMLInputElement | null;
      if (target?.dataset?.controlToggle === 'dashboard') {
        this.setDashboardControlEnabled(Boolean(target.checked));
      }
    });

    this.content.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.optionsOpen) {
        e.preventDefault();
        e.stopPropagation();
        this.setOptionsOpen(false);
        this.optionsToggleEl?.focus();
        return;
      }
      const target = e.target as HTMLElement | null;
      if (!target || target !== this.inputEl) return;
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if (isImeEnter(e)) return;
        this.sendFromInput();
      }
    });
  }

  private setOptionsOpen(open: boolean): void {
    this.optionsOpen = open;
    if (this.optionsDrawerEl) {
      this.optionsDrawerEl.hidden = !open;
      this.optionsDrawerEl.classList.toggle('is-open', open);
    }
    if (this.optionsToggleEl) {
      this.optionsToggleEl.setAttribute('aria-expanded', String(open));
      this.optionsToggleEl.classList.toggle('active', open);
    }
  }

  private updateOptionsSummary(): void {
    const parts: string[] = [];
    if (this.domainFocus !== 'all') {
      const domain = DOMAINS.find((d) => d.id === this.domainFocus);
      if (domain) parts.push(domain.label);
    }
    if (this.dashboardControlEnabled) {
      parts.push(this.dashboardControlPaused ? 'Control paused' : 'Control on');
    }
    if (this.optionsSummaryEl) {
      this.optionsSummaryEl.textContent = parts.join(' \u00B7 ');
      this.optionsSummaryEl.hidden = parts.length === 0;
    }
    this.optionsToggleEl?.classList.toggle('has-active-options', parts.length > 0);
  }

  private updateToolbarActions(): void {
    if (this.exportBtnEl) {
      this.exportBtnEl.disabled = this.history.length === 0;
    }
    if (this.clearBtnEl) {
      this.clearBtnEl.disabled = !this.hasConversation && !this.isStreaming;
    }
  }

  private setDashboardControlEnabled(enabled: boolean): void {
    this.dashboardControlEnabled = enabled;
    if (!enabled) this.dashboardControlPaused = false;
    saveDashboardControlEnabled(enabled);
    this.updateDashboardControlUi();
    this.updateOptionsSummary();
  }

  private toggleDashboardControlPause(): void {
    if (!this.dashboardControlEnabled) return;
    this.dashboardControlPaused = !this.dashboardControlPaused;
    this.updateDashboardControlUi();
    this.updateOptionsSummary();
  }

  private updateDashboardControlUi(): void {
    if (this.controlToggleEl) this.controlToggleEl.checked = this.dashboardControlEnabled;
    if (this.controlStatusEl) {
      this.controlStatusEl.textContent = this.dashboardControlEnabled
        ? (this.dashboardControlPaused ? 'Paused' : 'Active')
        : 'Off';
      this.controlStatusEl.dataset.state = this.dashboardControlEnabled
        ? (this.dashboardControlPaused ? 'paused' : 'active')
        : 'off';
    }
    if (this.controlPauseBtn) {
      this.controlPauseBtn.disabled = !this.dashboardControlEnabled;
      this.controlPauseBtn.hidden = !this.dashboardControlEnabled;
      this.controlPauseBtn.textContent = this.dashboardControlPaused ? 'Resume' : 'Pause';
    }
  }

  private setDomain(domain: string): void {
    this.domainFocus = domain;
    const chips = this.content.querySelectorAll('[data-domain]');
    for (const chip of chips) {
      const el = chip as HTMLElement;
      el.classList.toggle('active', el.dataset.domain === domain);
    }
    this.updateOptionsSummary();
  }

  private sendFromInput(): void {
    if (!this.inputEl || this.isStreaming) return;
    const query = this.inputEl.value.trim();
    if (!query) return;
    this.inputEl.value = '';
    this.send(query);
  }

  private showWelcome(): void {
    const empty = h('div', { className: 'chat-analyst-empty' });
    empty.appendChild(
      h(
        'p',
        { className: 'chat-empty-intro' },
        'Ask a question about live geopolitical, market, military, or economic developments.',
      ),
    );

    const quickSection = h('div', { className: 'chat-analyst-quick' });
    quickSection.appendChild(h('div', { className: 'chat-quick-heading' }, 'Suggested prompts'));
    for (const qa of QUICK_ACTIONS) {
      const btn = h(
        'button',
        {
          className: 'chat-quick-btn',
          type: 'button',
          dataset: { quickAction: qa.query },
        },
        h('span', { className: 'chat-quick-tag' }, qa.label),
        h('span', { className: 'chat-quick-query' }, qa.query),
        h('span', { className: 'chat-quick-arrow' }, '\u21B5'),
      );
      quickSection.appendChild(btn);
    }
    empty.appendChild(quickSection);

    this.emptyStateEl = empty;
    this.hasConversation = false;
    replaceChildren(this.messagesEl, empty);
    this.updateToolbarActions();
  }

  private dismissWelcome(): void {
    if (!this.emptyStateEl) return;
    this.emptyStateEl = null;
    replaceChildren(this.messagesEl);
  }

  private appendMessage(role: 'user' | 'assistant', content: string): void {
    const label = role === 'user' ? 'YOU' : 'ANALYST';
    const body = h('div', { className: 'chat-msg-body' });
    if (role === 'assistant') {
      this.renderMarkdownDeferred(body, content);
    } else {
      body.textContent = content;
    }
    const bubble = h('div', { className: `chat-msg chat-msg-${role}` },
      h('div', { className: 'chat-msg-label' }, label),
      body,
    );
    this.messagesEl.appendChild(bubble);
    // The assistant branch scrolls inside renderMarkdownDeferred (after its DOM
    // lands); the user branch renders synchronously above, so scroll now.
    if (role !== 'assistant') this.scrollToBottom();
  }

  private appendStreamingBubble(): { bubble: HTMLElement; body: HTMLElement } {
    const body = h('div', { className: 'chat-msg-body' },
      h('span', { className: 'chat-streaming-dot' }),
    );
    const bubble = h('div', { className: 'chat-msg chat-msg-assistant chat-msg-streaming' },
      h('div', { className: 'chat-msg-label' }, 'ANALYST'),
      body,
    );
    this.messagesEl.appendChild(bubble);
    this.scrollToBottom();
    return { bubble, body };
  }

  private renderSourceChips(bubble: HTMLElement, meta: MetaEvent): void {
    if (meta.sources.length === 0 && !meta.degraded) return;
    const chipsRow = document.createElement('div');
    chipsRow.className = 'chat-source-chips';
    for (const src of meta.sources) {
      const chip = document.createElement('span');
      chip.className = 'chat-source-chip';
      chip.textContent = src;
      chipsRow.appendChild(chip);
    }
    if (meta.degraded) {
      const warn = document.createElement('span');
      warn.className = 'chat-source-chip chat-source-chip--warn';
      warn.textContent = '⚠ partial';
      chipsRow.appendChild(warn);
    }
    // Insert chips row before the body element inside the bubble
    const body = bubble.querySelector('.chat-msg-body');
    if (body) bubble.insertBefore(chipsRow, body);
  }

  private renderActionChip(bubble: HTMLElement, action: unknown): void {
    const parsed = parseAgentBusAction(action);
    if (!parsed.ok) {
      this.renderDashboardControlStatus(bubble, {
        ok: false,
        status: 'invalid',
        reason: 'invalid_action',
        message: 'Analyst sent an invalid dashboard action.',
        targets: [],
      });
      return;
    }

    const parsedAction = parsed.action;
    if (isDashboardControlAction(parsedAction)) {
      void this.renderDashboardControlAction(bubble, parsedAction);
      return;
    }
    if (parsedAction.type === 'pin_investigation') {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chat-action-chip';
      chip.dataset.actionType = 'pin_investigation';
      chip.dataset.investigationId = parsedAction.investigationId;
      chip.textContent = `${parsedAction.label ?? `Pin ${parsedAction.investigationId}`} →`;
      chip.addEventListener('click', () => {
        chip.disabled = true;
        window.dispatchEvent(new CustomEvent('wm:pin-investigation-request', {
          detail: {
            investigationId: parsedAction.investigationId,
            onSuccess: () => {
              chip.textContent = `Pinned: ${parsedAction.investigationId}`;
            },
            onError: () => {
              chip.disabled = false;
              chip.textContent = `Pin failed — retry ${parsedAction.investigationId}`;
            },
          },
        }));
      });
      const body = bubble.querySelector('.chat-msg-body');
      if (body) bubble.insertBefore(chip, body);
      else bubble.appendChild(chip);
      return;
    }

    if (parsedAction.type !== 'suggest-widget') return;

    const chip = document.createElement('button');
    chip.className = 'chat-action-chip';
    chip.textContent = `${parsedAction.label} →`;
    chip.addEventListener('click', () => {
      this.element.dispatchEvent(new CustomEvent('wm:open-widget-creator', {
        bubbles: true,
        detail: { initialMessage: parsedAction.prefill },
      }));
    });
    const body = bubble.querySelector('.chat-msg-body');
    if (body) bubble.insertBefore(chip, body);
    else bubble.appendChild(chip);
  }

  private async renderDashboardControlAction(bubble: HTMLElement, action: DashboardControlAction): Promise<void> {
    let result: DashboardControlResult;
    if (!this.dashboardControlEnabled) {
      result = this.skippedDashboardAction(action, 'control_disabled', 'Dashboard control is off.');
    } else if (this.dashboardControlPaused) {
      result = this.skippedDashboardAction(action, 'control_paused', 'Dashboard control is paused.');
    } else if (!this.dashboardActionHandler) {
      result = this.skippedDashboardAction(action, 'context_unavailable', 'Dashboard context is unavailable.');
    } else {
      result = await this.dashboardActionHandler(action);
    }

    if (result.actionType) {
      trackAnalystControlAction(result.actionType, result.status, result.reason);
    }
    this.renderDashboardControlStatus(bubble, result, action);
  }

  private skippedDashboardAction(action: DashboardControlAction, reason: string, message: string): DashboardControlResult {
    return {
      ok: false,
      status: 'skipped',
      actionType: action.type,
      label: action.label,
      reason,
      message,
      targets: [],
    };
  }

  private renderDashboardControlStatus(
    bubble: HTMLElement,
    result: DashboardControlResult,
    action?: AgentBusAction,
  ): void {
    const chip = document.createElement('span');
    chip.className = `chat-action-chip chat-action-chip--control chat-action-chip--${result.ok ? 'applied' : result.status}`;
    chip.textContent = result.ok
      ? `Applied: ${result.label ?? action?.type ?? 'dashboard action'}`
      : `${result.label ?? action?.type ?? 'Dashboard action'} not applied`;
    chip.title = result.message;
    const body = bubble.querySelector('.chat-msg-body');
    if (body) bubble.insertBefore(chip, body);
    else bubble.appendChild(chip);
  }

  private scrollToBottom(): void {
    requestAnimationFrame(() => {
      this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
    });
  }

  private setSendDisabled(disabled: boolean): void {
    const btn = this.content.querySelector('[data-action="send"]') as HTMLButtonElement | null;
    if (btn) btn.disabled = disabled;
    if (this.inputEl) this.inputEl.disabled = disabled;
  }

  async send(query: string): Promise<void> {
    if (this.isStreaming) return;
    this.isStreaming = true;
    this.setSendDisabled(true);

    const trimmedQuery = query.trim().slice(0, 500);
    if (!trimmedQuery) {
      this.isStreaming = false;
      this.setSendDisabled(false);
      return;
    }

    const requestAuthState = getAuthState();
    const requestUserId = requestAuthState.user?.id ?? null;
    const requestBelief = readClientEntitlementBelief(requestAuthState);
    const entitlement = getEntitlementState();
    trackAnalystQuestionSent(bucketAnalystTier({
      planKey: isEntitlementActive(entitlement, Date.now()) ? (entitlement?.planKey ?? null) : null,
      accessGrant: readPremiumAccessGrant(requestAuthState),
      hasUser: Boolean(requestAuthState.user),
    }));

    this.setOptionsOpen(false);
    this.dismissWelcome();
    this.hasConversation = true;
    this.updateToolbarActions();
    this.appendMessage('user', trimmedQuery);

    const trimmedHistory = this.history.slice(-MAX_HISTORY).map((m) => ({
      role: m.role,
      content: m.content.slice(0, 800),
    }));

    const { bubble, body: streamingBody } = this.appendStreamingBubble();
    let accumulatedText = '';

    const controller = new AbortController();
    const generation = this.streamGuard.begin();
    this.streamAbort = controller;

    try {
      const res = await premiumFetch(API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          history: trimmedHistory,
          query: trimmedQuery,
          domainFocus: this.domainFocus,
          // geoContext (ISO-2 country focus) is supported by the API but wired in Phase 2
          // when the panel can read the map's selected country. Agent callers can pass it directly.
        }),
        signal: controller.signal,
      });

      if (!this.streamGuard.isCurrent(generation)) return;
      if (!res.ok) {
        const denial = await describeDenial(res, requestBelief, requestUserId);
        if (!this.streamGuard.isCurrent(generation)) return;
        this.finalizeStreamingBubble(
          streamingBody,
          `⚠ ${denial}`,
          false,
        );
        return;
      }

      const reader = res.body?.getReader();
      if (!reader) {
        this.finalizeStreamingBubble(streamingBody, '⚠ Stream unavailable.', false);
        return;
      }

      const finished = await this.readStream(reader, bubble, streamingBody, (text) => { accumulatedText = text; }, generation);
      if (!this.streamGuard.isCurrent(generation)) return;
      if (finished === 'error') return;
      if (finished === 'done') {
        this.finalizeStreamingBubble(streamingBody, accumulatedText, true);
        this.pushHistory(trimmedQuery, accumulatedText);
        return;
      }

      // Stream ended without a done event — response was truncated mid-stream
      if (accumulatedText) {
        this.finalizeStreamingBubble(streamingBody, `${accumulatedText}\n\n⚠ *Response may be incomplete.*`, false);
        // Do not push to history — a truncated answer would corrupt the conversation context
      } else {
        this.finalizeStreamingBubble(streamingBody, '⚠ Response cut off. Try again.', false);
      }
    } catch (err) {
      if (!this.streamGuard.isCurrent(generation)) return;
      if (err instanceof Error && err.name === 'AbortError') {
        if (accumulatedText) {
          this.finalizeStreamingBubble(streamingBody, `${accumulatedText}\n\n*Response cut off.*`, true);
        } else {
          this.finalizeStreamingBubble(streamingBody, '⚠ Request cancelled.', false);
        }
      } else {
        this.finalizeStreamingBubble(streamingBody, '⚠ Network error. Try again.', false);
      }
    } finally {
      // Only tear down the shared streaming state if we still OWN it. Every
      // exit path here follows an await, and clear() resets isStreaming, so a
      // user who clears mid-flight can start a second send before this block
      // runs — unconditionally nulling streamAbort would then cancel-proof the
      // NEW stream and leave the send button stuck. Keying on controller
      // identity makes a superseded invocation clean up only its own bubble.
      if (this.streamAbort === controller) {
        this.streamAbort = null;
        this.isStreaming = false;
        this.setSendDisabled(false);
        this.updateToolbarActions();
      }
      bubble.classList.remove('chat-msg-streaming');
    }
  }

  private pushHistory(query: string, response: string): void {
    this.history.push({ role: 'user', content: query });
    this.history.push({ role: 'assistant', content: response });
    if (this.history.length > MAX_HISTORY) this.history = this.history.slice(-MAX_HISTORY);
    this.updateToolbarActions();
  }

  private async readStream(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    bubble: HTMLElement,
    bodyEl: HTMLElement,
    onToken: (text: string) => void,
    generation = this.streamGuard.begin(),
  ): Promise<'done' | 'error' | 'incomplete'> {
    const decoder = new TextDecoder();
    let buf = '';
    let accumulated = '';
    // Partial answers go through the same marked + DOMPurify path as the
    // finished one, at most once per frame. `streaming` is cleared on every exit
    // so a frame still queued when the stream ends cannot overwrite the final
    // render written by finalizeStreamingBubble.
    let streaming = true;
    let framePending = false;
    const scheduleRender = (): void => {
      if (framePending) return;
      framePending = true;
      requestAnimationFrame(() => {
        framePending = false;
        if (!streaming || !bodyEl.isConnected || !this.streamGuard.isCurrent(generation)) return;
        this.renderStreamingMarkdown(bodyEl, accumulated);
      });
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (!this.streamGuard.isCurrent(generation)) return 'incomplete';
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (!this.streamGuard.isCurrent(generation)) return 'incomplete';
          if (!line.startsWith('data: ')) continue;
          try {
            const payload = JSON.parse(line.slice(6)) as {
              delta?: string;
              done?: boolean;
              error?: string;
              meta?: MetaEvent;
              action?: unknown;
            };
            if (payload.error) {
              this.finalizeStreamingBubble(bodyEl, '⚠ Analyst unavailable. Try again shortly.', false);
              return 'error';
            }
            if (payload.meta) {
              this.renderSourceChips(bubble, payload.meta);
            }
            if (payload.action) {
              this.renderActionChip(bubble, payload.action);
            }
            if (payload.delta) {
              accumulated += payload.delta;
              onToken(accumulated);
              scheduleRender();
            }
            if (payload.done) return 'done';
          } catch { /* malformed SSE chunk */ }
        }
      }
      return 'incomplete';
    } finally {
      streaming = false;
    }
  }

  private renderStreamingMarkdown(bodyEl: HTMLElement, text: string): void {
    setTrustedHtml(bodyEl, renderMarkdown(balanceStreamingMarkdown(text)));
    bodyEl.appendChild(h('span', { className: 'chat-streaming-dot' }));
    this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
  }

  // Defer the synchronous DOMPurify+marked sanitize off the current task so the
  // interaction/stream paint lands first — cuts INP processing time (#4537).
  // Fire-and-forget (no async ripple through the sync streaming call sites);
  // guarded so a detached bubble (panel closed mid-flight) is skipped.
  private renderMarkdownDeferred(el: HTMLElement, content: string): void {
    void yieldToMain().then(() => {
      if (!el.isConnected) return;
      setTrustedHtml(el, renderMarkdown(content));
      // Scroll AFTER the markdown DOM lands — rendered markdown (headers, code
      // fences, lists) is taller than the raw streaming text, so scrolling before
      // this undershoots the true bottom on every completion (#4537 follow-up).
      this.scrollToBottom();
    });
  }

  private finalizeStreamingBubble(bodyEl: HTMLElement, text: string, success: boolean): void {
    if (!success) bodyEl.classList.add('chat-msg-error');
    // renderMarkdownDeferred scrolls to bottom after the markdown DOM is written.
    this.renderMarkdownDeferred(bodyEl, text);
  }

  clear(): void {
    this.streamGuard.begin();
    this.history = [];
    this.streamAbort?.abort();
    this.streamAbort = null;
    this.isStreaming = false;
    this.setSendDisabled(false);
    this.showWelcome();
  }

  private exportChat(): void {
    if (this.history.length === 0) return;
    const lines = [`# WM Analyst Session\n*Exported: ${new Date().toISOString()}*\n`];
    for (const msg of this.history) {
      const role = msg.role === 'user' ? '**You**' : '**Analyst**';
      lines.push(`\n${role}:\n${msg.content}`);
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `wm-analyst-session-${Date.now()}.md`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // Panel.unlockPanel() does `replaceChildren(this.content)` (empties it)
  // when a previously-locked panel transitions to unlocked. The chat surface
  // (chips, messages, quick actions, input row) lives entirely in buildUI()
  // and is only constructed once in the ctor — without a rebuild here, the
  // body would stay empty after the FREE→PRO unlock fired by
  // panel-layout.ts:updatePanelGating(). Re-detect via querySelector so we
  // only pay the cost when the wipe actually happened.
  override unlockPanel(): void {
    super.unlockPanel();
    if (!this.content.querySelector('.chat-analyst-wrapper')) {
      this.buildUI();
    }
  }

  public override clearSensitiveContent(): void {
    this.streamGuard.begin();
    this.history = [];
    this.hasConversation = false;
    this.emptyStateEl = null;
    this.optionsOpen = false;
    this.streamAbort?.abort();
    this.streamAbort = null;
    this.isStreaming = false;
    // An unsent draft belongs to the previous account too.
    if (this.inputEl) this.inputEl.value = '';
    super.clearSensitiveContent();
  }

  override destroy(): void {
    this.streamGuard.begin();
    this.streamAbort?.abort();
    this.streamAbort = null;
    super.destroy();
  }
}
