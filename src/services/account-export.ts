/**
 * Client wrapper for the self-serve account data download (GDPR Article
 * 15/20). The Convex action authenticates from the current Clerk subject and
 * returns the account's stored rows; this helper saves them as a JSON file.
 */

import {
  getConvexApi,
  getConvexClient,
  waitForConvexAuthForUser,
} from './convex-client';
import { getCurrentClerkUser } from './clerk';
import { settleAccountOperation } from './account-operation';

export type AccountExport = {
  exportedAt: string;
  userId: string;
  verifiedEmail: string | null;
  tables: Record<string, unknown[]>;
  truncatedTables: string[];
  notes: string[];
};

function accountExportFilename(exportedAt: string): string {
  return `worldmonitor-account-data-${exportedAt.slice(0, 10)}.json`;
}

export async function fetchOwnAccountExport(): Promise<AccountExport> {
  const userId = getCurrentClerkUser()?.id ?? null;
  if (!userId) throw new Error('Sign in to download your data.');

  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) throw new Error('Convex unavailable');
  if (!await waitForConvexAuthForUser(userId)) {
    throw new Error('Account changed while preparing the download. Try again.');
  }

  return settleAccountOperation(
    userId,
    'preparing the download',
    () => client.action(
      (api as any).accountDeletion.erase.exportOwnAccountData,
      {},
    ) as Promise<AccountExport>,
  );
}

/** Fetch the export and hand it to the browser as a file download. */
export async function downloadOwnAccountExport(): Promise<void> {
  const data = await fetchOwnAccountExport();
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = accountExportFilename(data.exportedAt);
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}
