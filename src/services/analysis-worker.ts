/**
 * Worker Manager for heavy computational tasks.
 * Provides typed async interface to the analysis Web Worker.
 */

import type { NewsItem, ClusteredEvent, MarketData } from '@/types';
import type { PredictionMarket } from '@/services/prediction';
import type { CorrelationSignal } from './correlation';
import type { SourceType } from '@/config/source-provenance';

// Import worker using Vite's worker syntax
import AnalysisWorker from '@/workers/analysis.worker?worker';

interface PendingRequest<T> {
  resolve: (value: T) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
}

interface ClusterResult {
  type: 'cluster-result';
  id: string;
  clusters: ClusteredEvent[];
}

interface CorrelationResult {
  type: 'correlation-result';
  id: string;
  signals: CorrelationSignal[];
}

type WorkerResult = ClusterResult | CorrelationResult | { type: 'ready' };

class AnalysisWorkerManager {
  private worker: Worker | null = null;
  private pendingRequests: Map<string, PendingRequest<unknown>> = new Map();
  private requestIdCounter = 0;
  private isReady = false;
  // Set true when worker construction throws synchronously (e.g. legacy
  // browsers without module-worker support). Latches so we don't re-attempt
  // construction on every call, and gates callers into graceful degradation.
  private workerUnavailable = false;
  private readyPromise: Promise<void> | null = null;
  private readyResolve: (() => void) | null = null;
  private readyReject: ((error: Error) => void) | null = null;
  private readyTimeout: ReturnType<typeof setTimeout> | null = null;

  private static readonly READY_TIMEOUT_MS = 10000; // 10 seconds to become ready

