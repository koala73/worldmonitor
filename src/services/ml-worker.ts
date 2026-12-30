/**
 * ML Worker Manager
 * Provides typed async interface to the ML Web Worker for ONNX inference
 */

import { detectMLCapabilities, type MLCapabilities } from './ml-capabilities';
import { ML_THRESHOLDS, MODEL_CONFIGS } from '@/config/ml-config';

// Import worker using Vite's worker syntax
import MLWorkerClass from '@/workers/ml.worker?worker';

interface PendingRequest<T> {
  resolve: (value: T) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
}

export interface MLWorkerManagerOptions {
  readyTimeoutMs?: number;
  recoveryBaseDelayMs?: number;
  recoveryStableMs?: number;
  recoveryMaxAttempts?: number;
  modelRestoreMaxAttempts?: number;
}

interface WorkerStartup {
  generation: number;
  timeout: ReturnType<typeof setTimeout>;
  resolve: (ready: boolean) => void;
}

interface NEREntity {
  text: string;
  type: string;
  confidence: number;
  start: number | null;
end: number | null;
}

interface SentimentResult {
  label: 'positive' | 'negative' | 'neutral';
  score: number;
}

export interface VectorSearchResult {
  text: string;
  pubDate: number;
  source: string;
  score: number;
}

type WorkerResult =
  | { type: 'worker-ready' }
  | { type: 'ready'; id: string }
  | { type: 'model-loaded'; id: string; modelId: string }
  | { type: 'model-unloaded'; id: string; modelId: string }
  | { type: 'model-progress'; modelId: string; progress: number }
  | { type: 'embed-result'; id: string; embeddings: number[][] }
  | { type: 'summarize-result'; id: string; summaries: string[] }
  | { type: 'sentiment-result'; id: string; results: SentimentResult[] }
  | { type: 'entities-result'; id: string; entities: NEREntity[][] }
  | { type: 'cluster-semantic-result'; id: string; clusters: number[][] }
  | { type: 'vector-store-ingest-result'; id: string; stored: number }
  | { type: 'vector-store-search-result'; id: string; results: VectorSearchResult[] }
  | { type: 'vector-store-count-result'; id: string; count: number }
  | { type: 'vector-store-reset-result'; id: string }
  | { type: 'status-result'; id: string; loadedModels: string[] }
  | { type: 'reset-complete' }
  | { type: 'error'; id?: string; error: string };

function modelBytes(modelId: string): number {
  return MODEL_CONFIGS.find(model => model.id === modelId)?.size ?? 0;
}

export class MLWorkerManager {
  private worker: Worker | null = null;
  private pendingRequests: Map<string, PendingRequest<unknown>> = new Map();
  private requestIdCounter = 0;
  private isReady = false;
  private enabled = false;
  private initPromise: Promise<boolean> | null = null;
  private recoveryScheduled = false;
  private recoveryBlocked = false;
  private recoveryAttempts = 0;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryResetTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryPromise: Promise<boolean> | null = null;
  private recoveryResolve: ((recovered: boolean) => void) | null = null;
  private lifecycleGeneration = 0;
  private workerGeneration = 0;
  private startup: WorkerStartup | null = null;
  private capabilities: MLCapabilities | null = null;
  private loadedModels = new Set<string>();
  private desiredModels = new Set<string>();
  private pendingModelUnloads = new Map<string, Promise<boolean>>();
  /**
   * Models unloaded from the current worker and not loaded again since. The
   * runtime's WASM heap only grows, so their bytes stay charged to the tab
   * until the worker ends. A set, because a model that reloads reuses the
   * space it left.
   */
  private unloadedModels = new Set<string>();
  /**
   * Requests the host timed out that the current worker has not answered. The
   * worker may still be running them (an ingest between its write and its
   * prune), so it is not replaced while any remain.
   */
  private abandonedRequests = 0;
  /**
   * Models a replacement worker is reloading after {@link reclaimUnloadedMemory}.
   * They were loaded a moment ago and requests for them wait for the new
   * worker, so availability checks keep answering as they did before.
   */
  private recyclingModels: Set<string> | null = null;
  private modelProgressCallbacks: Map<string, (progress: number) => void> = new Map();
  /**
   * Detached readiness continuations, keyed by caller label for debuggability.
   * Each continuation was registered via {@link whenReady} while the worker was
   * still initializing; it is resolved in-place when readiness settles rather
   * than forcing a news reload or re-grouping already-committed results (#7779).
   */
  /**
   * Settles once a worker swap is over: the replacement or one of its retries
   * is ready, the retries ran out, or the manager was terminated.
   */
  private swapPromise: Promise<void> | null = null;
  /** Times the embeddings model was released; lets a waiting ingest notice. */
  private embeddingsReleases = 0;
  private readyWaiters = new Map<string, {
    resolve: (ready: boolean) => void;
    lifecycleGeneration: number;
  }>();

