/**
 * A NewsPanel that mounted from the primed first headlines, before the news
 * load delivered its category, still follows a time-range change.
 */
import { describe, expect, it, vi } from 'vitest';

import { PanelLayoutManager } from '@/app/panel-layout';

type Item = { title: string };
type FakePanel = { renderNews: ReturnType<typeof vi.fn>; renderFilteredEmpty: ReturnType<typeof vi.fn> };
interface Fake {
  ctx: { newsByCategory: Record<string, Item[]>; newsPanels: { politics: FakePanel; tech: FakePanel } };
  filterItemsByTimeRange(items: Item[]): Item[];
  getTimeRangeLabel(): string;
  firstHeadlinesPreviewItems(key: string): Item[] | undefined;
}

const apply = Reflect.get(PanelLayoutManager.prototype, 'applyTimeRangeFilterToNewsPanels') as (this: Fake) => void;
const panel = (): FakePanel => ({ renderNews: vi.fn(), renderFilteredEmpty: vi.fn() });

function fake(newsByCategory: Record<string, Item[]>, preview: Item[] | undefined): Fake {
  return {
    ctx: { newsByCategory, newsPanels: { politics: panel(), tech: panel() } },
    filterItemsByTimeRange: (items) => items.filter((item) => item.title !== 'old'),
    getTimeRangeLabel: () => 'the last hour',
    firstHeadlinesPreviewItems: (key) => (key === 'politics' ? preview : undefined),
  };
}

describe('time range change over preview-backed headlines', () => {
  it('re-filters the preview rows when the category has not loaded yet', () => {
    const self = fake({ tech: [{ title: 'tech' }] }, [{ title: 'old' }, { title: 'fresh' }]);
    apply.call(self);
    expect(self.ctx.newsPanels.politics.renderNews).toHaveBeenCalledWith([{ title: 'fresh' }]);
    expect(self.ctx.newsPanels.tech.renderNews).toHaveBeenCalledWith([{ title: 'tech' }]);
    expect(self.ctx.newsByCategory.politics, 'the preview never counts as loaded news').toBeUndefined();
  });

  it('shows the filtered-empty state when the range removes every preview row', () => {
    const self = fake({}, [{ title: 'old' }]);
    apply.call(self);
    expect(self.ctx.newsPanels.politics.renderFilteredEmpty).toHaveBeenCalledWith('No items in the last hour');
  });

  it('uses the loaded category once it exists, and does nothing without a preview', () => {
    const loaded = fake({ politics: [{ title: 'loaded' }] }, [{ title: 'fresh' }]);
    apply.call(loaded);
    expect(loaded.ctx.newsPanels.politics.renderNews.mock.calls).toEqual([[[{ title: 'loaded' }]]]);
    const none = fake({}, undefined);
    apply.call(none);
    expect(none.ctx.newsPanels.politics.renderNews).not.toHaveBeenCalled();
  });
});
