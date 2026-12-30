import { Panel } from './Panel';
import { createLazyClient, getRpcBaseUrl } from '@/services/rpc-client';
import { premiumFetch } from '@/services/premium-fetch';
import { h, replaceChildren, setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { yieldToMain } from '@/utils/after-paint';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import type { NewsItem, DeductContextDetail } from '@/types';
import { buildNewsContext } from '@/utils/news-context';
import { getActiveFrameworkForPanel } from '@/services/analysis-framework-store';
import { hasPremiumAccess } from '@/services/panel-gating';
import { FrameworkSelector } from './FrameworkSelector';
import { extractDeductionProbability } from './deduction-probability';
import { IntelligenceServiceClient } from '@/services/generated-rpc-clients';

// deduct-situation + list-market-implications are premium-gated.
const getIntelligenceClient = createLazyClient(() => new IntelligenceServiceClient(getRpcBaseUrl(), { fetch: premiumFetch }));

const COOLDOWN_MS = 5_000;

// The analysis is LLM markdown grounded on RSS headlines, so a headline that
// smuggles markup into the model's output must not become a tracking pixel or
// an outbound link. Text structure only: no images, anchors, or attributes
// beyond class and a list's start number. Same shape as ANALYST_PURIFY_CONFIG in
// src/utils/analyst-answer.ts plus headings and blockquotes, which the deduction
// prompt's sections produce.
export const DEDUCTION_PURIFY_CONFIG = {
  ALLOWED_TAGS: ['p', 'strong', 'em', 'b', 'i', 'br', 'hr',
    'ul', 'ol', 'li', 'code', 'pre', 'blockquote',
    'h1', 'h2', 'h3', 'h4',
    'table', 'thead', 'tbody', 'tr', 'th', 'td',
    'div', 'span'],
  ALLOWED_ATTR: ['class', 'start'],
  ALLOW_DATA_ATTR: false,
  // DOMPurify keeps aria-* even when ALLOWED_ATTR omits them; an injected
  // aria-hidden would hide the analysis from screen readers.
  ALLOW_ARIA_ATTR: false,
};

export class DeductionPanel extends Panel {
    private formEl: HTMLFormElement;
    private inputEl: HTMLTextAreaElement;
    private geoInputEl: HTMLTextAreaElement;
    private resultContainer: HTMLElement;
    private contentRoot: HTMLElement;
    private submitBtn: HTMLButtonElement;
    private isSubmitting = false;
    private getLatestNews?: () => NewsItem[];
    private contextHandler: EventListener;
    private fwSelector: FrameworkSelector;

    constructor(getLatestNews?: () => NewsItem[]) {
        super({
            id: 'deduction',
            title: 'Deduct Situation',
            infoTooltip: 'Use AI intelligence to deduct the timeline and impact of a hypothetical or current event.',
        });

        this.getLatestNews = getLatestNews;

        this.inputEl = h('textarea', {
            className: 'deduction-input panel-input',
            placeholder: 'E.g., What will possibly happen in the next 24 hours in Middle East?',
            required: true,
            maxLength: 500, // deduct-situation reads this much; the rest was cut silently
            rows: 3,
        }) as HTMLTextAreaElement;

        this.geoInputEl = h('textarea', {
            className: 'deduction-geo-input panel-input',
            maxLength: 2000,
            rows: 2,
            placeholder: 'Geographic or situation context (optional)...',
        }) as HTMLTextAreaElement;

        this.submitBtn = h('button', {
            className: 'deduction-submit-btn',
            type: 'submit',
        }, 'Analyze') as HTMLButtonElement;

        const formRow = h('div', { className: 'deduction-form-row' },
            this.geoInputEl,
            this.submitBtn,
        );

        this.formEl = h('form', { className: 'deduction-form' },
            this.inputEl,
            formRow,
        ) as HTMLFormElement;

        this.formEl.addEventListener('submit', this.handleSubmit.bind(this));

        this.resultContainer = h('div', { className: 'deduction-result' });

        const container = h('div', { className: 'deduction-panel-content' },
            this.formEl,
            this.resultContainer
        );
        this.contentRoot = container;

        replaceChildren(this.content, container);

        /* Styles moved to panels.css (PERF-012) */

        this.contextHandler = ((e: CustomEvent<DeductContextDetail>) => {
            const { query, geoContext, autoSubmit } = e.detail;

            if (query) {
                this.inputEl.value = query;
            }
            if (geoContext) {
                this.geoInputEl.value = geoContext;
            }

            this.show();

            this.element.animate([
                { backgroundColor: 'var(--overlay-heavy)' },
                { backgroundColor: 'transparent' }
            ], { duration: 800, easing: 'ease-out' });

            if (autoSubmit && this.inputEl.value && !this.submitBtn.disabled) {
                this.formEl.requestSubmit();
            }
        }) as EventListener;
        document.addEventListener('wm:deduct-context', this.contextHandler);

        this.fwSelector = new FrameworkSelector({ panelId: 'deduction', isPremium: hasPremiumAccess(), panel: this });
        this.header.appendChild(this.fwSelector.el);
    }

    private deductionGeneration = 0;
    private deductionAbort: AbortController | null = null;

    public override clearSensitiveContent(): void {
        this.deductionGeneration += 1;
        // The previous account's request must not keep running (and spending
        // its quota) after the reset; discarding its result is not enough.
        this.deductionAbort?.abort();
        this.deductionAbort = null;
        this.inputEl.value = '';
        this.geoInputEl.value = '';
        this.resultContainer.replaceChildren();
        this.resultContainer.className = 'deduction-result';
        this.isSubmitting = false;
        this.submitBtn.disabled = false;
        super.clearSensitiveContent();
    }

    public override unlockPanel(): void {
        super.unlockPanel();
        if (!this.content.contains(this.contentRoot)) {
            this.resultContainer.replaceChildren();
            this.setContentNodes(this.contentRoot);
        }
    }

    public override destroy(): void {
        document.removeEventListener('wm:deduct-context', this.contextHandler);
        this.fwSelector.destroy();
        super.destroy();
    }

    /** Post-process parsed markdown HTML into visually structured sections. */
    private reformatResult(container: HTMLElement): void {
        const SECTIONS = [
            { re: /^bottom\s+line/i,       cls: 'ds-verdict',   label: 'Bottom Line' },
            { re: /^what\s+we\s+know/i,    cls: 'ds-evidence',  label: 'What We Know' },
            { re: /^most\s+likely\s+path/i, cls: 'ds-primary',  label: 'Most Likely Path' },
            { re: /^alternative\s+path/i,  cls: 'ds-alt',       label: 'Alternative Paths' },
            { re: /^confidence/i,          cls: 'ds-confidence', label: 'Confidence' },
        ] as const;

        // Collect top-level children; group by section boundary
        const nodes = (Array.from(container.childNodes) as HTMLElement[])
            .filter(n => n.nodeType !== Node.TEXT_NODE || n.textContent?.trim());
        const groups: { cls: string; label: string; nodes: HTMLElement[] }[] = [];
        let current: { cls: string; label: string; nodes: HTMLElement[] } | null = null;

        for (const node of nodes) {
            const strongText = (node.querySelector?.('strong')?.textContent ?? node.textContent ?? '').trim();
            const match = SECTIONS.find(s => s.re.test(strongText));
            if (match) {
                current = { cls: match.cls, label: match.label, nodes: [] };
                groups.push(current);
            }
            if (current) current.nodes.push(node);
            else if (!match) groups.push({ cls: '', label: '', nodes: [node] }); // unsectioned
        }

        if (groups.every(g => !g.cls)) return; // nothing to restructure

        container.replaceChildren();
        for (const group of groups) {
            if (!group.cls) {
                group.nodes.forEach(n => container.appendChild(n));
                continue;
            }

            const section = document.createElement('div');
            section.className = group.cls;

            // Inject section label (remove the <strong> header from content)
            const labelEl = document.createElement('div');
            labelEl.className = 'ds-section-label';

            // For primary path, extract probability from heading text
            if (group.cls === 'ds-primary') {
                const headingNode = group.nodes[0];
                const fullText = headingNode?.textContent ?? '';
                const probability = extractDeductionProbability(fullText);
                const timeMatch = /\(([^)]+)\)/.exec(fullText);
                labelEl.textContent = group.label;
                if (timeMatch) {
                    const timeSpan = document.createElement('span');
                    timeSpan.style.cssText = 'font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);font-weight:400;text-transform:none;letter-spacing:0';
                    timeSpan.textContent = timeMatch[1] ?? '';
                    labelEl.appendChild(timeSpan);
                }
                if (probability) {
                    const badge = document.createElement('span');
                    badge.className = 'ds-prob-badge';
                    badge.textContent = probability.label;
                    badge.title = probability.isRange ? 'Rough probability range from the source' : 'Approximate probability from the source';
                    labelEl.appendChild(badge);
                }
            } else {
                labelEl.textContent = group.label;
            }
            section.appendChild(labelEl);

            // The header paragraph's text after its <strong> heading belongs to the section body.
            const headingNode = group.nodes[0];
            const bodyNodes = group.nodes.slice(1);
            const headingStrong = headingNode?.querySelector?.('strong');
            if (headingNode && (headingStrong || bodyNodes.length === 0)) {
                const clone = headingNode.cloneNode(true) as HTMLElement;
                clone.querySelector('strong')?.remove();
                const inlineHtml = clone.innerHTML.replace(/^\s*(?:[:–—]|-(?=\s))?\s*/, '');
                if (inlineHtml.trim()) {
                    const bodyDiv = document.createElement('div');
                    bodyDiv.className = group.cls === 'ds-primary' ? 'ds-primary-body' : '';
                    setTrustedHtml(bodyDiv, trustedHtml(inlineHtml, 'legacy direct innerHTML migration'));
                    section.appendChild(bodyDiv);
                }
            }

            // For alt paths: inject probability badges into li items
            for (const n of bodyNodes) {
                if (group.cls === 'ds-alt' && n.tagName === 'UL') {
                    n.querySelectorAll('li').forEach(li => {
                        const probability = extractDeductionProbability(li.textContent ?? '', { leadingOnly: true });
                        if (probability) {
                            const badge = document.createElement('span');
                            badge.className = 'ds-alt-prob';
                            badge.textContent = probability.label;
                            badge.title = probability.isRange ? 'Rough probability range from the source' : 'Approximate probability from the source';
                            li.textContent = probability.remainder;
                            li.insertBefore(badge, li.firstChild);
                        }
                    });
                }
                section.appendChild(n);
            }

            container.appendChild(section);
        }
    }

    private async handleSubmit(e: Event) {
        e.preventDefault();
        if (this.isSubmitting) return;

        const query = this.inputEl.value.trim();
        if (!query) return;

        let geoContext = this.geoInputEl.value.trim();

        if (this.getLatestNews && !geoContext.includes('Recent News:')) {
            const newsCtx = buildNewsContext(this.getLatestNews);
            if (newsCtx) {
                geoContext = geoContext ? `${geoContext}\n\n${newsCtx}` : newsCtx;
            }
        }

        const fw = getActiveFrameworkForPanel('deduction');

        const generation = ++this.deductionGeneration;
        this.deductionAbort?.abort();
        const controller = new AbortController();
        this.deductionAbort = controller;
        this.isSubmitting = true;
        this.submitBtn.disabled = true;

        this.resultContainer.className = 'deduction-result loading';
        setTrustedHtml(
            this.resultContainer,
            trustedHtml(
                '<div class="deduction-loading-dots"><span></span><span></span><span></span></div>Analyzing…',
                'legacy direct innerHTML migration',
            ),
        );

        try {
            const resp = await getIntelligenceClient().deductSituation({
                query,
                geoContext,
                framework: fw?.systemPromptAppend ?? '',
            }, { signal: controller.signal });
            if (generation !== this.deductionGeneration || !this.element?.isConnected) return;

            this.resultContainer.className = 'deduction-result';
            if (resp.analysis) {
                const parsed = await marked.parse(resp.analysis);
                if (generation !== this.deductionGeneration || !this.element?.isConnected) return;
                // Yield so the response paint lands before the synchronous DOMPurify
                // pass (the heavy `sanitize` chunk) — breaks the post-response long
                // task instead of running parse+purify+innerHTML as one block (#4537).
                await yieldToMain();
                if (generation !== this.deductionGeneration || !this.element?.isConnected) return;
                const safe = DOMPurify.sanitize(parsed, DEDUCTION_PURIFY_CONFIG);
                setTrustedHtml(this.resultContainer, trustedHtml(safe, 'legacy direct innerHTML migration'));
                this.reformatResult(this.resultContainer);
            } else {
                this.resultContainer.textContent = resp.provider === 'error'
                    ? 'AI analysis temporarily unavailable. Please try again in a moment.'
                    : 'No analysis available for this query.';
            }
        } catch (err) {
            if (generation !== this.deductionGeneration || !this.element?.isConnected) return;
            console.error('[DeductionPanel] Error:', err);
            this.resultContainer.className = 'deduction-result error';
            this.resultContainer.textContent = 'An error occurred while analyzing the situation.';
        } finally {
            if (this.deductionAbort === controller) this.deductionAbort = null;
            if (generation === this.deductionGeneration) {
                this.isSubmitting = false;
                if (this.element?.isConnected) {
                    setTimeout(() => { this.submitBtn.disabled = false; }, COOLDOWN_MS);
                }
            }
        }
    }
}
