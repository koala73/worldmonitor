/**
 * Raw i18n-key DOM healer.
 *
 * Why this exists: the entry chunk ships only the eager `en.shell.json` subset
 * (see `services/i18n.ts`). The full English dictionary loads fire-and-forget
 * after first paint, so any string rendered from a key that is NOT in the shell
 * briefly shows its raw key (e.g. `components.liveNews.readyStatus`) until the
 * full bundle lands. Once it does, `services/i18n.ts` dispatches
 * `I18N_RESOURCES_LOADED_EVENT` and the App walks the container through
 * `replaceRawI18nKeyPlaceholders` to swap those placeholders for real text.
 *
 * Scope and limits (deliberate):
 *  - Runs when the full bundle arrives. Nodes drawn AFTER the event resolve
 *    correctly on their own, because by then `t()` returns real strings.
 *  - Scoped at each call site: the App heals its container, and an overlay
 *    that can open during startup (Settings, via a deep link or the checkout
 *    return) heals itself.
 *  - Heals a key anywhere in a text node / attribute, so a label beside an icon
 *    or another label is repaired. Only a catalogue key is replaced: prose,
 *    addresses and unknown dotted words do not resolve, and stay as they are.
 *  - A label that takes values carries an invisible mark naming them (see
 *    `pending-translation.ts`). A value can itself be an unloaded label.
 *  - It cannot reach text stored in data and drawn again later, such as an
 *    alert title. Ship those keys in the shell.
 */
import { PENDING_MARK_SOURCE, pendingTranslationValues, releasePendingTranslations } from '@/utils/pending-translation';

export type I18nTranslator = (key: string, options?: Record<string, unknown>) => string;

const RAW_I18N_KEY_RE = new RegExp(`([a-z][A-Za-z0-9]*(?:\\.[A-Za-z0-9_-]+)+)(${PENDING_MARK_SOURCE})?`, 'g');
// A key glued to one of these is part of a longer token, such as a URL or an address.
const TOKEN_CHAR_RE = /[A-Za-z0-9_.@/-]/;
const TRANSLATABLE_ATTRIBUTES = ['aria-label', 'title', 'placeholder'] as const;
const TEXT_NODE_TYPE = 3;
// Longer than Panel's 150 ms content debounce.
const QUEUED_WRITES_MS = 500;

function healText(text: string, translate: I18nTranslator): string {
  return text.replace(RAW_I18N_KEY_RE, (match: string, key: string, mark: string | undefined, offset: number) => {
    if (offset > 0 && TOKEN_CHAR_RE.test(text.charAt(offset - 1))) return match;
    // The key pattern already takes every other token character that follows; a marked key is always a label.
    if (!mark && /[@/]/.test(text.charAt(offset + match.length))) return match;
    const translated = translate(key, mark ? pendingTranslationValues(mark) : undefined);
    // Heal the result too: a value can itself be an unloaded label.
    return translated === key ? match : healText(translated, translate);
  });
}

export function replaceRawI18nKeyPlaceholders(root: ParentNode, translate: I18nTranslator): void {
  const textNodes: Text[] = [];

  const collectTextNodes = (node: Node): void => {
    if (node.nodeType === TEXT_NODE_TYPE) {
      textNodes.push(node as Text);
      return;
    }

    for (const child of Array.from(node.childNodes)) {
      collectTextNodes(child);
    }
  };

  collectTextNodes(root);

  for (const node of textNodes) {
    const value = node.nodeValue ?? '';
    const next = healText(value, translate);
    if (next !== value) node.nodeValue = next;
  }

  for (const el of Array.from(root.querySelectorAll<HTMLElement>('[aria-label], [title], [placeholder]'))) {
    for (const attr of TRANSLATABLE_ATTRIBUTES) {
      const value = el.getAttribute(attr);
      if (!value) continue;

      const next = healText(value, translate);
      if (next !== value) el.setAttribute(attr, next);
    }
  }
}

/**
 * Heal now, and once more after the panel writes that were already queued with
 * raw keys have landed. Nothing needs the stored values after that.
 */
export function healRawI18nKeysAfterLoad(root: ParentNode, translate: I18nTranslator): void {
  replaceRawI18nKeyPlaceholders(root, translate);
  setTimeout(() => {
    replaceRawI18nKeyPlaceholders(root, translate);
    releasePendingTranslations();
  }, QUEUED_WRITES_MS);
}
