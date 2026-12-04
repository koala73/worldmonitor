import { Panel } from './Panel';
import { t } from '@/services/i18n';
import { escapeHtml, sanitizeUrl, unsafeRawHtml } from '@/utils/sanitize';
import { fetchSocialVelocity, type SocialVelocityPost } from '@/services/social-velocity';
import { semanticText } from '@/utils/theme-colors';

function relativeTime(ms: number): string {
  if (!ms) return '';
  const diff = Date.now() - ms;
  const h = Math.floor(diff / 3600000);
  if (h < 1) return 'just now';
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}

function velocityColor(score: number): string {
  if (score >= 80) return 'var(--semantic-critical)';
  if (score >= 50) return 'var(--semantic-high)';
  if (score >= 25) return 'var(--semantic-elevated)';
  return 'var(--semantic-normal)';
}

function formatScore(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export class SocialVelocityPanel extends Panel {
  private _posts: SocialVelocityPost[] = [];
  private _hasData = false;

  constructor() {
    super({ id: 'social-velocity', title: 'Social Velocity', showCount: false, infoTooltip: t('components.socialVelocity.infoTooltip') });
  }

  public async fetchData(): Promise<boolean> {
    this.showLoading();
    try {
      const data = await fetchSocialVelocity();
      if (!data.posts?.length) {
        if (!this._hasData) this.showError('No signal data available', () => void this.fetchData());
        return false;
      }
      this._posts = [...data.posts].sort((a, b) => b.velocityScore - a.velocityScore);
      this._hasData = true;
      this._render();
      return true;
    } catch (e) {
      if (!this._hasData) this.showError(e instanceof Error ? e.message : 'Failed to load', () => void this.fetchData());
      return false;
    }
  }

  public updateData(posts: SocialVelocityPost[]): void {
    this._posts = [...posts].sort((a, b) => b.velocityScore - a.velocityScore);
    this._hasData = this._posts.length > 0;
    if (this._hasData) this._render();
  }

  private _render(): void {
    const rows = this._posts.slice(0, 20).map((p, i) => {
      const age = relativeTime(p.createdAt);
      const vColor = velocityColor(p.velocityScore);
      const ratio = Math.round(p.upvoteRatio * 100);
      const barWidth = Math.max(4, Math.round(p.velocityScore));

      return `<div style="border-bottom:1px solid var(--border);padding:8px 0">
        <div style="display:flex;gap:8px;align-items:flex-start">
          <span style="flex-shrink:0;font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-numeral);color:var(--text-dim);min-width:18px;text-align:right;margin-top:2px">${i + 1}</span>
          <div style="flex:1;min-width:0">
            <a href="${escapeHtml(sanitizeUrl(p.url))}" target="_blank" rel="noopener noreferrer" style="font-size:calc(var(--fs-body) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-strong);color:var(--text);text-decoration:none;line-height:1.35;display:block">${escapeHtml(p.title)}</a>
            <div style="display:flex;gap:8px;margin-top:4px;align-items:center;flex-wrap:wrap">
              <span style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));padding:1px 6px;border-radius:var(--radius-sm);background:var(--overlay-light);color:var(--text-dim)">r/${escapeHtml(p.subreddit)}</span>
              <span style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">&#9650; ${escapeHtml(formatScore(p.score))}</span>
              <span style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">&#128172; ${escapeHtml(formatScore(p.numComments))}</span>
              <span style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">${ratio}% up</span>
              ${age ? `<span style="font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">${escapeHtml(age)}</span>` : ''}
            </div>
          </div>
          <div style="flex-shrink:0;display:flex;flex-direction:column;align-items:center;gap:2px">
            <span style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-numeral);color:${semanticText(vColor)}">${Math.round(p.velocityScore)}</span>
            <div style="width:32px;height:3px;border-radius:0;background:var(--overlay-medium)">
              <div style="height:100%;width:${barWidth}%;max-width:100%;border-radius:0;background:${vColor}"></div>
            </div>
          </div>
        </div>
      </div>`;
    }).join('');

    this.setSafeContent(unsafeRawHtml(`
      <div>
        ${rows || '<div style="padding:16px;text-align:center;color:var(--text-dim);font-size:calc(var(--fs-body) * var(--wm-panel-effective-scale, 1))">No signals</div>'}
      </div>
      <div style="margin-top:6px;font-size:calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">Reddit · velocity = net votes (log scale) × % upvoted × recency</div>
    `, 'legacy Panel.setContent() migration'));
  }
}
