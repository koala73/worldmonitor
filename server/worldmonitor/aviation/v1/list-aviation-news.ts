import { XMLParser, XMLValidator } from 'fast-xml-parser';
import type {
    ServerContext,
    ListAviationNewsRequest,
    ListAviationNewsResponse,
    AviationNewsItem,
} from '../../../../src/generated/server/worldmonitor/aviation/v1/service_server';
import { ValidationError } from '../../../../src/generated/server/worldmonitor/aviation/v1/service_server';
// @ts-expect-error The shared JavaScript Sentry helper has no declaration file.
import { captureSilentError } from '../../../../api/_sentry-edge.js';
import { cachedFetchJson } from '../../../_shared/redis';
import { CHROME_UA } from '../../../_shared/constants';
import { markNoStoreFallbackResponse } from '../../../_shared/response-headers';
import { parseStringArray } from './_shared';
import { incrementProviderCounter } from './_counters';

const newsXmlParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });

function xmlText(value: unknown): string {
    if (typeof value === 'string') return value;
    if (typeof value === 'number') return String(value);
    if (value && typeof value === 'object') {
        const text = (value as Record<string, unknown>)['#text'];
        if (typeof text === 'string') return text;
        if (typeof text === 'number') return String(text);
    }
    return '';
}

function extractFeedLink(linkNode: unknown, guidNode: unknown): string {
    if (typeof linkNode === 'string') {
        const trimmed = linkNode.trim();
        if (trimmed) return trimmed;
    }
    const candidates = Array.isArray(linkNode) ? linkNode : (linkNode && typeof linkNode === 'object' ? [linkNode] : []);
    let fallback = '';
    for (const node of candidates) {
        if (typeof node === 'string') {
            const trimmed = node.trim();
            if (trimmed) return trimmed;
            continue;
        }
        if (!node || typeof node !== 'object') continue;
        const rec = node as Record<string, unknown>;
        const href = typeof rec['@_href'] === 'string' ? rec['@_href'].trim() : '';
        const candidate = href || xmlText(rec).trim();
        if (!candidate) continue;
        if (!fallback) fallback = candidate;
        const rel = typeof rec['@_rel'] === 'string' ? rec['@_rel'].toLowerCase() : '';
        if (!rel || rel === 'alternate') return candidate;
    }
    if (fallback) return fallback;
    return xmlText(guidNode).trim();
}

const CACHE_TTL = 900; // 15 minutes

const AVIATION_RSS_FEEDS = [
    { url: 'https://www.flightglobal.com/rss', name: 'FlightGlobal' },
    { url: 'https://simpleflying.com/feed/', name: 'Simple Flying' },
    { url: 'https://aerotime.aero/feed', name: 'AeroTime' },
    { url: 'https://thepointsguy.com/feed/', name: 'The Points Guy' },
    { url: 'https://airlinegeeks.com/feed/', name: 'Airline Geeks' },
    { url: 'https://onemileatatime.com/feed/', name: 'One Mile at a Time' },
    { url: 'https://viewfromthewing.com/feed/', name: 'View from the Wing' },
    { url: 'https://www.aviationpros.com/rss', name: 'Aviation Pros' },
    { url: 'https://www.aviationweek.com/rss', name: 'Aviation Week' },
];

interface RssItem {
    title?: string;
    link?: string;
    pubDate?: string;
    description?: string;
    _source: string;
}

function parseRssItems(xml: string, sourceName: string): RssItem[] | null {
    try {
        if (XMLValidator.validate(xml) !== true) return null;
        const parsed = newsXmlParser.parse(xml);
        const channel = parsed?.rss?.channel ?? parsed?.feed;
        if (channel == null) return null;
        const rawItems: unknown[] = Array.isArray(channel.item) ? channel.item
            : channel.item ? [channel.item]
                : Array.isArray(channel.entry) ? channel.entry
                    : channel.entry ? [channel.entry] : [];

        // Bound matching text and serialized records: 270 x 3KiB stays below the local cache limit.
        return rawItems.slice(0, 30).map((item: any) => ({
            title: xmlText(item?.title).trim().slice(0, 512),
            link: extractFeedLink(item?.link, item?.guid),
            pubDate: (xmlText(item?.pubDate).trim() || xmlText(item?.published).trim() || xmlText(item?.updated).trim()).slice(0, 128),
            description: (xmlText(item?.description).trim() || xmlText(item?.summary).trim() || xmlText(item?.content).trim()).slice(0, 2048),
            _source: sourceName,
        })).filter(item => item.link.length > 0 && item.link.length <= 2048 && TEXT_ENCODER.encode(JSON.stringify(item)).byteLength <= 3072);
    } catch {
        return null;
    }
}

const TEXT_ENCODER = new TextEncoder();

function matchesEntities(text: string, entities: string[]): string[] {
    if (!entities.length) return [];
    const lower = text.toLowerCase();
    return entities.filter(e => lower.includes(e.toLowerCase()));
}

