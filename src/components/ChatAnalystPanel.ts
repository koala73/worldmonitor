import { Panel } from './Panel';
import { enqueueSentryCall } from '@/bootstrap/sentry-defer';
import { t } from '@/services/i18n';
import { SITE_VARIANT } from '@/config/variant';
import { balanceStreamingMarkdown, textDirection } from '@/utils/analyst-markdown';
import { markTableOverflow, restoreTableScroll, tableScrollOffsets } from '@/utils/analyst-table-scroll';
import { buildCitationList, linkCitationMarkers, renderAnalystMarkdown } from '@/utils/analyst-answer';
import { exportAnswerMarkdown, exportPlainText } from '@/utils/analyst-export';
import { chipsOnOneLine, parseImageryCredits, sourceChipLabel } from '@/utils/analyst-sources';
import { yieldToMain } from '@/utils/after-paint';
import { LatestRequestGuard } from '@/utils/latest-request-guard';
import { premiumFetch } from '@/services/premium-fetch';
import { isTimeoutOrAbortError } from '@/services/timeout-signal';
import { getAuthState } from '@/services/auth-state';
import { getEntitlementState, isEntitlementActive } from '@/services/entitlements';
import {
  PanelGateReason,
  readClientEntitlementBelief,
  readPremiumAccessGrant,
} from '@/services/panel-gating';
import {
  getAnalystLockedPreview,
  type AnalystPreviewSample,
} from './analyst-locked-preview';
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
  type AnalystEntrySurface,
} from '@/services/analytics';
import { h, isImeEnter, replaceChildren, setTrustedHtml } from '@/utils/dom-utils';
import {
  getAnalystActionExecutionTier,
  isDashboardControlAction,
  parseAgentBusAction,
  type AgentBusAction,
  type AnalystActionExecutionTier,
  type AnalystUndoOutcome,
  type DashboardControlAction,
  type EnablePanelAction,
  type OpenBillingAction,
  type SuggestWidgetAction,
} from '../../shared/agent-bus-actions';
import {
  formatCitationSourceLine,
  parseCitations,
  trimPartialCitationMarker,
  type AnalystCitation,
} from '../../shared/analyst-citations';
import { getEventElement } from '@/utils/event-element';

const API_URL = '/api/chat-analyst';
/** The analyst reads this much of a question; api/chat-analyst.ts drops the rest. */
const MAX_QUESTION_CHARS = 500;
const MAX_HISTORY = 20;
const MAX_HISTORY_MESSAGE_CHARS = 2400;
let nextOptionsDrawerId = 0;
let nextPreviewPanelId = 0;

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
  /** Articles the answer's [n] markers link to; kept for export only. */
  citations?: AnalystCitation[];
  /** Credit lines the answer's imagery owes; kept for export only. */
  imageryCredits?: string[];
}

interface MetaEvent {
  sources: string[];
  degraded: boolean;
  /** Untrusted until parseCitations() has checked it (#11958). */
  citations?: unknown;
  /** Untrusted until parseImageryCredits() has checked it (#12020). */
  imageryCredits?: unknown;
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
  undo?: () => Promise<AnalystUndoOutcome>;
}

type DashboardActionHandler = (
  action: DashboardControlAction,
) => DashboardControlResult | Promise<DashboardControlResult>;

function defaultActionLabel(action: AgentBusAction): string {
  if (action.label) return action.label;
  switch (action.type) {
    case 'open_panel': return `Open ${action.panelId}`;
    case 'enable_panel': return `Enable & open ${action.panelId}`;
    case 'set_view': return action.view ? `Move map to ${action.view}` : 'Move map';
    case 'focus_country': return `Focus ${action.iso2}`;
    case 'set_time_range': return `Set time range to ${action.timeRange}`;
    case 'set_layers': return 'Update map layers';
    case 'set_map_mode': return `Switch map to ${action.mode.toUpperCase()}`;
    case 'open_settings': return action.section ? `Open ${action.section} settings` : 'Open Settings';
    case 'open_billing': return action.intent === 'manage' ? 'Open Account & Billing' : 'Open Account & Plans';
    case 'open_investigation': return `Open ${action.investigationId}`;
    case 'pin_investigation': return `Pin ${action.investigationId}`;
    case 'suggest-widget': return 'Create chart widget';
  }
}

/** Status text after a handoff opens: names the destination, whatever label the chip carried. */
function handoffOpenedText(action: AgentBusAction | undefined, label: string): string {
  if (action?.type === 'suggest-widget') return 'Opened the widget creator';
  if (action?.type === 'open_billing') {
    return action.intent === 'manage' ? 'Opened Account & Billing' : 'Opened Account & Plans';
  }
  return `Opened ${label.replace(/^Open\s+/i, '')}`;
}

function enablePanelLabelFromOpenAction(label: string | undefined, panelId: string): string {
  const cleaned = label?.replace(/^Open\s+/i, '').trim();
  return `Enable & open ${cleaned || panelId}`;
}

