import type { NewsServiceHandler } from '../../../../src/generated/server/worldmonitor/news/v1/service_server';

import { summarizeArticle } from './summarize-article';
import { getSummarizeArticleCache } from './get-summarize-article-cache';
import { listFeedDigest } from './list-feed-digest';
import { listCountryHeadlines } from './list-country-headlines';
import { listMediaPerspective } from './list-media-perspective';
import { listNewsPool } from './list-news-pool';
import { listSourceItems } from './list-source-items';
import { listLabelChanges } from './list-label-changes';
import { listErrorReports, reviewErrorReport, submitErrorReport } from './error-reports';
import { searchFactChecks } from './search-fact-checks';
import { searchClaimHeadlines } from './search-claim-headlines';
import { verifyClaimPhysical } from './verify-claim-physical';
import { searchHeadlineArchive, searchHeadlines } from './search-headlines';
import { listSentAlerts } from './list-sent-alerts';

export const newsHandler: NewsServiceHandler = {
  summarizeArticle,
  getSummarizeArticleCache,
  listFeedDigest,
  listCountryHeadlines,
  listMediaPerspective,
  listNewsPool,
  listSourceItems,
  listLabelChanges,
  submitErrorReport,
  listErrorReports,
  reviewErrorReport,
  searchFactChecks,
  searchClaimHeadlines,
  verifyClaimPhysical,
  searchHeadlines,
  searchHeadlineArchive,
  listSentAlerts,
};