  /**
   * Initialize the worker. Called lazily on first use.
   */
  private initWorker(): void {
    if (this.worker || this.workerUnavailable) return;

    this.readyPromise = new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });

    // Set ready timeout - reject if worker doesn't become ready in time
    this.readyTimeout = setTimeout(() => {
      if (!this.isReady) {
        const error = new Error('Worker failed to become ready within timeout');
        console.error('[AnalysisWorker]', error.message);
        this.readyReject?.(error);
        this.cleanup();
      }
    }, AnalysisWorkerManager.READY_TIMEOUT_MS);

    try {
      this.worker = new AnalysisWorker();
    } catch (error) {
      // Legacy browsers without module-worker support (e.g. old smart-TV
      // browsers) throw synchronously here. Do NOT reject readyPromise:
      // cleanup() nulls readyPromise in this same synchronous tick, so
      // waitForReady's `await this.readyPromise` would await `null` and the
      // rejection would be orphaned into an unhandled promise rejection
      // (WORLDMONITOR-V2/V6). Instead latch `workerUnavailable`, resolve the
      // ready gate, and let clusterNews/analyzeCorrelations degrade to an
      // empty result. Mirrors ml-worker's graceful `resolve(false)` path.
      console.error('[AnalysisWorker] Failed to create worker:', error);
      this.workerUnavailable = true;
      this.readyResolve?.();
      this.cleanup();
      return;
    }

    this.worker.onmessage = (event: MessageEvent<WorkerResult>) => {
      const data = event.data;

      if (data.type === 'ready') {
        this.isReady = true;
        if (this.readyTimeout) {
          clearTimeout(this.readyTimeout);
          this.readyTimeout = null;
        }
        this.readyResolve?.();
        return;
      }

      if ('id' in data) {
        const pending = this.pendingRequests.get(data.id);
        if (pending) {
          clearTimeout(pending.timeout);
          this.pendingRequests.delete(data.id);

          if (data.type === 'cluster-result') {
            // Deserialize dates
            const clusters = data.clusters.map(cluster => ({
              ...cluster,
              firstSeen: new Date(cluster.firstSeen),
              lastUpdated: new Date(cluster.lastUpdated),
              allItems: cluster.allItems.map(item => ({
                ...item,
                pubDate: new Date(item.pubDate),
              })),
            }));
            pending.resolve(clusters);
          } else if (data.type === 'correlation-result') {
            // Deserialize dates
            const signals = data.signals.map(signal => ({
              ...signal,
              timestamp: new Date(signal.timestamp),
            }));
            pending.resolve(signals);
          }
        }
      }
    };

    this.worker.onerror = (error) => {
      console.error('[AnalysisWorker] Error:', error);

      // If not ready yet, reject the ready promise
      if (!this.isReady) {
        this.readyReject?.(new Error(`Worker failed to initialize: ${error.message}`));
        this.cleanup();
        return;
      }

      // Reject all pending requests
      for (const [id, pending] of this.pendingRequests) {
        clearTimeout(pending.timeout);
        pending.reject(new Error(`Worker error: ${error.message}`));
        this.pendingRequests.delete(id);
      }

      // The worker just errored after becoming ready. Terminate it and
      // reset state so the next clusterNews/analyzeCorrelations call
      // re-initializes a fresh worker instead of posting into a dead one
      // and hanging until the request timeout on every subsequent refresh.
      this.cleanup();
    };
  }

  /**
   * Cleanup worker state (for re-initialization)
   */
  private cleanup(): void {
    if (this.readyTimeout) {
      clearTimeout(this.readyTimeout);
      this.readyTimeout = null;
    }
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.isReady = false;
    this.readyPromise = null;
    this.readyResolve = null;
    this.readyReject = null;
  }

  /**
   * Wait for worker to be ready
   */
  private async waitForReady(): Promise<void> {
    this.initWorker();
    if (this.isReady) return;
    await this.readyPromise;
  }

  /**
   * Generate unique request ID
   */
  private generateId(): string {
    return `req-${++this.requestIdCounter}-${Date.now()}`;
  }

  private request<T>(
    type: 'cluster' | 'correlation',
    payload: Record<string, unknown>,
    timeoutMs: number,
    timeoutMessage: string
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const id = this.generateId();
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(timeoutMessage));
      }, timeoutMs);

      this.pendingRequests.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timeout,
      });

      this.worker!.postMessage({
        type,
        id,
        ...payload,
      });
    });
  }

  /**
   * Cluster news articles using Web Worker.
   * Runs O(n²) Jaccard similarity off the main thread.
   */
  async clusterNews(items: NewsItem[]): Promise<ClusteredEvent[]> {
    await this.waitForReady();
    // Worker never came up (e.g. browser lacks module-worker support) — skip
    // clustering rather than posting to a null worker. request() below derefs
    // this.worker!, so guarding here keeps the degradation graceful.
    const worker = this.worker;
    if (!this.isReady || !worker) return [];
    const { SOURCE_TIERS } = await import('@/config/source-provenance');
    if (!this.isReady || this.worker !== worker) return [];
    return this.request<ClusteredEvent[]>(
      'cluster',
      { items, sourceTiers: SOURCE_TIERS },
      30000,
      'Clustering request timed out'
    );
  }

  /**
   * Run correlation analysis using Web Worker.
   * Detects signal patterns across news, markets, and predictions.
   */
  async analyzeCorrelations(
    clusters: ClusteredEvent[],
    predictions: PredictionMarket[],
    markets: MarketData[]
  ): Promise<CorrelationSignal[]> {
    await this.waitForReady();
    const worker = this.worker;
    if (!this.isReady || !worker) return [];
    const { SOURCE_TYPES } = await import('@/config/source-provenance');
    if (!this.isReady || this.worker !== worker) return [];
    return this.request<CorrelationSignal[]>(
      'correlation',
      {
        clusters,
        predictions,
        markets,
        sourceTypes: SOURCE_TYPES as Record<string, SourceType>,
      },
      10000,
      'Correlation analysis request timed out'
    );
  }

  /**
   * Reset worker state (useful for testing)
   */
  reset(): void {
    // Reject all pending requests - reset worker won't answer old queries
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timeout);
      pending.reject(new Error('Worker reset'));
    }
    this.pendingRequests.clear();

    if (this.worker) {
      this.worker.postMessage({ type: 'reset' });
    }
  }

  /**
   * Terminate worker (cleanup)
   */
  terminate(): void {
    // Reject all pending requests
    for (const [id, pending] of this.pendingRequests) {
      clearTimeout(pending.timeout);
      pending.reject(new Error('Worker terminated'));
      this.pendingRequests.delete(id);
    }
    this.cleanup();
  }

  /**
   * Check if worker is available and ready
   */
  get ready(): boolean {
    return this.isReady;
  }
}

// Singleton instance
export const analysisWorker = new AnalysisWorkerManager();

// Export types for consumers
export type { CorrelationSignal };