export class ChatAnalystPanel extends Panel {
  private history: ChatMessage[] = [];
  private domainFocus = 'all';
  private entrySurface: AnalystEntrySurface | 'grid' = 'grid';
  private streamAbort: AbortController | null = null;
  private streamGuard = new LatestRequestGuard();
  private isStreaming = false;
  private dashboardActionHandler: DashboardActionHandler | null = null;
  private geoContextProvider: (() => string | null) | null = null;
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
  private contentDelegationAttached = false;
  private scrollToBottomRaf: number | null = null;
  private readonly actionFooters = new WeakMap<HTMLElement, HTMLElement>();
  /** Per answer body: the validated article list its [n] markers may link to. */
  private readonly answerCitations = new WeakMap<HTMLElement, AnalystCitation[]>();
  /** Per answer body: the Sources list rendered under it. */
  private readonly citationLists = new WeakMap<HTMLElement, HTMLElement>();
  /** Per answer body: the imagery credit lines shown under it. */
  private readonly answerImageryCredits = new WeakMap<HTMLElement, string[]>();
  /** Refits every collapsed source-chip row when the panel width changes. */
  private chipResizeObserver: ResizeObserver | null = null;

  constructor() {
    super({
      id: 'chat-analyst',
      title: 'WM Analyst',
      premium: 'locked',
      infoTooltip: t('components.chatAnalyst.infoTooltip'),
    });
    this.buildUI();
  }

  /**
   * Where the panel reads the country the user is looking at (the open country
   * brief) for each question's geoContext (#12010). Read at send time.
   */
  public setGeoContextProvider(provider: () => string | null): void {
    this.geoContextProvider = provider;
  }

  private currentGeoContext(): string | null {
    try {
      const code = this.geoContextProvider?.()?.trim().toUpperCase() ?? '';
      return /^[A-Z]{2}$/.test(code) ? code : null;
    } catch {
      return null;
    }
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

    // Collapsible Options drawer (domain focus)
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

    optionsDrawer.appendChild(focusGroup);

    // Messages container (holds empty welcome state + starter prompts when empty)
    const messages = h('div', { className: 'chat-analyst-messages' });
    this.messagesEl = messages;
    // unlockPanel() can rebuild the chat; release the observer of the old message list.
    this.chipResizeObserver?.disconnect();
    this.chipResizeObserver = null;
    if (typeof ResizeObserver !== 'undefined') {
      let lastWidth = -1;
      const chipWidths = new WeakMap<Element, number>();
      this.chipResizeObserver = new ResizeObserver((entries) => {
        const rows = new Set<HTMLElement>();
        for (const entry of entries) {
          const width = Math.round(entry.contentRect.width);
          if (entry.target === messages) {
            if (width === lastWidth) continue;
            lastWidth = width;
            for (const row of messages.querySelectorAll<HTMLElement>('.chat-source-chips:not(.is-expanded)')) rows.add(row);
          } else {
            // A row's first chip changes width with the panel text size, while the list keeps its width.
            if (width === 0 || chipWidths.get(entry.target) === width) continue;
            chipWidths.set(entry.target, width);
            const row = entry.target.closest<HTMLElement>('.chat-source-chips:not(.is-expanded)');
            if (row) rows.add(row);
          }
        }
        for (const row of rows) this.fitSourceChips(row);
      });
      this.chipResizeObserver.observe(messages);
    }

    // Input row (just the composer + Send button)
    const inputRow = h('div', { className: 'chat-analyst-input-row' });
    const textarea = document.createElement('textarea');
    textarea.className = 'chat-analyst-input panel-input';
    textarea.placeholder = 'Ask the analyst...';
    textarea.rows = 2;
    textarea.maxLength = MAX_QUESTION_CHARS;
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
    this.updateOptionsSummary();
    this.attachListeners();
  }

