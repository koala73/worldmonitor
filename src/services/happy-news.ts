import type { NewsItem } from '@/types';
import { selectCuratedHappyItems } from './happy-selection';
import { classifyNewsItem } from './positive-classifier';
import { filterBySentiment } from './sentiment-gate';

export { dedupeHappyItems, isBreakthroughStory, isHeroStory } from './happy-selection';

export function curateHappyNews(items: NewsItem[]): Promise<NewsItem[]> {
  for (const item of items) {
    item.happyCategory = classifyNewsItem(item.source, item.title);
  }
  return selectCuratedHappyItems(items, filterBySentiment);
}

export async function fetchSupplementaryHappyNews(): Promise<NewsItem[]> {
  const { fetchAllPositiveTopicIntelligence } = await import('./gdelt-intel');
  const topics = await fetchAllPositiveTopicIntelligence();
  return curateHappyNews(topics.flatMap(topic => topic.articles.map(article => ({
    source: 'GDELT',
    title: article.title,
    link: article.url,
    pubDate: article.date ? new Date(article.date) : new Date(),
    isAlert: false,
    imageUrl: article.image || undefined,
  }))));
}
