import { Panel } from './Panel';
import { t } from '@/services/i18n';
import type { Monitor, NewsItem } from '@/types';
import { MONITOR_COLORS } from '@/config';
import { generateId, formatTime, getCSSColor } from '@/utils';
import { validateUrl } from '@/utils/sanitize';
import { h, replaceChildren } from '@/utils/dom-utils';

// These scripts do not separate words with spaces (Korean attaches particles
// to nouns), so keyword endpoints in them do not require word boundaries.
// Their characters never block a match ("G7" in "G7サミット").
const UNSPACED_SCRIPTS = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}';
const UNSPACED_SCRIPT = new RegExp(`[${UNSPACED_SCRIPTS}]`, 'u');
// `\b` only knows ASCII word characters, so the boundary is spelled out to
// cover letters and digits of every other script.
const WORD_CHAR = `(?![${UNSPACED_SCRIPTS}])[\\p{L}\\p{M}\\p{N}_]`;
// The start boundary consumes the character before the keyword instead of
// looking behind at it: Safari before 16.4 has no lookbehind and throws when
// the pattern is built. The pattern is only ever tested, never used for indexes.
const NON_WORD_CHAR = `(?:[${UNSPACED_SCRIPTS}]|[^\\p{L}\\p{M}\\p{N}_])`;
const REGEX_SPECIAL_CHARS = /[.*+?^${}()|[\]\\]/g;

function keywordPattern(keyword: string): RegExp {
  const escaped = keyword.replace(REGEX_SPECIAL_CHARS, '\\$&');
  const characters = Array.from(keyword);
  const start = UNSPACED_SCRIPT.test(characters[0] ?? '') ? '' : `(?:^|${NON_WORD_CHAR})`;
  const end = UNSPACED_SCRIPT.test(characters[characters.length - 1] ?? '') ? '' : `(?!${WORD_CHAR})`;
  return new RegExp(`${start}${escaped}${end}`, 'iu');
}

const ENDS_AT_BOUNDARY = new RegExp(`(?:^|${NON_WORD_CHAR})$`, 'iu');
const STARTS_WITH_WORD_CHAR = new RegExp(`^${WORD_CHAR}`, 'iu');
// A case-insensitive pattern treats some pairs of lowercase characters as equal
// ("ſ" and "s", "ς" and "σ"). These are the rarer member of each pair; the
// uppercase form leads to the common one. The tests check both lists against
// the engine.
const CASE_VARIANTS = /[\u0345\u00b5\u017f\u03c2\u03d0\u03d1\u03d5\u03d6\u03f0\u03f1\u03f5\u1c80-\u1c88\u1e9b\u1fbe]/g;
// Pairs that only newer engines treat as equal, so the pattern has to decide.
const ENGINE_DEPENDENT = /[\u1fd3\u1fe3\ufb05]/;
const UNPAIRED_SURROGATE = /[\ud800-\udfff]/u;

function foldCaseVariants(lowercase: string): string {
  return lowercase.replace(CASE_VARIANTS, (character) => character.toUpperCase().toLowerCase());
}

// Gives the same answer as keywordPattern(keyword).test(lowercaseText).
// Browsers compile each distinct pattern on its first run, which costs
// milliseconds per keyword, so almost all keywords use a text search instead.
export function keywordMatcher(lowercaseText: string): (keyword: string) => boolean {
  const text = foldCaseVariants(lowercaseText);
  const textNeedsPattern = ENGINE_DEPENDENT.test(text);
  return (rawKeyword) => {
    if (textNeedsPattern || !rawKeyword || rawKeyword !== rawKeyword.toLowerCase()
      || ENGINE_DEPENDENT.test(rawKeyword) || UNPAIRED_SURROGATE.test(rawKeyword)) {
      return keywordPattern(rawKeyword).test(lowercaseText);
    }
    const keyword = foldCaseVariants(rawKeyword);
    let index = text.indexOf(keyword);
    if (index === -1) return false;
    const characters = Array.from(keyword);
    const anyStart = UNSPACED_SCRIPT.test(characters[0] ?? '');
    const anyEnd = UNSPACED_SCRIPT.test(characters[characters.length - 1] ?? '');
    for (; index !== -1; index = text.indexOf(keyword, index + 1)) {
      const end = index + keyword.length;
      // Two code units hold any one neighbouring character.
      if ((anyStart || ENDS_AT_BOUNDARY.test(text.slice(Math.max(0, index - 2), index)))
        && (anyEnd || !STARTS_WITH_WORD_CHAR.test(text.slice(end, end + 2)))) return true;
    }
    return false;
  };
}

/** One monitor holds a few keywords; a pasted article would match everything and bury the list. */
const MONITOR_INPUT_MAX_LENGTH = 300;

/** Older saves can hold repeated and blank keywords. */
const sameKeywords = (saved: readonly string[], entered: readonly string[]): boolean => {
  const unique = new Set(saved.filter(Boolean));
  return unique.size === entered.length && entered.every((keyword) => unique.has(keyword));
};

export class MonitorPanel extends Panel {
  private monitors: Monitor[] = [];
  private unsaved = false;
  private onMonitorsChange?: (monitors: Monitor[]) => boolean | void;
  private readonly input = h('input', {
    type: 'text',
    className: 'monitor-input panel-input',
    id: 'monitorKeywords',
    placeholder: t('components.monitor.placeholder'),
    maxLength: MONITOR_INPUT_MAX_LENGTH,
    onKeypress: (e: Event) => { if ((e as KeyboardEvent).key === 'Enter') this.addMonitor(); },
  }) as HTMLInputElement;
  private readonly saveError = h('div', { className: 'monitor-save-error', role: 'alert' });
  private readonly monitorsList = h('div', { id: 'monitorsList' });
  private readonly monitorsResults = h('div', { id: 'monitorsResults' });