  private attachListeners(): void {
    // Click + keydown are both delegated on this.content (the persistent
    // panel content div), so attaching exactly once survives every buildUI()
    // re-render — including the FREE→PRO unlock rebuild path. Re-attaching
    // would duplicate handlers and fire send() N times per Enter.
    if (this.contentDelegationAttached) return;
    this.contentDelegationAttached = true;

    this.content.addEventListener('click', (e) => {
      const target = getEventElement(e.target);
      if (!target) return;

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
    // The cleared answers' chips need no more watching.
    if (this.chipResizeObserver) {
      this.chipResizeObserver.disconnect();
      this.chipResizeObserver.observe(this.messagesEl);
    }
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
      body.dir = textDirection(content);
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
    const body = bubble.querySelector<HTMLElement>('.chat-msg-body');
    const credits = parseImageryCredits(meta.imageryCredits);
    if (body && credits.length > 0) {
      this.answerImageryCredits.set(body, credits);
      // Under the answer, where an image's credit belongs; never in the prose (#12020).
      body.insertAdjacentElement('afterend', h('p', { className: 'chat-imagery-credit' }, credits.join(' · ')));
    }
    if (meta.sources.length === 0 && !meta.degraded) return;
    const chipsRow = h('div', { className: 'chat-source-chips' });
    if (meta.degraded) {
      // First, so a collapsed row never hides it.
      chipsRow.appendChild(h('span', { className: 'chat-source-chip chat-source-chip--warn' }, '⚠ partial'));
    }
    for (const src of meta.sources) {
      if (typeof src !== 'string') continue;
      chipsRow.appendChild(h('span', { className: 'chat-source-chip', dataset: { source: src } }, sourceChipLabel(src)));
    }
    const more = h('button', { type: 'button', className: 'chat-source-chip chat-source-more', hidden: true }) as HTMLButtonElement;
    const firstChip = chipsRow.querySelector<HTMLElement>('.chat-source-chip[data-source]');
    more.addEventListener('click', () => {
      if (firstChip) this.chipResizeObserver?.unobserve(firstChip);
      chipsRow.classList.add('is-expanded');
      for (const chip of chipsRow.querySelectorAll<HTMLElement>('.chat-source-chip[data-source]')) chip.hidden = false;
      more.remove();
    });
    chipsRow.appendChild(more);
    // Insert chips row before the body element inside the bubble
    if (body) bubble.insertBefore(chipsRow, body);
    this.fitSourceChips(chipsRow);
    if (firstChip) this.chipResizeObserver?.observe(firstChip);
  }

  /** One line of chips; the rest go behind a "+N" button that shows them (#12021). */
  private fitSourceChips(row: HTMLElement): void {
    const more = row.querySelector<HTMLButtonElement>('.chat-source-more');
    if (!more || !row.isConnected) return;
    const chips = [...row.querySelectorAll<HTMLElement>('.chat-source-chip[data-source]')];
    for (const chip of chips) chip.hidden = false;
    more.hidden = true;
    const style = getComputedStyle(row);
    const gap = parseFloat(style.columnGap) || 0;
    const fixed = [...row.querySelectorAll<HTMLElement>('.chat-source-chip--warn')]
      .reduce((sum, chip) => sum + chip.getBoundingClientRect().width + gap, 0);
    const available = row.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0) - fixed;
    // No layout yet (a hidden panel): leave every chip showing.
    if (available <= 0) return;
    more.textContent = `+${chips.length}`;
    more.hidden = false;
    const moreWidth = more.getBoundingClientRect().width;
    more.hidden = true;
    const fit = chipsOnOneLine(chips.map((chip) => chip.getBoundingClientRect().width), available, gap, moreWidth);
    if (fit >= chips.length) return;
    for (const chip of chips.slice(fit)) chip.hidden = true;
    const hidden = chips.length - fit;
    more.textContent = `+${hidden}`;
    more.setAttribute('aria-label', `Show ${hidden} more source${hidden === 1 ? '' : 's'}`);
    more.title = chips.slice(fit).map((chip) => chip.textContent ?? '').join(', ');
    more.hidden = false;
  }

  private insertActionNode(bubble: HTMLElement, node: HTMLElement): void {
    let footer = this.actionFooters.get(bubble);
    if (!footer || footer.parentNode !== bubble) {
      footer = h('div', { className: 'chat-action-chips' });
      bubble.appendChild(footer);
      this.actionFooters.set(bubble, footer);
    }
    footer.appendChild(node);
    this.keepActionNodeInView(node);
  }

  private keepActionNodeInView(node: HTMLElement): void {
    if (this.messagesEl.lastElementChild?.contains(node)) {
      this.scrollToBottom();
      return;
    }
    this.cancelPendingScrollToBottom();
    const containerRect = this.messagesEl.getBoundingClientRect();
    const nodeRect = node.getBoundingClientRect();
    if (containerRect.height <= 0 || nodeRect.height <= 0) return;
    if (nodeRect.top < containerRect.top) {
      this.messagesEl.scrollTop += nodeRect.top - containerRect.top;
    } else if (nodeRect.bottom > containerRect.bottom) {
      this.messagesEl.scrollTop += nodeRect.bottom - containerRect.bottom;
    }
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
    if (parsedAction.type === 'pin_investigation') {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chat-action-chip chat-action-chip--confirm';
      chip.dataset.actionType = 'pin_investigation';
      chip.dataset.actionTier = 'confirm';
      chip.dataset.investigationId = parsedAction.investigationId;
      chip.textContent = `${parsedAction.label ?? `Pin ${parsedAction.investigationId}`} →`;
      trackAnalystControlAction('pin_investigation', 'proposed', undefined, 'confirm');
      chip.addEventListener('click', () => {
        if (chip.disabled) return;
        chip.disabled = true;
        window.dispatchEvent(new CustomEvent('wm:pin-investigation-request', {
          detail: {
            investigationId: parsedAction.investigationId,
            onSuccess: () => {
              trackAnalystControlAction('pin_investigation', 'confirmed', undefined, 'confirm');
              chip.textContent = `Pinned: ${parsedAction.investigationId}`;
            },
            onError: () => {
              trackAnalystControlAction('pin_investigation', 'denied', 'action_error', 'confirm');
              chip.disabled = false;
              chip.textContent = `Pin failed — retry ${parsedAction.investigationId}`;
            },
            onCancel: () => {
              trackAnalystControlAction('pin_investigation', 'skipped', 'account_changed', 'confirm');
              chip.disabled = false;
              chip.textContent = `${parsedAction.label ?? `Pin ${parsedAction.investigationId}`} →`;
            },
          },
        }));
      });
      this.insertActionNode(bubble, chip);
      return;
    }

    if (parsedAction.type === 'suggest-widget') {
      this.renderHandoffActionChip(bubble, parsedAction);
      return;
    }

    if (!isDashboardControlAction(parsedAction)) return;

    const tier = getAnalystActionExecutionTier(parsedAction);
    if (tier === 'auto_undo') {
      void this.executeAutoUndoAction(bubble, parsedAction);
      return;
    }
    if (tier === 'confirm') {
      this.renderConfirmActionChip(bubble, parsedAction);
      return;
    }
    this.renderHandoffActionChip(bubble, parsedAction);
  }

  private async runDashboardAction(action: DashboardControlAction): Promise<DashboardControlResult> {
    if (!this.dashboardActionHandler) {
      return this.skippedDashboardAction(action, 'context_unavailable', 'Dashboard context is unavailable.');
    }
    try {
      return await this.dashboardActionHandler(action);
    } catch {
      return {
        ok: false,
        status: 'denied',
        actionType: action.type,
        label: action.label,
        reason: 'action_error',
        message: 'Dashboard action failed. Try again.',
        targets: [],
      };
    }
  }

  private async runHandoffAction(action: DashboardControlAction | SuggestWidgetAction): Promise<DashboardControlResult> {
    if (action.type !== 'suggest-widget') return this.runDashboardAction(action);
    const detail: { initialMessage: string; launch?: Promise<string> } = { initialMessage: action.prefill };
    this.element.dispatchEvent(new CustomEvent('wm:open-widget-creator', { bubbles: true, detail }));
    const outcome = await (detail.launch ?? Promise.resolve('failed')).catch(() => 'failed');
    if (outcome === 'gated') {
      return {
        ok: false,
        status: 'skipped',
        label: action.label,
        reason: 'gated',
        message: 'Sign in or upgrade to open the widget creator.',
        targets: [],
      };
    }
    if (outcome === 'failed' || outcome === 'stale') {
      return {
        ok: false,
        status: outcome === 'failed' ? 'denied' : 'skipped',
        label: action.label,
        reason: outcome === 'failed' ? 'action_error' : 'stale',
        message: 'The widget creator did not open.',
        targets: [],
      };
    }
    return { ok: true, status: 'applied', label: action.label, message: 'Opened the widget creator.', targets: [] };
  }

  private async executeAutoUndoAction(
    bubble: HTMLElement,
    action: DashboardControlAction,
  ): Promise<void> {
    const result = await this.runDashboardAction(action);

    // Upgrade a disabled-panel denial into a 1-click Tier 2 confirm chip
    // instead of dead-ending on "not applied" (no silent persistent mutation).
    if (!result.ok && action.type === 'open_panel' && result.reason === 'panel_disabled') {
      trackAnalystControlAction('open_panel', 'denied', 'panel_disabled', 'auto_undo');
      const enableAction: EnablePanelAction = {
        type: 'enable_panel',
        panelId: action.panelId,
        openAfter: true,
        label: enablePanelLabelFromOpenAction(action.label, action.panelId),
        reason: 'Panel is currently disabled. Click to enable and open it.',
      };
      this.renderConfirmActionChip(bubble, enableAction, 'panel_disabled_recovery');
      return;
    }

    if (result.actionType) {
      trackAnalystControlAction(result.actionType, result.status, result.reason, 'auto_undo');
    }
    this.renderDashboardControlStatus(bubble, result, action, 'auto_undo');

    // Offer an upgrade handoff chip when a panel requires a higher plan.
    if (!result.ok && result.reason === 'panel_not_entitled') {
      const billingAction: OpenBillingAction = {
        type: 'open_billing',
        intent: 'upgrade',
        label: 'View plans & upgrade',
        reason: 'Open Account & Plans to upgrade.',
      };
      this.renderHandoffActionChip(bubble, billingAction, 'panel_not_entitled_recovery');
    }
  }

  private renderConfirmActionChip(
    bubble: HTMLElement,
    action: DashboardControlAction,
    proposalReason?: string,
  ): void {
    trackAnalystControlAction(action.type, 'proposed', proposalReason, 'confirm');

    const row = h('div', { className: 'chat-action-chip-row' });
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chat-action-chip chat-action-chip--confirm';
    btn.dataset.actionType = action.type;
    btn.dataset.actionTier = 'confirm';
    const label = defaultActionLabel(action);
    btn.textContent = `${label} \u2192`;
    btn.title = action.reason ?? 'Click to apply this dashboard change.';

    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      btn.disabled = true;
      void (async () => {
        const result = await this.runDashboardAction(action);
        const statusForTelemetry = result.ok ? 'confirmed' : result.status;
        trackAnalystControlAction(action.type, statusForTelemetry, result.reason, 'confirm');
        this.populateStatusRow(row, result, action, 'confirm');
        if (!result.ok && result.reason === 'panel_not_entitled') {
          const billingAction: OpenBillingAction = {
            type: 'open_billing',
            intent: 'upgrade',
            label: 'View plans & upgrade',
            reason: 'Open Account & Plans to upgrade.',
          };
          this.renderHandoffActionChip(bubble, billingAction, 'panel_not_entitled_recovery');
        }
      })();
    });