  private readonly readyTimeoutMs: number;
  private readonly recoveryBaseDelayMs: number;
  private readonly recoveryStableMs: number;
  private readonly recoveryMaxAttempts: number;
  private readonly modelRestoreMaxAttempts: number;

  constructor(options: MLWorkerManagerOptions = {}) {
    this.readyTimeoutMs = options.readyTimeoutMs ?? 10_000;
    this.recoveryBaseDelayMs = options.recoveryBaseDelayMs ?? 1_000;
    this.recoveryStableMs = options.recoveryStableMs ?? 30_000;
    this.recoveryMaxAttempts = options.recoveryMaxAttempts ?? 3;
    this.modelRestoreMaxAttempts = options.modelRestoreMaxAttempts ?? 2;
  }

  /**
   * Initialize the ML worker. Returns false if ML is not supported.
   */
  async init(): Promise<boolean> {
    if (!this.enabled || this.recoveryBlocked) {
      this.clearRecoveryTimer();
      this.recoveryAttempts = 0;
      this.recoveryBlocked = false;
    }
    this.enabled = true;
    return this.ensureReady();
  }

  private async ensureReady(): Promise<boolean> {
    if (!this.enabled || this.recoveryBlocked) return false;
    // A caller that arrives during a swap was let in by the manager while it
    // had no worker, so it waits for the whole swap, retries included. A
    // terminate during either wait ends it: the caller belongs to the old
    // lifecycle.
    const lifecycleGeneration = this.lifecycleGeneration;
    if (this.swapPromise) {
      await this.swapPromise;
      if (lifecycleGeneration !== this.lifecycleGeneration) return false;
      if (!this.enabled || this.recoveryBlocked) return false;
    }
    if (this.recoveryPromise) {
      if (!await this.recoveryPromise) return false;
      if (lifecycleGeneration !== this.lifecycleGeneration) return false;
    }
    return this.ensureReadyNow();
  }

  private async ensureReadyNow(): Promise<boolean> {
    const lifecycleGeneration = this.lifecycleGeneration;
    while (this.enabled && !this.recoveryBlocked) {
      if (this.isReady && this.hasRestoredDesiredModels()) {
        this.settleReadyWaiters(true);
        return true;
      }

      const initialization = this.initPromise
        ?? this.initializeAndRestore(this.lifecycleGeneration);
      this.initPromise = initialization;
      try {
        const initialized = await initialization;
        // terminate() has already answered this lifecycle's waiters; any that
        // are registered now belong to the next one.
        if (lifecycleGeneration !== this.lifecycleGeneration) return false;
        if (!initialized) {
          // A swap retries on its own and answers the waiters when it ends.
          if (!this.recyclingModels) this.settleReadyWaiters(false);
          return false;
        }
      } finally {
        if (this.initPromise === initialization) {
          this.initPromise = null;
          // An unload that finished during initialization could not reclaim.
          // A task later, callers released by this initialization have posted
          // their requests, so the usual in-flight check protects them.
          if (this.unloadedModels.size > 0) setTimeout(() => this.reclaimUnloadedMemory(), 0);
        }
      }
    }
    this.settleReadyWaiters(false);
    return false;
  }