  constructor(initialMonitors: Monitor[] = []) {
    super({ id: 'monitors', title: t('panels.monitors'), infoTooltip: t('components.monitors.infoTooltip') });
    this.monitors = initialMonitors;
    this.renderInput();
  }

  private renderInput(): void {
    const inputContainer = h('div', { className: 'monitor-input-container' },
      this.input,
      h('button', { className: 'monitor-add-btn', id: 'addMonitorBtn', onClick: () => this.addMonitor() },
        t('components.monitor.add'),
      ),
    );

    // Route through the sanctioned helper (#6557): the monitor UI is the
    // panel's authoritative content — atomic replace with error-state clear.
    this.setContentNodes(inputContainer, this.saveError, this.monitorsList, this.monitorsResults);

    this.renderMonitorsList();
  }

  private addMonitor(): void {
    const input = this.input;
    const keywords = [...new Set(input.value.split(',').map((k) => k.trim().toLowerCase()).filter(Boolean))];

    if (keywords.length === 0) return;
    input.value = '';
    if (this.monitors.some((monitor) => sameKeywords(monitor.keywords, keywords))) {
      // Entered again after "try again".
      if (this.saveError.textContent) this.saveMonitors();
      return;
    }

    const monitor: Monitor = {
      id: generateId(),
      keywords,
      color: MONITOR_COLORS[this.monitors.length % MONITOR_COLORS.length] ?? getCSSColor('--status-live'),
    };

    this.monitors.push(monitor);
    this.renderMonitorsList();
    this.saveMonitors();
  }

  public removeMonitor(id: string): void {
    this.monitors = this.monitors.filter((m) => m.id !== id);
    this.renderMonitorsList();
    this.saveMonitors();
  }

  private saveMonitors(): void {
    const saved = this.onMonitorsChange?.(this.monitors) !== false;
    this.unsaved = !saved;
    this.saveError.textContent = saved ? '' : t('dashboardTabs.newTabPanelsNotSaved');
  }

  private renderMonitorsList(): void {
    replaceChildren(this.monitorsList,
      ...this.monitors.map((m) =>
        h('span', { className: 'monitor-tag' },
          h('span', { className: 'monitor-tag-color', style: { background: m.color } }),
          m.keywords.filter(Boolean).join(', '),
          h('span', {
            className: 'monitor-tag-remove',
            onClick: () => this.removeMonitor(m.id),
          }, '×'),
        ),
      ),
    );
  }

  public renderResults(news: NewsItem[]): void {
    const results = this.monitorsResults;

    if (this.monitors.length === 0) {
      replaceChildren(results,
        h('div', { style: 'color: var(--text-dim); font-size: calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1)); margin-top: 12px;' },
          t('components.monitor.addKeywords'),
        ),
      );
      return;
    }

    const matchedItems: NewsItem[] = [];

    news.forEach((item) => {
      // The feed's description is stored in snippet.
      const searchText = `${item.title} ${item.snippet || ''}`.toLowerCase();
      // Use word boundary matching to avoid false positives like "ai" in "train"
      const matchesKeyword = keywordMatcher(searchText);
      this.monitors.forEach((monitor) => {
        const matched = monitor.keywords.some((kw) => kw !== '' && matchesKeyword(kw));
        if (matched) {
          matchedItems.push({ ...item, monitorColor: monitor.color });
        }
      });
    });

    // Dedupe by link
    const seen = new Set<string>();
    const unique = matchedItems.filter(item => {
      if (seen.has(item.link)) return false;
      seen.add(item.link);
      return true;
    });

    if (unique.length === 0) {
      replaceChildren(results,
        h('div', { style: 'color: var(--text-dim); font-size: calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1)); margin-top: 12px;' },
          t('components.monitor.noMatches', { count: String(news.length) }),
        ),
      );
      return;
    }

    const countText = unique.length > 10
      ? t('components.monitor.showingMatches', { count: '10', total: String(unique.length) })
      : `${unique.length} ${unique.length === 1 ? t('components.monitor.match') : t('components.monitor.matches')}`;

    replaceChildren(results,
      h('div', { style: 'color: var(--text-dim); font-size: calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1)); margin: 12px 0 8px;' }, countText),
      ...unique.slice(0, 10).map((item) =>
        h('div', {
          className: 'item',
          style: `border-left: 2px solid ${item.monitorColor || ''}; padding-left: 8px; margin-left: -8px;`,
        },
          h('div', { className: 'item-source' }, item.source),
          h('a', {
            className: 'item-title',
            href: validateUrl(item.link),
            target: '_blank',
            rel: 'noopener',
          }, item.title),
          h('div', { className: 'item-time' }, formatTime(item.pubDate)),
        ),
      ),
    );
  }

  /** The callback returns false when the monitors could not be saved. */
  public onChanged(callback: (monitors: Monitor[]) => boolean | void): void {
    this.onMonitorsChange = callback;
  }

  public getMonitors(): Monitor[] {
    return [...this.monitors];
  }

  public hasUnsavedChanges(): boolean {
    return this.unsaved;
  }

  public setMonitors(monitors: Monitor[]): void {
    this.monitors = monitors;
    this.unsaved = false;
    this.saveError.textContent = '';
    this.renderMonitorsList();
  }
}