    row.appendChild(btn);
    this.insertActionNode(bubble, row);
  }

  private renderHandoffActionChip(
    bubble: HTMLElement,
    action: DashboardControlAction | SuggestWidgetAction,
    proposalReason?: string,
  ): void {
    const reason = proposalReason ?? (action.type === 'open_billing' ? action.intent : undefined);
    trackAnalystControlAction(action.type, 'proposed', reason, 'handoff');

    const row = h('div', { className: 'chat-action-chip-row' });
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chat-action-chip chat-action-chip--handoff';
    btn.dataset.actionType = action.type;
    btn.dataset.actionTier = 'handoff';
    const label = defaultActionLabel(action);
    btn.textContent = `${label} \u2192`;
    btn.title = ('reason' in action ? action.reason : undefined) ?? label;

    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      btn.disabled = true;
      void (async () => {
        const result = await this.runHandoffAction(action);
        trackAnalystControlAction(action.type, result.ok ? 'applied' : result.status, result.reason, 'handoff');
        if (!result.ok && (result.reason === 'action_error' || result.reason === 'stale' || result.reason === 'gated')) {
          btn.disabled = false;
          btn.textContent = result.reason === 'gated'
            ? 'Sign in or upgrade \u2192'
            : `Retry ${label} \u2192`;
          btn.title = result.message;
          return;
        }
        this.populateStatusRow(row, result, action, 'handoff');
      })();
    });

    row.appendChild(btn);
    this.insertActionNode(bubble, row);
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

  private populateStatusRow(
    row: HTMLElement,
    result: DashboardControlResult,
    action: AgentBusAction | undefined,
    tier: AnalystActionExecutionTier,
  ): void {
    const label = result.label ?? (action ? defaultActionLabel(action) : 'dashboard action');
    const chip = document.createElement('span');
    chip.className = `chat-action-chip chat-action-chip--control chat-action-chip--${result.ok ? 'applied' : result.status}`;
    chip.textContent = result.ok
      ? (tier === 'handoff' ? handoffOpenedText(action, label) : `Applied: ${label}`)
      : `${label} not applied`;
    chip.title = result.message;

    const nodes: HTMLElement[] = [chip];
    if (tier !== 'handoff' && result.ok && typeof result.undo === 'function') {
      const undoFn = result.undo;
      const undoBtn = document.createElement('button');
      undoBtn.type = 'button';
      undoBtn.className = 'chat-action-undo-btn';
      undoBtn.dataset.actionUndo = result.actionType ?? action?.type ?? 'action';
      undoBtn.textContent = 'Undo';
      undoBtn.title = `Undo ${label}`;
      undoBtn.addEventListener('click', () => {
        if (undoBtn.disabled) return;
        undoBtn.disabled = true;
        void (async () => {
          let outcome: AnalystUndoOutcome;
          try {
            outcome = await undoFn();
          } catch {
            outcome = 'failed';
          }
          if (outcome === 'undone') {
            const actionType = result.actionType ?? action?.type;
            if (actionType) {
              trackAnalystControlAction(actionType, 'undone', 'user_undo', tier);
            }
            chip.className = 'chat-action-chip chat-action-chip--control chat-action-chip--undone';
            chip.textContent = `Undone: ${label}`;
            replaceChildren(row, chip);
          } else if (outcome === 'wrong_tab') {
            undoBtn.disabled = false;
            undoBtn.title = 'Switch back to the tab where this was done, then Undo.';
          } else if (outcome === 'superseded') {
            undoBtn.textContent = 'Can\u2019t undo';
            undoBtn.title = 'The dashboard changed after this action. Undo would discard that change.';
          } else {
            undoBtn.disabled = false;
          }
        })();
      });
      nodes.push(undoBtn);
    }

    replaceChildren(row, ...nodes);
    if (row.parentNode) {
      this.keepActionNodeInView(row);
    }
  }

  private renderDashboardControlStatus(
    bubble: HTMLElement,
    result: DashboardControlResult,
    action?: AgentBusAction,
    tier: AnalystActionExecutionTier = 'auto_undo',
  ): void {
    const row = h('div', { className: 'chat-action-chip-row' });
    this.populateStatusRow(row, result, action, tier);
    this.insertActionNode(bubble, row);
  }

  private cancelPendingScrollToBottom(): void {
    if (this.scrollToBottomRaf !== null) {
      cancelAnimationFrame(this.scrollToBottomRaf);
      this.scrollToBottomRaf = null;
    }
  }

  private scrollToBottom(): void {
    this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
    this.cancelPendingScrollToBottom();
    this.scrollToBottomRaf = requestAnimationFrame(() => {
      this.scrollToBottomRaf = null;
      this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
    });
  }

  private setSendDisabled(disabled: boolean): void {
    const btn = this.content.querySelector('[data-action="send"]') as HTMLButtonElement | null;
    if (btn) btn.disabled = disabled;
    if (this.inputEl) this.inputEl.disabled = disabled;
  }

  public setEntrySurface(surface: AnalystEntrySurface | 'grid'): void {
    this.entrySurface = surface;
  }

  async send(query: string): Promise<void> {
    if (this.isStreaming) return;
    this.isStreaming = true;
    this.setSendDisabled(true);

    const trimmedQuery = query.trim().slice(0, MAX_QUESTION_CHARS);
    if (!trimmedQuery) {
      this.isStreaming = false;
      this.setSendDisabled(false);
      return;
    }

    const requestAuthState = getAuthState();
    const requestUserId = requestAuthState.user?.id ?? null;
    const requestBelief = readClientEntitlementBelief(requestAuthState);
    const entitlement = getEntitlementState();
    const complete = trackAnalystQuestionSent(bucketAnalystTier({
      planKey: isEntitlementActive(entitlement, Date.now()) ? (entitlement?.planKey ?? null) : null,
      accessGrant: readPremiumAccessGrant(requestAuthState),
      hasUser: Boolean(requestAuthState.user),
    }), this.entrySurface);

    this.setOptionsOpen(false);
    this.dismissWelcome();
    this.hasConversation = true;
    this.updateToolbarActions();
    this.appendMessage('user', trimmedQuery);

    const trimmedHistory = this.history.slice(-MAX_HISTORY).map((m) => ({
      role: m.role,
      content: m.content.slice(0, MAX_HISTORY_MESSAGE_CHARS),
    }));

    const { bubble, body: streamingBody } = this.appendStreamingBubble();
    let accumulatedText = '';
    let answerDelivered = false;

    const controller = new AbortController();
    const generation = this.streamGuard.begin();
    this.streamAbort = controller;

    try {
      const geoContext = this.currentGeoContext();
      const res = await premiumFetch(API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          history: trimmedHistory,
          query: trimmedQuery,
          domainFocus: this.domainFocus,
          ...(geoContext ? { geoContext } : {}),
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
      // An answer cut at the token limit can end inside a marker ("[2").
      accumulatedText = trimPartialCitationMarker(accumulatedText, { final: true });
      if (finished === 'done') {
        this.finalizeStreamingBubble(streamingBody, accumulatedText, true);
        answerDelivered = accumulatedText.trim().length > 0;
        this.pushHistory(trimmedQuery, accumulatedText, this.answerCitations.get(streamingBody), this.answerImageryCredits.get(streamingBody));
        return;
      }

      // Stream ended without a done event — response was truncated mid-stream
      if (accumulatedText) {
        this.finalizeStreamingBubble(streamingBody, `${accumulatedText}\n\n⚠ *Response may be incomplete.*`, false);
        // Do not push to history — a truncated answer would corrupt the conversation context
      } else {
        this.finalizeStreamingBubble(streamingBody, '⚠ Response cut off. Try again.', false);
      }
    } catch (error) {
      if (!this.streamGuard.isCurrent(generation)) return;
      if (accumulatedText && (controller.signal.aborted || isTimeoutOrAbortError(error))) {
        this.finalizeStreamingBubble(streamingBody, `${trimPartialCitationMarker(accumulatedText, { final: true })}\n\n*Response cut off.*`, true);
      } else if (controller.signal.aborted) {
        this.finalizeStreamingBubble(streamingBody, '⚠ Request cancelled.', false);
      } else {
        this.finalizeStreamingBubble(streamingBody, '⚠ Network error. Try again.', false);
      }
    } finally {
      const cancelled = controller.signal.aborted || !this.streamGuard.isCurrent(generation);
      complete(cancelled ? 'cancelled' : answerDelivered ? 'succeeded' : 'failed');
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

  private pushHistory(query: string, response: string, citations?: AnalystCitation[], imageryCredits?: string[]): void {
    this.history.push({ role: 'user', content: query });
    this.history.push({
      role: 'assistant',
      content: response,
      ...(citations?.length ? { citations } : {}),
      ...(imageryCredits?.length ? { imageryCredits } : {}),
    });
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
    let deltaCount = 0;
    const damaged = (): 'error' => {
      void reader.cancel().catch(() => {});
      enqueueSentryCall(s => s.captureMessage('Analyst stream integrity failure', { level: 'error' }));
      this.finalizeStreamingBubble(bodyEl, '⚠ Response damaged in transit. Try again.', false);
      return 'error';
    };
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
          if (!line.startsWith('data:')) continue;
          if (!line.slice(5).trim()) continue;
          try {
            const payload = JSON.parse(line.slice(5)) as {
              delta?: string;
              deltaCount?: number;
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
              this.answerCitations.set(bodyEl, parseCitations(payload.meta.citations));
            }
            if (payload.action) {
              this.renderActionChip(bubble, payload.action);
            }
            if (payload.delta !== undefined) {
              if (typeof payload.delta !== 'string') return damaged();
              deltaCount++;
              accumulated += payload.delta;
              onToken(accumulated);
              scheduleRender();
            }
            if (payload.done === true) {
              // Older deployed endpoints do not include the count.
              if (payload.deltaCount !== undefined && payload.deltaCount !== deltaCount) return damaged();
              return accumulated.trim() ? 'done' : damaged();
            }
            if (payload.delta === undefined && !payload.meta && !payload.action) return damaged();
          } catch {
            return damaged();
          }
        }
      }
      return 'incomplete';
    } finally {
      streaming = false;
    }
  }

  private renderStreamingMarkdown(bodyEl: HTMLElement, text: string): void {
    // An unfinished trailing marker ("[1") is held back until it closes, so
    // the frame never shows a half-written citation.
    const offsets = tableScrollOffsets(bodyEl);
    setTrustedHtml(bodyEl, renderAnalystMarkdown(balanceStreamingMarkdown(trimPartialCitationMarker(text))));
    bodyEl.dir = textDirection(bodyEl.textContent ?? '');
    // Each frame replaces the table boxes, so link citations first, then
    // restore the reader's scroll place and measure overflow on the final DOM.
    linkCitationMarkers(bodyEl, this.answerCitations.get(bodyEl) ?? []);
    restoreTableScroll(bodyEl, offsets);
    markTableOverflow(bodyEl);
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
      const offsets = tableScrollOffsets(el);
      setTrustedHtml(el, renderAnalystMarkdown(content));
      el.dir = textDirection(el.textContent ?? '');
      this.renderCitationList(el, linkCitationMarkers(el, this.answerCitations.get(el) ?? []));
      restoreTableScroll(el, offsets);
      markTableOverflow(el);
      // Scroll AFTER the markdown DOM lands — rendered markdown (headers, code
      // fences, lists) is taller than the raw streaming text, so scrolling before
      // this undershoots the true bottom on every completion (#4537 follow-up).
      this.scrollToBottom();
    });
  }

  private renderCitationList(bodyEl: HTMLElement, cited: number[]): void {
    this.citationLists.get(bodyEl)?.remove();
    const list = buildCitationList(this.answerCitations.get(bodyEl) ?? [], cited);
    if (!list) return;
    // Directly under the answer, above any action chips footer.
    bodyEl.insertAdjacentElement('afterend', list);
    this.citationLists.set(bodyEl, list);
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
      if (msg.role === 'user') {
        lines.push(`\n**You**:\n${exportPlainText(msg.content)}`);
        continue;
      }
      const { markdown, cited: citedNumbers } = exportAnswerMarkdown(msg.content, msg.citations ?? []);
      // The blank line lets any block open the answer; a list starting past 1
      // cannot interrupt the label's paragraph.
      lines.push(`\n**Analyst**:\n\n${markdown}`);
      const markers = new Set(citedNumbers);
      const cited = (msg.citations ?? []).filter((c) => markers.has(c.n));
      if (cited.length > 0) {
        lines.push('\nSources:');
        for (const c of cited) lines.push(formatCitationSourceLine(c));
      }
      if (msg.imageryCredits?.length) lines.push(`\nImagery: ${exportPlainText(msg.imageryCredits.join('; '))}`);
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `wm-analyst-session-${Date.now()}.md`;
    a.click();
    URL.revokeObjectURL(url);
  }

  public override showGatedCta(reason: PanelGateReason, onAction: () => void): void {
    super.showGatedCta(reason, onAction);
    if (reason === PanelGateReason.ANONYMOUS || reason === PanelGateReason.FREE_TIER) {
      this.decorateLockedPreview(reason);
    }
  }

  private renderLockedSampleCard(container: HTMLElement, sample: AnalystPreviewSample): void {
    const metaRow = h('div', { className: 'chat-locked-meta' },
      h('span', { className: 'chat-locked-badge' }, 'Example output'),
    );
    if (sample.sources.length > 0) {
      const sourceRow = h('div', { className: 'chat-locked-sources' });
      for (const src of sample.sources) {
        sourceRow.appendChild(h('span', { className: 'chat-locked-source' }, src));
      }
      metaRow.appendChild(sourceRow);
    }

    const promptRow = h('div', { className: 'chat-locked-prompt' },
      h('span', { className: 'chat-locked-role' }, 'You'),
      h('p', { className: 'chat-locked-question' }, sample.question),
    );

    const replyBox = h('div', { className: 'chat-locked-reply' });
    for (const section of sample.sections) {
      if (section.heading) {
        replyBox.appendChild(h('div', { className: 'chat-locked-section-label' }, section.heading));
      }
      replyBox.appendChild(h('p', { className: 'chat-locked-text' }, section.body));
    }

    const rows = [metaRow, promptRow, replyBox];
    if (sample.actions.length > 0) {
      const actionsRow = h('div', { className: 'chat-locked-actions' });
      for (const action of sample.actions) {
        actionsRow.appendChild(
          h('span', { className: 'chat-locked-action-pill' }, `\u2197 ${action}`),
        );
      }
      rows.push(actionsRow);
    }
    if (sample.note) rows.push(h('p', { className: 'chat-locked-note' }, sample.note));

    replaceChildren(container, ...rows);
  }

  private decorateLockedPreview(reason: PanelGateReason.ANONYMOUS | PanelGateReason.FREE_TIER): void {
    const lockedState = this.content.querySelector<HTMLElement>('.panel-locked-state');
    if (!lockedState || lockedState.dataset.previewReason === reason) return;

    const ctaBtn = lockedState.querySelector<HTMLButtonElement>('.panel-locked-cta');
    const gateDesc = lockedState.querySelector<HTMLElement>('.panel-locked-desc');
    if (!ctaBtn || !gateDesc) return;

    const preview = getAnalystLockedPreview(SITE_VARIANT);
    if (preview.samples.length === 0) return;

    lockedState.classList.add('chat-analyst-locked');
    lockedState.dataset.previewReason = reason;

    const intro = h('div', { className: 'chat-locked-intro' },
      h('div', { className: 'chat-locked-headline' }, preview.headline),
      h('p', { className: 'chat-locked-summary' }, preview.summary),
    );

    const previewBox = h('div', { className: 'chat-locked-preview' });
    const tabList = h('div', { className: 'chat-locked-tabs' });
    tabList.setAttribute('role', 'tablist');
    tabList.setAttribute('aria-label', 'WM Analyst example briefs');

    // Every sample card sits in one grid cell and one is visible, so the
    // window keeps the height of the tallest card and the tabs do not move
    // under the pointer when the sample changes.
    const cardStack = h('div', { className: 'chat-locked-cards' });
    const previewPanelId = `wm-analyst-preview-panel-${++nextPreviewPanelId}`;
    const tabButtons: HTMLButtonElement[] = [];
    const sampleCards: HTMLElement[] = [];
    const selectSample = (index: number): void => {
      tabButtons.forEach((btn, i) => {
        const active = i === index;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
        btn.tabIndex = active ? 0 : -1;
        sampleCards[i]?.classList.toggle('chat-locked-card--inactive', !active);
      });
    };

    preview.samples.forEach((sample, index) => {
      const tabId = `${previewPanelId}-tab-${sample.id}`;
      const cardId = `${previewPanelId}-${sample.id}`;
      const sampleCard = h('div', {
        className: `chat-locked-card${index === 0 ? '' : ' chat-locked-card--inactive'}`,
        id: cardId,
      });
      sampleCard.setAttribute('role', 'tabpanel');
      sampleCard.setAttribute('aria-labelledby', tabId);
      sampleCard.tabIndex = 0;
      this.renderLockedSampleCard(sampleCard, sample);
      sampleCards.push(sampleCard);
      cardStack.appendChild(sampleCard);
      const tabBtn = h('button', {
        className: `chat-locked-tab${index === 0 ? ' active' : ''}`,
        id: tabId,
        type: 'button',
        dataset: { previewSample: sample.id },
      }, sample.tabLabel) as HTMLButtonElement;
      tabBtn.setAttribute('role', 'tab');
      tabBtn.setAttribute('aria-selected', String(index === 0));
      tabBtn.setAttribute('aria-controls', cardId);
      tabBtn.tabIndex = index === 0 ? 0 : -1;
      tabBtn.addEventListener('click', () => selectSample(index));
      tabBtn.addEventListener('keydown', (e) => {
        const last = tabButtons.length - 1;
        const next = new Map([
          ['ArrowRight', index === last ? 0 : index + 1],
          ['ArrowLeft', index === 0 ? last : index - 1],
          ['Home', 0],
          ['End', last],
        ]).get(e.key);
        if (next === undefined) return;
        e.preventDefault();
        selectSample(next);
        tabButtons[next]?.focus();
      });
      tabButtons.push(tabBtn);
      tabList.appendChild(tabBtn);
    });

    previewBox.append(tabList, cardStack);

    const capList = h('ul', { className: 'chat-locked-caps' });
    for (const cap of preview.capabilities) {
      capList.appendChild(h('li', {}, cap));
    }

    // The samples scroll in their own region. The gate sits below it, so the
    // button stays in view in a short panel and nothing scrolls beneath it.
    const body = h('div', { className: 'chat-locked-body' }, intro, previewBox, capList);
    const footer = h('div', { className: 'chat-locked-footer' }, gateDesc, ctaBtn);

    replaceChildren(lockedState, body, footer);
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
    this.chipResizeObserver?.disconnect();
    this.chipResizeObserver = null;
    this.cancelPendingScrollToBottom();
    this.streamGuard.begin();
    this.streamAbort?.abort();
    this.streamAbort = null;
    super.destroy();
  }
}