  /**
   * Wait for the worker to finish its current initialization without forcing
   * it or queueing inference. Resolves true when the worker becomes available
   * and false when initialization fails, is disabled, or is superseded by a
   * later lifecycle (terminate / destroy). Detached continuations MUST recheck
   * current settings and app lifetime themselves before requesting a model —
   * a late true does not imply the request is still wanted (#7779 review).
   *
   * Multiple waiters share one in-flight initialization; they never duplicate
   * the startup work.
   */
  whenReady(caller = 'anonymous'): Promise<boolean> {
    if (this.isFullyReady) return Promise.resolve(true);
    if (!this.enabled || this.recoveryBlocked) return Promise.resolve(false);
    void this.ensureReady();
    return this.waiterPromise(caller);
  }

  /** Retain one waiter per caller and settle any superseded promise false. */
  private waiterPromise(caller: string): Promise<boolean> {
    // A caller that re-registers while a waiter under its label is still
    // pending replaces that entry — at most one pending continuation per
    // label, so repeated toggles cannot accumulate stale waiters. Each entry
    // pins the lifecycle generation seen at registration; a terminate in the
    // meantime resolves it false instead of reviving the new lifecycle.
    return new Promise<boolean>((resolve) => {
      // Replacing an entry must also settle its promise: cleanup can only
      // reach the resolver still held in the map.
      this.readyWaiters.get(caller)?.resolve(false);
      this.readyWaiters.set(caller, {
        resolve,
        lifecycleGeneration: this.lifecycleGeneration,
      });
    });
  }

  private settleReadyWaiters(ready: boolean): void {
    if (this.readyWaiters.size === 0) return;
    const waiters = Array.from(this.readyWaiters.entries());
    this.readyWaiters.clear();
    for (const [, waiter] of waiters) {
      if (waiter.lifecycleGeneration !== this.lifecycleGeneration) {
        waiter.resolve(false);
      } else {
        waiter.resolve(ready);
      }
    }
  }

  /**
   * Snapshot local-ML availability for one news generation's clustering-path
   * decision. Available takes the hybrid (ML) path; unavailable takes the
   * analysis (Jaccard) path. The snapshot is taken at the moment the news
   * generation chooses — worker readiness alone must never trigger a news
   * reload or retroactively regroup already-committed first-load results.
   */
  snapshotAvailableForClustering(): boolean {
    return this.isAvailable;
  }

  private async initializeAndRestore(lifecycleGeneration: number): Promise<boolean> {
    this.capabilities ??= await detectMLCapabilities();

    if (
      lifecycleGeneration !== this.lifecycleGeneration
      || !this.enabled
      || !this.capabilities.isSupported
    ) {
      return false;
    }

    if (!await this.initWorker()) return false;
    if (lifecycleGeneration !== this.lifecycleGeneration || !this.enabled) return false;

    return this.restoreDesiredModels();
  }