/**
 * One feed's items, or null when the feed could not be read at all.
 *
 * The caller distinguishes the two: nine feeds that all answered with no
 * matching items is a real empty snapshot worth caching, while nine feeds that
 * all failed is not, and must not be stored as one.
 */
async function fetchFeed(feedUrl: string, sourceName: string): Promise<RssItem[] | null> {
    try {
        const resp = await fetch(feedUrl, {
            headers: {
                'User-Agent': CHROME_UA,
                'Accept': 'application/rss+xml, application/xml, text/xml, */*',
            },
            signal: AbortSignal.timeout(8_000),
        });
        if (resp.status === 401 || resp.status === 403) {
            incrementProviderCounter('aviationNewsAuthRejection');
            return null;
        }
        if (!resp.ok) {
            incrementProviderCounter('aviationNewsTerminalFailure');
            return null;
        }
        const items = parseRssItems(await resp.text(), sourceName);
        incrementProviderCounter(items === null ? 'aviationNewsTerminalFailure' : 'aviationNewsSuccess');
        return items;
    } catch (err) {
        const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.message.includes('timed out'));
        if (isTimeout) incrementProviderCounter('aviationNewsTimeout');
        else incrementProviderCounter('aviationNewsTerminalFailure');
        return null;
    }
}

export async function listAviationNews(
    ctx: ServerContext,
    req: ListAviationNewsRequest,
): Promise<ListAviationNewsResponse> {
    const inputEntities = parseStringArray(req.entities);
    // Ten matches the RPC array contract; 128 leaves room for free-form airline
    // names and routes without admitting unbounded matching work.
    if (inputEntities.length > 10 || inputEntities.some(entity => entity.length > 128)) {
        throw new ValidationError([{ field: 'entities', description: 'Expected at most 10 entities of at most 128 characters each' }]);
    }
    const entities = inputEntities.map(entity => entity.toUpperCase());
    const windowHours = req.windowHours ?? 24;
    const windowMs = windowHours * 60 * 60 * 1000;
    const maxItems = Math.min(req.maxItems ?? 20, 50);
    const now = Date.now();

    try {
        // All requests fetch the same nine feeds. Cache their bounded snapshot,
        // then apply request-specific filters without creating more Redis keys.
        const snapshot = await cachedFetchJson<{ items: RssItem[] }>(
            'aviation:news:feeds:v2', CACHE_TTL, async () => {
                const allItems: RssItem[] = [];
                let feedsRead = 0;
                await Promise.allSettled(
                    AVIATION_RSS_FEEDS.map(feed => fetchFeed(feed.url, feed.name).then(items => {
                        if (items === null) return;
                        feedsRead += 1;
                        allItems.push(...items);
                    }))
                );
                // Null, not `{items: []}`: a non-null payload is cached as a
                // success, so a total RSS outage would otherwise be stored over
                // the prewarmed snapshot for CACHE_TTL and served as `source:
                // 'rss'` — an assertion that the feeds were read.
                return feedsRead > 0 ? { items: allItems } : null;
            }
        );
        if (!snapshot) {
            return markNoStoreFallbackResponse(ctx.request, { items: [], source: 'error', updatedAt: now });
        }
        const allItems = snapshot.items;

        const cutoff = now - windowMs;
        const filtered: AviationNewsItem[] = [];

        for (const item of allItems) {
            const title = item.title ?? '';
            const link = item.link ?? '';
            if (!title || typeof link !== 'string' || !link) continue;

            let publishedAt = 0;
            if (item.pubDate) {
                const parsed = Date.parse(item.pubDate as string);
                if (Number.isFinite(parsed)) publishedAt = parsed;
            }
            if (publishedAt && publishedAt < cutoff) continue;

            const textToSearch = `${title} ${item.description ?? ''}`;
            const matched = matchesEntities(textToSearch, entities);
            if (entities.length > 0 && matched.length === 0) continue;

            let snippet = '';
            let insideTag = false;
            const description = item.description ?? '';
            for (let i = 0; i < description.length && snippet.length < 200; i++) {
                const character = description[i]!;
                if (character === '<') insideTag = true;
                else if (insideTag) {
                    if (character === '>') insideTag = false;
                } else snippet += character;
            }

            filtered.push({
                id: btoa(String.fromCharCode(...TEXT_ENCODER.encode(link))).slice(0, 32),
                title,
                url: link,
                sourceName: (item._source as string) ?? 'Aviation News',
                publishedAt: publishedAt || now,
                snippet,
                matchedEntities: matched,
                imageUrl: '',
            });
        }

        // Sort by newest first
        filtered.sort((a, b) => b.publishedAt - a.publishedAt);

        return {
            items: filtered.slice(0, maxItems),
            source: 'rss',
            updatedAt: now,
        };
    } catch (err) {
        console.warn(`[Aviation] ListAviationNews failed: ${err instanceof Error ? err.message : err}`);
        void captureSilentError(err, { tags: { route: 'aviation/list-aviation-news' } });
        return markNoStoreFallbackResponse(ctx.request, { items: [], source: 'error', updatedAt: now });
    }
}
