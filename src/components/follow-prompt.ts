/**
 * Shared body of the follow/trial soft-wall prompts: a title naming what is
 * followed, a short tag (FREE or the Pro trial), a meta line with the benefit,
 * and a real button. The tag is visual; the button's accessible name carries
 * the full offer so screen readers still hear the price terms.
 */
export interface FollowPromptParts {
  /** The beat or country being followed. */
  name: string;
  tag: { label: string; tone: 'free' | 'pro' };
  /** The benefit, e.g. "Daily brief & alerts". */
  meta: string;
  actionLabel: string;
  /** Full spoken offer, e.g. "Follow Energy: daily brief & alerts, free". */
  actionAriaLabel: string;
  /** Solid for trial-conversion prompts, outlined for free follows. */
  actionStyle: 'line' | 'solid';
}

export interface FollowPromptElements {
  copy: HTMLElement;
  action: HTMLButtonElement;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function buildFollowPrompt(parts: FollowPromptParts): FollowPromptElements {
  const copy = el('div', 'wm-follow-prompt-copy');
  const title = el('div', 'wm-follow-prompt-title');
  const name = el('span', 'wm-follow-prompt-name', parts.name);
  const tagTone = parts.tag.tone === 'free' ? 'wm-badge--positive' : 'wm-badge--caution';
  const tag = el('span', `wm-badge ${tagTone} wm-follow-prompt-tag`, parts.tag.label);
  tag.setAttribute('aria-hidden', 'true');
  title.append(name, tag);
  const meta = el('div', 'wm-follow-prompt-meta', parts.meta);
  meta.setAttribute('aria-hidden', 'true');
  copy.append(title, meta);

  const action = el(
    'button',
    `wm-follow-prompt-action wm-follow-prompt-action--${parts.actionStyle}`,
    parts.actionLabel,
  );
  action.type = 'button';
  action.setAttribute('aria-label', parts.actionAriaLabel);
  return { copy, action };
}