  private initWorker(): Promise<boolean> {
    if (this.worker) return Promise.resolve(this.isReady);

    return new Promise((resolve) => {
      const generation = ++this.workerGeneration;
      let settled = false;
      const finishStartup = (ready: boolean) => {
        if (settled) return;
        settled = true;
        if (this.startup?.generation === generation) {
          clearTimeout(this.startup.timeout);
          this.startup = null;
        }
        resolve(ready);
      };
      const readyTimeout = setTimeout(() => {
        if (this.startup?.generation === generation && !this.isReady) {
          console.error('[MLWorker] Worker failed to become ready');
          this.cleanup(false, new Error('ML Worker failed to become ready'));
        }
      }, this.readyTimeoutMs);
      this.startup = { generation, timeout: readyTimeout, resolve: finishStartup };

      let worker: Worker;
      try {
        worker = new MLWorkerClass();
        this.worker = worker;
      } catch (error) {
        console.error('[MLWorker] Failed to create worker:', error);
        this.cleanup(false, new Error('ML Worker failed to start'));
        return;
      }

      worker.onmessage = (event: MessageEvent<WorkerResult>) => {
        if (generation !== this.workerGeneration || worker !== this.worker) return;
        const data = event.data;

        if (data.type === 'worker-ready') {
          this.isReady = true;
          finishStartup(true);
          return;
        }

        if (data.type === 'model-progress') {
          const callback = this.modelProgressCallbacks.get(data.modelId);
          callback?.(data.progress);
          return;
        }

        // Unsolicited model-loaded notification (implicit load inside summarize/sentiment/etc.)
        if (data.type === 'model-loaded' && !('id' in data && data.id)) {
          this.acceptModelLoaded(data.modelId);
          return;
        }

        if (data.type === 'reset-complete') {
          this.loadedModels.clear();
          return;
        }

        if (data.type === 'error') {
          const pending = data.id ? this.pendingRequests.get(data.id) : null;
          if (data.id && !pending && this.abandonedRequests > 0) this.abandonedRequests -= 1;
          if (pending) {
            clearTimeout(pending.timeout);
            this.pendingRequests.delete(data.id!);
            pending.reject(new Error(data.error));
          } else {
            console.error('[MLWorker] Error:', data.error);
          }
          this.reclaimUnloadedMemory();
          return;
        }

        if ('id' in data && data.id) {
          const pending = this.pendingRequests.get(data.id);
          if (!pending && this.abandonedRequests > 0) this.abandonedRequests -= 1;
          // The unload happened even when its request already timed out.
          if (data.type === 'model-unloaded') {
            this.loadedModels.delete(data.modelId);
            this.unloadedModels.add(data.modelId);
            // Asked for again while the unload was under way: load it back.
            if (this.desiredModels.has(data.modelId)) void this.ensureReady();
          }
          if (pending) {
            clearTimeout(pending.timeout);
            this.pendingRequests.delete(data.id);

            if (data.type === 'model-loaded') {
              pending.resolve(this.acceptModelLoaded(data.modelId));
            } else if (data.type === 'model-unloaded') {
              pending.resolve(!this.desiredModels.has(data.modelId));
            } else if (data.type === 'embed-result') {
              pending.resolve(data.embeddings);
            } else if (data.type === 'summarize-result') {
              pending.resolve(data.summaries);
            } else if (data.type === 'sentiment-result') {
              pending.resolve(data.results);
            } else if (data.type === 'entities-result') {
              pending.resolve(data.entities);
            } else if (data.type === 'cluster-semantic-result') {
              pending.resolve(data.clusters);
            } else if (data.type === 'vector-store-ingest-result') {
              pending.resolve(data.stored);
            } else if (data.type === 'vector-store-search-result') {
              pending.resolve(data.results);
            } else if (data.type === 'vector-store-count-result') {
              pending.resolve(data.count);
            } else if (data.type === 'vector-store-reset-result') {
              pending.resolve(true);
            } else if (data.type === 'status-result') {
              pending.resolve(data.loadedModels);
            }
          }
          // Also reached for a reply to a request the host already timed out:
          // only now has the worker finished that work.
          this.reclaimUnloadedMemory();
        }
      };

      worker.onerror = (error) => {
        if (generation !== this.workerGeneration || worker !== this.worker) return;
        console.error('[MLWorker] Error:', error);

        if (!this.isReady) {
          this.cleanup(false, new Error(`Worker error: ${error.message}`));
          return;
        }

        this.cleanup(false, new Error(`Worker error: ${error.message}`));
        this.scheduleRecovery();
      };
    });
  }

  private hasRestoredDesiredModels(): boolean {
    return Array.from(this.desiredModels).every(modelId => this.loadedModels.has(modelId));
  }

  private async restoreDesiredModels(): Promise<boolean> {
    while (this.isReady) {
      const unrestoredModels = Array.from(this.desiredModels)
        .filter(modelId => !this.loadedModels.has(modelId));
      if (unrestoredModels.length === 0) return true;

      for (const modelId of unrestoredModels) {
        let lastError: unknown = null;
        for (let attempt = 0; attempt < this.modelRestoreMaxAttempts; attempt += 1) {
          if (!this.desiredModels.has(modelId)) break;
          try {
            const restored = await this.request<boolean>(
              'load-model',
              { modelId },
              ML_THRESHOLDS.modelLoadTimeoutMs,
            );
            if (restored && this.loadedModels.has(modelId)) break;
          } catch (error) {
            lastError = error;
          }
        }

        if (this.desiredModels.has(modelId) && !this.loadedModels.has(modelId)) {
          console.error(`[MLWorker] Failed to restore model ${modelId}:`, lastError);
          return false;
        }
      }
    }

    return false;
  }

