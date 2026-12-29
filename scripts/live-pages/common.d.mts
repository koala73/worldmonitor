import type { LiveTopicPage } from './index.d.mts';

export function liveHeaderSlug(slug: string): string;
export function renderLiveTopicHeader(page: LiveTopicPage, record: object | null, options: { live: boolean }): string;
export function replaceLiveSection(html: string, slug: string, section: string): string | null;
export function replaceLiveTopicHead(html: string, meta: { title: string; description: string } | null): string;
