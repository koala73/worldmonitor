type StockOverlayModule = Pick<typeof import('@/features/stock-research/stock-research-overlay'), 'openStockResearchOverlay'>;

/**
 * Opens the stock-research overlay for a /stocks/<symbol> deep link. The
 * overlay is a lazy chunk, so the App can be destroyed while it loads; it then
 * opens nothing. A failed load or open tells the user instead of failing
 * silently.
 */
export async function openStockDeepLink(
  symbol: string,
  isDestroyed: () => boolean,
  notify: (message: string) => void,
  loadOverlay: () => Promise<StockOverlayModule> = () => import('@/features/stock-research/stock-research-overlay'),
): Promise<void> {
  try {
    const { openStockResearchOverlay } = await loadOverlay();
    if (isDestroyed()) return;
    await openStockResearchOverlay(symbol);
  } catch (err) {
    if (isDestroyed()) return;
    console.error('[StockResearch] Failed to open deep link:', err);
    notify('Stock research failed to open. Please try again.');
  }
}