  /**
   * Replace the worker when that returns more memory than it costs to reload.
   * Unloading a model frees nothing the browser can reuse (see
   * {@link unloadedModels}); a fresh worker starts with an empty heap and
   * reloads only the models still wanted, from the browser cache. Runs only
   * between requests, so no caller loses work.
   */
  private reclaimUnloadedMemory(): void {
    if (this.unloadedModels.size === 0 || !this.worker || !this.isReady) return;
    if (this.pendingRequests.size > 0 || this.abandonedRequests > 0 || this.initPromise) return;
    let reclaimableBytes = 0;
    for (const modelId of this.unloadedModels) reclaimableBytes += modelBytes(modelId);
    let keptBytes = 0;
    for (const modelId of this.desiredModels) keptBytes += modelBytes(modelId);
    if (keptBytes > reclaimableBytes) return;
    // A swap gives up a working worker. It waits until earlier crashes are
    // forgiven, so a replacement that fails has the full retry budget. The
    // forgiveness timer calls back here.
    if (this.recoveryAttempts > 0) return;

    const reloading = new Set(
      Array.from(this.desiredModels).filter(modelId => this.loadedModels.has(modelId)),
    );
    this.cleanup(false, new Error('ML Worker recycled'));
    this.recyclingModels = reloading;
    const lifecycleGeneration = this.lifecycleGeneration;
    // The swap gave up a working worker, so getting one back is this manager's
    // job, through every retry; no caller may ask again. Until that is settled
    // recyclingModels and the wait in ensureReady() stay in place.
    let swap: Promise<void> | null = null;
    swap = (async () => {
      let ready = await this.ensureReadyNow().catch(() => false);
      while (!ready && this.enabled && lifecycleGeneration === this.lifecycleGeneration) {
        this.scheduleRecovery();
        const retry = this.recoveryPromise;
        if (!retry) break;
        ready = await retry;
      }
      if (this.recyclingModels === reloading) {
        this.recyclingModels = null;
        this.settleReadyWaiters(ready);
      }
      if (this.swapPromise === swap) this.swapPromise = null;
    })();
    this.swapPromise = swap;
  }

  private acceptModelLoaded(modelId: string): boolean {
    if (this.desiredModels.has(modelId)) {
      this.loadedModels.add(modelId);
      this.unloadedModels.delete(modelId);
      return true;
    }

    this.loadedModels.delete(modelId);
    void this.requestModelUnload(modelId).catch(() => {
      // The desired state is already unloaded. A failed best-effort unload is
      // harmless because the worker will be discarded on its next failure.
    });
    return false;
  }

  private scheduleRecovery(): void {
    if (!this.enabled || this.recoveryScheduled || this.recoveryBlocked) return;
    if (this.recoveryAttempts >= this.recoveryMaxAttempts) {
      this.recoveryBlocked = true;
      console.error('[MLWorker] Automatic recovery stopped after repeated failures');
      return;
    }

    this.recoveryAttempts += 1;
    this.recoveryScheduled = true;
    const recoveryGeneration = this.lifecycleGeneration;
    let resolveAttempt: (recovered: boolean) => void = () => {};
    const recoveryPromise = new Promise<boolean>((resolve) => {
      resolveAttempt = resolve;
    });
    this.recoveryPromise = recoveryPromise;
    this.recoveryResolve = resolveAttempt;
    const delay = this.recoveryBaseDelayMs * (2 ** (this.recoveryAttempts - 1));
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      const currentInitialization = this.initPromise;
      void (async () => {
        let recovered = false;
        try {
          await currentInitialization?.catch(() => false);
          if (this.enabled && recoveryGeneration === this.lifecycleGeneration) {
            recovered = this.isReady && this.hasRestoredDesiredModels()
              ? true
              : await this.ensureReadyNow().catch(() => false);
          }
        } finally {
          const isStaleRecovery =
            recoveryGeneration !== this.lifecycleGeneration
            || this.recoveryPromise !== recoveryPromise;
          if (isStaleRecovery) {
            resolveAttempt(false);
          } else {
            this.recoveryScheduled = false;
            this.recoveryPromise = null;
            this.recoveryResolve = null;
            resolveAttempt(recovered);
            if (recovered) {
              this.scheduleRecoveryBudgetReset();
            } else if (this.enabled) {
              this.scheduleRecovery();
            }
          }
        }
      })();
    }, delay);
    this.recoveryTimer.unref?.();
  }

  private scheduleRecoveryBudgetReset(): void {
    if (this.recoveryResetTimer) clearTimeout(this.recoveryResetTimer);
    this.recoveryResetTimer = setTimeout(() => {
      this.recoveryResetTimer = null;
      if (!this.enabled || this.recoveryBlocked) return;
      // A wanted model is missing (still loading, or failed): look again after
      // another window, or the crash would stay counted for the session.
      if (!this.isReady || !this.hasRestoredDesiredModels()) {
        this.scheduleRecoveryBudgetReset();
        return;
      }
      this.recoveryAttempts = 0;
      this.reclaimUnloadedMemory();
    }, this.recoveryStableMs);
    this.recoveryResetTimer.unref?.();
  }

  private clearRecoveryTimer(): void {
    if (this.recoveryTimer) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    if (this.recoveryResetTimer) {
      clearTimeout(this.recoveryResetTimer);
      this.recoveryResetTimer = null;
    }
    this.recoveryScheduled = false;
    this.recoveryPromise = null;
    const resolveRecovery = this.recoveryResolve;
    this.recoveryResolve = null;
    resolveRecovery?.(false);
  }

  private cancelStartup(): void {
    const startup = this.startup;
    if (!startup) return;
    clearTimeout(startup.timeout);
    this.startup = null;
    startup.resolve(false);
  }

  private cleanup(clearDesiredModels = false, pendingError = new Error('ML Worker stopped')): void {
    this.workerGeneration += 1;
    this.cancelStartup();
    if (this.recoveryResetTimer) {
      clearTimeout(this.recoveryResetTimer);
      this.recoveryResetTimer = null;
    }
    for (const [id, pending] of this.pendingRequests) {
      clearTimeout(pending.timeout);
      pending.reject(pendingError);
      this.pendingRequests.delete(id);
    }
    if (this.worker) {
      this.worker.onmessage = null;
      this.worker.onerror = null;
      this.worker.terminate();
      this.worker = null;
    }
    this.isReady = false;
    this.unloadedModels.clear();
    this.abandonedRequests = 0;
    this.loadedModels.clear();
    this.pendingModelUnloads.clear();
    this.modelProgressCallbacks.clear();
    if (clearDesiredModels) this.desiredModels.clear();
  }

  private generateRequestId(): string {
    return `ml-${++this.requestIdCounter}-${Date.now()}`;
  }

  private request<T>(
    type: string,
    data: Record<string, unknown>,
    timeoutMs = ML_THRESHOLDS.inferenceTimeoutMs
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      if (!this.worker || !this.isReady) {
        reject(new Error('ML Worker not initialized'));
        return;
      }

      const id = this.generateRequestId();
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`ML request ${type} timed out after ${timeoutMs}ms`));
        this.abandonedRequests += 1;
      }, timeoutMs);

      this.pendingRequests.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timeout,
      });

      this.worker.postMessage({ type, id, ...data });
    });
  }

  private requestModelUnload(modelId: string): Promise<boolean> {
    const pending = this.pendingModelUnloads.get(modelId);
    if (pending) return pending;

    const unload = this.request<boolean>('unload-model', { modelId });
    const tracked = unload.finally(() => {
      if (this.pendingModelUnloads.get(modelId) === tracked) {
        this.pendingModelUnloads.delete(modelId);
      }
    });
    this.pendingModelUnloads.set(modelId, tracked);
    return tracked;
  }

  /**
   * Load a model by ID
   */
  async loadModel(
    modelId: string,
    onProgress?: (progress: number) => void
  ): Promise<boolean> {
    this.desiredModels.add(modelId);
    if (onProgress) {
      this.modelProgressCallbacks.set(modelId, onProgress);
    }

    try {
      return await this.ensureReady() && this.loadedModels.has(modelId);
    } finally {
      this.modelProgressCallbacks.delete(modelId);
    }
  }

  /**
   * Unload a model to free memory
   */
  async unloadModel(modelId: string): Promise<boolean> {
    const wasDesired = this.desiredModels.delete(modelId);
    if (modelId === 'embeddings') this.embeddingsReleases += 1;
    if (!this.isReady || !this.loadedModels.has(modelId)) {
      // No reply will come, but giving up a wanted model can make a swap due.
      this.reclaimUnloadedMemory();
      return wasDesired;
    }
    try {
      return await this.requestModelUnload(modelId);
    } catch {
      return false;
    }
  }

  /**
   * Unload all optional models (non-required)
   */
  async unloadOptionalModels(): Promise<void> {
    const optionalModels = MODEL_CONFIGS.filter(m => !m.required);
    for (const model of optionalModels) {
      if (this.loadedModels.has(model.id) || this.desiredModels.has(model.id)) {
        await this.unloadModel(model.id);
      }
    }
  }

  /**
   * Generate embeddings for texts
   */
  async embedTexts(texts: string[]): Promise<number[][]> {
    this.desiredModels.add('embeddings');
    if (!await this.ensureReady()) throw new Error('ML Worker not ready');
    return this.request<number[][]>('embed', { texts });
  }

  /**
   * Generate summaries for texts
   */
  async summarize(texts: string[], modelId?: string): Promise<string[]> {
    this.desiredModels.add(modelId ?? 'summarization');
    if (!await this.ensureReady()) throw new Error('ML Worker not ready');
    return this.request<string[]>('summarize', { texts, ...(modelId && { modelId }) });
  }

  /**
   * Classify sentiment for texts
   */
  async classifySentiment(texts: string[]): Promise<SentimentResult[]> {
    this.desiredModels.add('sentiment');
    if (!await this.ensureReady()) throw new Error('ML Worker not ready');
    return this.request<SentimentResult[]>('classify-sentiment', { texts });
  }

  /**
   * Extract named entities from texts
   */
  async extractEntities(texts: string[]): Promise<NEREntity[][]> {
    this.desiredModels.add('ner');
    if (!await this.ensureReady()) throw new Error('ML Worker not ready');
    return this.request<NEREntity[][]>('extract-entities', { texts });
  }

  /**
   * Perform semantic clustering on embeddings
   */
  async semanticCluster(
    embeddings: number[][],
    threshold = ML_THRESHOLDS.semanticClusterThreshold
  ): Promise<number[][]> {
    if (!await this.ensureReady()) throw new Error('ML Worker not ready');
    return this.request<number[][]>('cluster-semantic', { embeddings, threshold });
  }

  /**
   * High-level: Cluster items by semantic similarity
   */
  async clusterBySemanticSimilarity(
    items: Array<{ id: string; text: string }>,
    threshold = ML_THRESHOLDS.semanticClusterThreshold
  ): Promise<string[][]> {
    const embeddings = await this.embedTexts(items.map(i => i.text));
    const clusterIndices = await this.semanticCluster(embeddings, threshold);
    return clusterIndices.map(cluster =>
      cluster.map(idx => items[idx]?.id).filter((id): id is string => id !== undefined)
    );
  }

  /**
   * Store headlines for {@link vectorStoreSearch}. A batch can wait here for a
   * worker, so `stillAllowed` is asked again just before it is sent: a setting
   * changed in another tab does not reach this manager.
   */
  async vectorStoreIngest(
    items: Array<{ text: string; pubDate: number; source: string; url: string; tags?: string[] }>,
    stillAllowed: () => boolean = () => true,
  ): Promise<number> {
    this.desiredModels.add('embeddings');
    const releases = this.embeddingsReleases;
    if (!await this.ensureReady()) return 0;
    // Headline Memory was turned off while this batch waited for a worker.
    // Nothing has been sent yet, so nothing may be stored.
    if (releases !== this.embeddingsReleases || !stillAllowed()) return 0;
    return this.request<number>('vector-store-ingest', { items });
  }

  async vectorStoreSearch(
    queries: string[],
    topK = 5,
    minScore = 0.3,
  ): Promise<VectorSearchResult[]> {
    const releases = this.embeddingsReleases;
    if (!await this.ensureReady() || !this.loadedModels.has('embeddings')) return [];
    // Headline Memory was turned off while this search waited for a worker.
    if (releases !== this.embeddingsReleases) return [];
    const results = await this.request<VectorSearchResult[]>('vector-store-search', { queries, topK, minScore });
    // Or while it was running: callers send these headlines to the server.
    return releases === this.embeddingsReleases ? results : [];
  }

  async vectorStoreCount(): Promise<number> {
    if (!await this.ensureReady()) return 0;
    return this.request<number>('vector-store-count', {});
  }

  async vectorStoreReset(): Promise<boolean> {
    if (!await this.ensureReady()) return false;
    return this.request<boolean>('vector-store-reset', {});
  }

  async getStatus(): Promise<string[]> {
    if (!await this.ensureReady()) return [];
    return this.request<string[]>('status', {});
  }

  /**
   * Reset the worker (unload all models)
   */
  reset(): void {
    this.desiredModels.clear();
    if (this.worker) {
      this.worker.postMessage({ type: 'reset' });
    }
  }

  /**
   * Terminate the worker completely
   */
  terminate(): void {
    this.enabled = false;
    this.lifecycleGeneration += 1;
    this.clearRecoveryTimer();
    this.recyclingModels = null;
    this.swapPromise = null;
    this.cleanup(true, new Error('ML Worker terminated'));
    this.initPromise = null;
    this.settleReadyWaiters(false);
    this.recoveryAttempts = 0;
    this.recoveryBlocked = false;
  }

  /**
   * Check if ML features are available
   */
  get isAvailable(): boolean {
    if (this.isFullyReady) return true;
    // During a planned worker swap this stays true as a routing hint: requests
    // made now wait for the replacement. It is not proof of readiness; use
    // whenReady() for that. Once a replacement has failed the wait can last
    // through every retry, so callers are sent to their fallback instead.
    return this.recyclingModels !== null
      && !this.recoveryScheduled
      && this.enabled
      && !this.recoveryBlocked
      && (this.capabilities?.isSupported ?? false);
  }

  /**
   * Whether a batch of headlines can be handed to {@link vectorStoreIngest}.
   * A batch has no fallback and is not offered again, so unlike
   * {@link isAvailable} this stays true while a failed swap is retried.
   */
  get canStoreHeadlines(): boolean {
    if (this.isAvailable) return this.isModelLoaded('embeddings');
    return this.enabled
      && this.recoveryScheduled
      && this.desiredModels.has('embeddings')
      && (this.recyclingModels?.has('embeddings') ?? false);
  }

  private get isFullyReady(): boolean {
    return this.enabled
      && !this.recoveryBlocked
      && this.isReady
      && this.hasRestoredDesiredModels()
      && (this.capabilities?.isSupported ?? false);
  }

  /**
   * Get detected capabilities
   */
  get mlCapabilities(): MLCapabilities | null {
    return this.capabilities;
  }

  /**
   * Models to report as loaded. During a worker swap that is the models being
   * reloaded, minus any a caller has unloaded since the swap began. As in
   * {@link isAvailable}, that ends when a replacement fails.
   */
  private reportedModels(): string[] {
    if (!this.recyclingModels || this.recoveryScheduled) return Array.from(this.loadedModels);
    return Array.from(this.recyclingModels).filter(modelId => this.desiredModels.has(modelId));
  }

  /**
   * Get list of currently loaded models
   */
  get loadedModelIds(): string[] {
    return this.reportedModels();
  }

  /**
   * Check if a specific model is already loaded (no waiting)
   */
  isModelLoaded(modelId: string): boolean {
    return this.reportedModels().includes(modelId);
  }
}

// Export singleton instance
export const mlWorker = new MLWorkerManager();
