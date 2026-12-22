import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface MockWorkerInstance {
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  posted: Array<Record<string, unknown>>;
  terminated: boolean;
  pendingModelLoads: Array<Record<string, unknown>>;
  emitReady(): void;
  emitError(message: string): void;
  respondToNextModelLoad(): void;
}

const workerHarness = vi.hoisted(() => ({
  instances: [] as MockWorkerInstance[],
  autoReady: true,
  autoLoadModels: true,
  failModelLoads: 0,
  deferEmbeds: false,
  deferUnloads: false,
}));

vi.mock('@/services/ml-capabilities', () => ({
  detectMLCapabilities: vi.fn(async () => ({
    isSupported: true,
    isDesktop: true,
    hasWebGL: true,
    hasWebGPU: false,
    hasSIMD: true,
    hasThreads: true,
    estimatedMemoryMB: 256,
    recommendedExecutionProvider: 'webgl',
    recommendedThreads: 2,
  })),
}));

vi.mock('@/workers/ml.worker?worker', () => ({
  default: class MockMLWorker implements MockWorkerInstance {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    posted: Array<Record<string, unknown>> = [];
    terminated = false;
    pendingModelLoads: Array<Record<string, unknown>> = [];

    constructor() {
      workerHarness.instances.push(this);
      if (workerHarness.autoReady) queueMicrotask(() => this.emitReady());
    }

    emitReady(): void {
      this.onmessage?.({ data: { type: 'worker-ready' } } as MessageEvent);
    }

    emitError(message: string): void {
      this.onerror?.({ message } as ErrorEvent);
    }

    respondToNextModelLoad(): void {
      const message = this.pendingModelLoads.shift();
      if (!message) throw new Error('No pending model load');
      this.onmessage?.({
        data: { type: 'model-loaded', modelId: message.modelId },
      } as MessageEvent);
      this.onmessage?.({
        data: {
          type: 'model-loaded',
          id: message.id,
          modelId: message.modelId,
        },
      } as MessageEvent);
    }

    postMessage(message: Record<string, unknown>): void {
      this.posted.push(message);
      if (message.type === 'load-model') {
        if (workerHarness.failModelLoads > 0) {
          workerHarness.failModelLoads -= 1;
          queueMicrotask(() => this.onmessage?.({
            data: { type: 'error', id: message.id, error: 'model load failed' },
          } as MessageEvent));
          return;
        }
        if (!workerHarness.autoLoadModels) {
          this.pendingModelLoads.push(message);
          return;
        }
        queueMicrotask(() => this.onmessage?.({
          data: { type: 'model-loaded', modelId: message.modelId },
        } as MessageEvent));
        queueMicrotask(() => this.onmessage?.({
          data: {
            type: 'model-loaded',
            id: message.id,
            modelId: message.modelId,
          },
        } as MessageEvent));
        return;
      }
      if (message.type === 'unload-model') {
        if (workerHarness.deferUnloads) return;
        queueMicrotask(() => this.onmessage?.({
          data: {
            type: 'model-unloaded',
            id: message.id,
            modelId: message.modelId,
          },
        } as MessageEvent));
        return;
      }
      if (message.type === 'embed' && !workerHarness.deferEmbeds) {
        queueMicrotask(() => this.onmessage?.({
          data: {
            type: 'embed-result',
            id: message.id,
            embeddings: [[0.25, 0.75]],
          },
        } as MessageEvent));
        return;
      }
      if (message.type === 'vector-store-ingest') {
        queueMicrotask(() => this.onmessage?.({
          data: {
            type: 'vector-store-ingest-result',
            id: message.id,
            stored: (message.items as unknown[]).length,
          },
        } as MessageEvent));
        return;
      }
      if (message.type === 'status') {
        queueMicrotask(() => this.onmessage?.({
          data: { type: 'status-result', id: message.id, loadedModels: [] },
        } as MessageEvent));
      }
    }

    terminate(): void {
      this.terminated = true;
    }
  },
}));

import { MLWorkerManager } from '@/services/ml-worker';

describe('MLWorkerManager recovery', () => {
  const managers: MLWorkerManager[] = [];
  const createManager = (options: ConstructorParameters<typeof MLWorkerManager>[0] = {}) => {
    const manager = new MLWorkerManager({
      recoveryBaseDelayMs: 1,
      recoveryStableMs: 1_000,
      ...options,
    });
    managers.push(manager);
    return manager;
  };

  beforeEach(() => {
    workerHarness.instances.length = 0;
    workerHarness.autoReady = true;
    workerHarness.autoLoadModels = true;
    workerHarness.failModelLoads = 0;
    workerHarness.deferEmbeds = false;
    workerHarness.deferUnloads = false;
    managers.length = 0;
  });

  afterEach(() => {
    managers.forEach(manager => manager.terminate());
  });

  it('restarts once after a post-ready error and restores desired models', async () => {
    const manager = createManager();
    expect(await manager.init()).toBe(true);
    expect(await manager.loadModel('embeddings')).toBe(true);
    expect(workerHarness.instances).toHaveLength(1);

    workerHarness.deferEmbeds = true;
    const failedRequest = manager.embedTexts(['before crash']);
    const firstWorker = workerHarness.instances[0]!;
    await vi.waitFor(() => {
      expect(firstWorker.posted.some(({ type }) => type === 'embed')).toBe(true);
    });
    firstWorker.emitError('runtime crash');
    await expect(failedRequest).rejects.toThrow('Worker error: runtime crash');
    expect(firstWorker.terminated).toBe(true);

    workerHarness.deferEmbeds = false;
    const recoveredA = manager.embedTexts(['after crash A']);
    const recoveredB = manager.embedTexts(['after crash B']);
    await expect(Promise.all([recoveredA, recoveredB])).resolves.toEqual([
      [[0.25, 0.75]],
      [[0.25, 0.75]],
    ]);

    expect(workerHarness.instances).toHaveLength(2);
    const replacement = workerHarness.instances[1]!;
    expect(replacement.posted.map(({ type }) => type)).toEqual([
      'load-model',
      'embed',
      'embed',
    ]);
    expect(manager.loadedModelIds).toContain('embeddings');
    expect(manager.isAvailable).toBe(true);
  });

  it('keeps callers behind the model-restoration barrier', async () => {
    const manager = createManager();
    expect(await manager.init()).toBe(true);
    expect(await manager.loadModel('embeddings')).toBe(true);

    workerHarness.autoLoadModels = false;
    workerHarness.instances[0]!.emitError('runtime crash');
    const operation = manager.embedTexts(['after crash']);
    let settled = false;
    void operation.finally(() => { settled = true; });

    await vi.waitFor(() => {
      expect(workerHarness.instances).toHaveLength(2);
      expect(workerHarness.instances[1]!.pendingModelLoads).toHaveLength(1);
    });
    expect(settled).toBe(false);

    workerHarness.instances[1]!.respondToNextModelLoad();
    await expect(operation).resolves.toEqual([[0.25, 0.75]]);
  });

  it('extends an in-flight restoration barrier when another model is requested', async () => {
    workerHarness.autoLoadModels = false;
    const manager = createManager();
    expect(await manager.init()).toBe(true);

    const embeddings = manager.loadModel('embeddings');
    await vi.waitFor(() => {
      expect(workerHarness.instances[0]!.pendingModelLoads).toHaveLength(1);
    });
    const sentiment = manager.loadModel('sentiment');

    const worker = workerHarness.instances[0]!;
    worker.respondToNextModelLoad();
    await vi.waitFor(() => {
      expect(worker.pendingModelLoads).toHaveLength(1);
      expect(worker.pendingModelLoads[0]!.modelId).toBe('sentiment');
    });
    worker.respondToNextModelLoad();

    await expect(Promise.all([embeddings, sentiment])).resolves.toEqual([true, true]);
    expect(manager.loadedModelIds).toEqual(expect.arrayContaining(['embeddings', 'sentiment']));
  });

  it('retries restoration and fails closed when the desired model stays unavailable', async () => {
    const manager = createManager({ recoveryBaseDelayMs: 1_000 });
    expect(await manager.init()).toBe(true);
    expect(await manager.loadModel('embeddings')).toBe(true);

    workerHarness.failModelLoads = 2;
    workerHarness.instances[0]!.emitError('runtime crash');
    await expect(manager.embedTexts(['after crash'])).rejects.toThrow('ML Worker not ready');

    const replacement = workerHarness.instances[1]!;
    expect(replacement.posted.filter(({ type }) => type === 'load-model')).toHaveLength(2);
    expect(replacement.posted.some(({ type }) => type === 'embed')).toBe(false);
  });

  it('can terminate startup and initialize a fresh worker immediately', async () => {
    workerHarness.autoReady = false;
    const manager = createManager();
    const firstInit = manager.init();
    await vi.waitFor(() => expect(workerHarness.instances).toHaveLength(1));

    const firstWorker = workerHarness.instances[0]!;
    manager.terminate();
    await expect(firstInit).resolves.toBe(false);

    const secondInit = manager.init();
    await vi.waitFor(() => expect(workerHarness.instances).toHaveLength(2));
    firstWorker.emitReady();
    expect(manager.isAvailable).toBe(false);
    workerHarness.instances[1]!.emitReady();
    await expect(secondInit).resolves.toBe(true);
  });

  it('keeps an unload request authoritative during model restoration', async () => {
    const manager = createManager();
    expect(await manager.init()).toBe(true);
    expect(await manager.loadModel('embeddings')).toBe(true);

    workerHarness.autoLoadModels = false;
    workerHarness.instances[0]!.emitError('runtime crash');
    const recovery = manager.getStatus();
    await vi.waitFor(() => {
      expect(workerHarness.instances).toHaveLength(2);
      expect(workerHarness.instances[1]!.pendingModelLoads).toHaveLength(1);
    });

    await expect(manager.unloadModel('embeddings')).resolves.toBe(true);
    const replacement = workerHarness.instances[1]!;
    replacement.respondToNextModelLoad();
    await expect(recovery).resolves.toEqual([]);

    await vi.waitFor(() => {
      expect(replacement.posted.map(({ type }) => type)).toEqual([
        'load-model',
        'unload-model',
        'status',
      ]);
    });
    expect(manager.loadedModelIds).not.toContain('embeddings');
  });

  it('caps automatic recovery after repeated post-ready crashes', async () => {
    const manager = createManager({ recoveryMaxAttempts: 3 });
    expect(await manager.init()).toBe(true);

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      workerHarness.instances[attempt - 1]!.emitError(`crash ${attempt}`);
      await vi.waitFor(() => {
        expect(workerHarness.instances).toHaveLength(attempt + 1);
        expect(manager.isAvailable).toBe(true);
      });
    }

    workerHarness.instances[3]!.emitError('crash 4');
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(workerHarness.instances).toHaveLength(4);
    expect(manager.isAvailable).toBe(false);
  });

  it('lets detached whenReady waiters share one in-flight init (#7779)', async () => {
    workerHarness.autoReady = false;
    const manager = createManager();
    const bootInit = manager.init();
    await vi.waitFor(() => expect(workerHarness.instances).toHaveLength(1));

    // Two detached continuations (e.g. boot prefetch + headline-memory gate)
    // must piggyback the same worker — not spawn duplicate startups.
    const waiterA = manager.whenReady('app-boot:local-ai');
    const waiterB = manager.whenReady('app-boot:headline-memory');
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(workerHarness.instances).toHaveLength(1);

    workerHarness.instances[0]!.emitReady();
    await expect(bootInit).resolves.toBe(true);
    await expect(waiterA).resolves.toBe(true);
    await expect(waiterB).resolves.toBe(true);
    // A late waiter after readiness resolves immediately without new work.
    await expect(manager.whenReady('late-joiner')).resolves.toBe(true);
    expect(workerHarness.instances).toHaveLength(1);
  });

  it('fails detached waiters closed when terminate lands mid-startup (#7779)', async () => {
    workerHarness.autoReady = false;
    const manager = createManager();
    const bootInit = manager.init();
    await vi.waitFor(() => expect(workerHarness.instances).toHaveLength(1));

    const waiter = manager.whenReady('app-boot:headline-memory');
    manager.terminate();

    await expect(bootInit).resolves.toBe(false);
    await expect(waiter).resolves.toBe(false);
    expect(workerHarness.instances).toHaveLength(1);
  });

  it('settles a superseded readiness waiter instead of leaving its promise pending', async () => {
    workerHarness.autoReady = false;
    const manager = createManager();
    const bootInit = manager.init();
    await vi.waitFor(() => expect(workerHarness.instances).toHaveLength(1));

    const first = vi.fn();
    const second = vi.fn();
    void manager.whenReady('same-caller').then(first);
    void manager.whenReady('same-caller').then(second);
    workerHarness.instances[0]!.emitReady();
    await bootInit;
    // Flush waiter continuations without a wall-clock timeout masking a hang.
    await Promise.resolve();
    expect(first).toHaveBeenCalledExactlyOnceWith(false);
    expect(second).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('snapshots availability per clustering choice without forcing a reload (#7779)', async () => {
    const manager = createManager();
    // Cold worker: snapshot is false, so a news generation takes the analysis
    // (Jaccard) path — readiness alone must not regroup committed results.
    expect(manager.snapshotAvailableForClustering()).toBe(false);

    expect(await manager.init()).toBe(true);
    expect(manager.snapshotAvailableForClustering()).toBe(true);

    manager.terminate();
    expect(manager.snapshotAvailableForClustering()).toBe(false);
  });

  // A WASM heap only grows: disposing a model returns its memory to the
  // runtime's allocator, never to the browser. Measured in Chrome with
  // e2e/ml-worker-memory-bench.mjs, a worker holds the same footprint after an
  // unload as before it. Only ending the worker gives the memory back.
  describe('memory reclaim after unload', () => {
    it('replaces the worker once the unloaded models outweigh what stays loaded', async () => {
      const manager = createManager();
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      expect(await manager.loadModel('sentiment')).toBe(true);
      expect(await manager.loadModel('ner')).toBe(true);
      const first = workerHarness.instances[0]!;

      workerHarness.autoLoadModels = false;
      await manager.unloadOptionalModels();

      expect(first.terminated).toBe(true);
      expect(workerHarness.instances).toHaveLength(2);
      const replacement = workerHarness.instances[1]!;
      await vi.waitFor(() => expect(replacement.pendingModelLoads).toHaveLength(1));
      expect(replacement.posted.map(({ type, modelId }) => `${type}:${modelId}`)).toEqual([
        'load-model:embeddings',
      ]);
      const internals = manager as unknown as { loadedModels: Set<string>; recyclingModels: Set<string> | null };
      expect(internals.loadedModels.size).toBe(0);

      // Only the replacement's own reply makes embeddings loaded for real.
      replacement.respondToNextModelLoad();
      await vi.waitFor(() => expect(internals.recyclingModels).toBeNull());
      expect(Array.from(internals.loadedModels)).toEqual(['embeddings']);
      expect(manager.isAvailable).toBe(true);
      expect(manager.loadedModelIds).toEqual(['embeddings']);
    });

    it('stops reporting a model unloaded while the replacement worker starts', async () => {
      const manager = createManager();
      expect(await manager.init()).toBe(true);
      for (const id of ['embeddings', 'sentiment', 'summarization-beta', 'ner']) {
        expect(await manager.loadModel(id)).toBe(true);
      }

      // The swap starts once summarization-beta is unloaded, with ner still
      // wanted; ner is then unloaded before the replacement has loaded it.
      workerHarness.autoReady = false;
      await manager.unloadOptionalModels();
      expect(workerHarness.instances).toHaveLength(2);

      expect(manager.isModelLoaded('ner')).toBe(false);
      expect(manager.loadedModelIds).toEqual(['embeddings']);
      expect(manager.isModelLoaded('embeddings')).toBe(true);
    });

    it('keeps the worker when reloading what stays would cost more than was freed', async () => {
      const manager = createManager();
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('summarization')).toBe(true);
      expect(await manager.loadModel('sentiment')).toBe(true);

      expect(await manager.unloadModel('sentiment')).toBe(true);
      await Promise.resolve();

      expect(workerHarness.instances).toHaveLength(1);
      expect(workerHarness.instances[0]!.terminated).toBe(false);
      expect(manager.loadedModelIds).toEqual(['summarization']);
    });

    it('waits for in-flight work before replacing the worker', async () => {
      const manager = createManager();
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      expect(await manager.loadModel('ner')).toBe(true);
      const first = workerHarness.instances[0]!;

      workerHarness.deferEmbeds = true;
      const embedding = manager.embedTexts(['in flight']);
      await vi.waitFor(() => expect(first.posted.some(({ type }) => type === 'embed')).toBe(true));

      expect(await manager.unloadModel('ner')).toBe(true);
      await Promise.resolve();
      expect(first.terminated).toBe(false);

      const embed = first.posted.find(({ type }) => type === 'embed')!;
      first.onmessage?.({ data: { type: 'embed-result', id: embed.id, embeddings: [[1, 0]] } } as MessageEvent);
      await expect(embedding).resolves.toEqual([[1, 0]]);

      expect(first.terminated).toBe(true);
      workerHarness.deferEmbeds = false;
      await vi.waitFor(() => expect(manager.isAvailable).toBe(true));
      expect(manager.loadedModelIds).toEqual(['embeddings']);
    });

    it('keeps answering availability checks while the replacement worker starts', async () => {
      const manager = createManager();
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      expect(await manager.loadModel('ner')).toBe(true);

      workerHarness.autoReady = false;
      expect(await manager.unloadModel('ner')).toBe(true);
      expect(workerHarness.instances).toHaveLength(2);

      // The replacement has not even reported ready. Callers that branch on
      // these (rss ingest, clustering path, country brief) must not see a gap.
      expect(manager.isAvailable).toBe(true);
      expect(manager.snapshotAvailableForClustering()).toBe(true);
      expect(manager.isModelLoaded('embeddings')).toBe(true);
      expect(manager.isModelLoaded('ner')).toBe(false);
      expect(manager.loadedModelIds).toEqual(['embeddings']);

      const embedding = manager.embedTexts(['asked during the swap']);
      workerHarness.instances[1]!.emitReady();
      await expect(embedding).resolves.toEqual([[0.25, 0.75]]);
      expect(manager.isAvailable).toBe(true);
      expect(manager.loadedModelIds).toEqual(['embeddings']);
    });

    it('stops reporting available if the replacement worker dies', async () => {
      const manager = createManager();
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      expect(await manager.loadModel('ner')).toBe(true);

      workerHarness.autoReady = false;
      expect(await manager.unloadModel('ner')).toBe(true);
      expect(manager.isAvailable).toBe(true);

      manager.terminate();
      expect(manager.isAvailable).toBe(false);
      expect(manager.isModelLoaded('embeddings')).toBe(false);
    });

    it('waits to replace the worker until an earlier crash is forgiven', async () => {
      const manager = createManager({ recoveryStableMs: 50 });
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      workerHarness.instances[0]!.emitError('runtime crash');
      await vi.waitFor(() => expect(manager.isAvailable).toBe(true));
      const internals = manager as unknown as { recoveryAttempts: number };
      expect(internals.recoveryAttempts).toBe(1);

      // A swap gives up a working worker, so it needs the full retry budget.
      expect(await manager.loadModel('ner')).toBe(true);
      expect(await manager.unloadModel('ner')).toBe(true);
      expect(workerHarness.instances).toHaveLength(2);

      await vi.waitFor(() => expect(internals.recoveryAttempts).toBe(0));
      await vi.waitFor(() => expect(workerHarness.instances).toHaveLength(3));
      expect(workerHarness.instances[1]!.terminated).toBe(true);
    });

    it('replaces the worker when the last in-flight request fails', async () => {
      const manager = createManager();
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      expect(await manager.loadModel('ner')).toBe(true);
      const first = workerHarness.instances[0]!;

      workerHarness.deferEmbeds = true;
      const embedding = manager.embedTexts(['will fail']);
      await vi.waitFor(() => expect(first.posted.some(({ type }) => type === 'embed')).toBe(true));
      expect(await manager.unloadModel('ner')).toBe(true);
      expect(first.terminated).toBe(false);

      const embed = first.posted.find(({ type }) => type === 'embed')!;
      first.onmessage?.({ data: { type: 'error', id: embed.id, error: 'inference failed' } } as MessageEvent);
      await expect(embedding).rejects.toThrow('inference failed');
      expect(first.terminated).toBe(true);
    });

    it('replaces the worker once a timed-out request really finishes', async () => {
      const manager = createManager();
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      expect(await manager.loadModel('ner')).toBe(true);
      const first = workerHarness.instances[0]!;

      workerHarness.deferEmbeds = true;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const embedding = manager.embedTexts(['will hang']);
        embedding.catch(() => {});
        await vi.waitFor(() => expect(first.posted.some(({ type }) => type === 'embed')).toBe(true));
        expect(await manager.unloadModel('ner')).toBe(true);
        expect(first.terminated).toBe(false);

        await vi.advanceTimersByTimeAsync(120_000);
        await expect(embedding).rejects.toThrow('timed out');
        // The worker may still be running that request (an ingest mid-write);
        // it is replaced only once it reports the work finished.
        expect(first.terminated).toBe(false);

        const embed = first.posted.find(({ type }) => type === 'embed')!;
        first.onmessage?.({ data: { type: 'embed-result', id: embed.id, embeddings: [[1, 0]] } } as MessageEvent);
        expect(first.terminated).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not count the same model twice when it is unloaded repeatedly', async () => {
      const manager = createManager();
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('summarization')).toBe(true);

      for (let round = 0; round < 6; round += 1) {
        expect(await manager.loadModel('sentiment')).toBe(true);
        expect(await manager.unloadModel('sentiment')).toBe(true);
      }

      expect(workerHarness.instances).toHaveLength(1);
      expect(workerHarness.instances[0]!.terminated).toBe(false);
    });

    it('does not let whenReady() report ready before the replacement is', async () => {
      const manager = createManager();
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      expect(await manager.loadModel('ner')).toBe(true);

      workerHarness.autoReady = false;
      expect(await manager.unloadModel('ner')).toBe(true);
      expect(manager.isAvailable).toBe(true);

      const ready = manager.whenReady('during-swap');
      await expect(Promise.race([ready, Promise.resolve('pending')])).resolves.toBe('pending');

      workerHarness.instances[1]!.emitReady();
      await expect(ready).resolves.toBe(true);
    });

    it('retries on its own when the replacement worker fails to start', async () => {
      const manager = createManager({ readyTimeoutMs: 20, recoveryStableMs: 30 });
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      expect(await manager.loadModel('ner')).toBe(true);
      const internals = manager as unknown as { recoveryAttempts: number; loadedModels: Set<string> };

      // The replacement never reports ready; nothing crashes.
      workerHarness.autoReady = false;
      expect(await manager.unloadModel('ner')).toBe(true);
      const count = workerHarness.instances.length;
      workerHarness.autoReady = true;

      // No caller asks again. The manager must bring embeddings back itself.
      await vi.waitFor(() => expect(workerHarness.instances.length).toBeGreaterThan(count));
      await vi.waitFor(() => expect(Array.from(internals.loadedModels)).toEqual(['embeddings']));
      expect(manager.isAvailable).toBe(true);
      // And the successor is eventually forgiven its history.
      await vi.waitFor(() => expect(internals.recoveryAttempts).toBe(0));
    });

    it('serves a request made while the replacement worker starts', async () => {
      const manager = createManager();
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      expect(await manager.loadModel('ner')).toBe(true);

      const unloading = manager.unloadModel('ner');
      await expect(unloading).resolves.toBe(true);
      await expect(manager.embedTexts(['right after'])).resolves.toEqual([[0.25, 0.75]]);
      expect(workerHarness.instances).toHaveLength(2);
    });

    it('does not store headlines when Headline Memory is turned off during the swap', async () => {
      const manager = createManager();
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      expect(await manager.loadModel('ner')).toBe(true);

      workerHarness.autoReady = false;
      expect(await manager.unloadModel('ner')).toBe(true);
      expect(workerHarness.instances).toHaveLength(2);
      // RSS passed its checks and handed over a batch; the replacement is not
      // ready, so nothing has been sent yet. Then the user turns the feature off.
      const ingest = manager.vectorStoreIngest([{ text: 'a', pubDate: 1, source: 's', url: 'u' }]);
      await manager.unloadModel('embeddings');
      workerHarness.instances[1]!.emitReady();

      await expect(ingest).resolves.toBe(0);
      const sent = workerHarness.instances.flatMap(worker => worker.posted.map(({ type }) => type));
      expect(sent).not.toContain('vector-store-ingest');
    });

    it('stores headlines handed over during a swap whose first replacement fails', async () => {
      const manager = createManager({ readyTimeoutMs: 20 });
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      expect(await manager.loadModel('ner')).toBe(true);

      // The replacement never reports ready; the one after it does.
      workerHarness.autoReady = false;
      expect(await manager.unloadModel('ner')).toBe(true);
      workerHarness.autoReady = true;
      const ingest = manager.vectorStoreIngest([{ text: 'a', pubDate: 1, source: 's', url: 'u' }]);

      await expect(ingest).resolves.toBe(1);
    });

    it('stores headlines handed over during a swap when two replacements in a row fail', async () => {
      const manager = createManager({ readyTimeoutMs: 200 });
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      expect(await manager.loadModel('ner')).toBe(true);

      workerHarness.autoReady = false;
      expect(await manager.unloadModel('ner')).toBe(true);
      const ingest = manager.vectorStoreIngest([{ text: 'a', pubDate: 1, source: 's', url: 'u' }]);
      // The replacement and the first retry both never report ready.
      await vi.waitFor(() => expect(workerHarness.instances).toHaveLength(3));
      workerHarness.autoReady = true;

      await expect(ingest).resolves.toBe(1);
    });

    it('drops a batch handed over during a swap when the manager is restarted', async () => {
      const manager = createManager();
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      expect(await manager.loadModel('ner')).toBe(true);

      workerHarness.autoReady = false;
      expect(await manager.unloadModel('ner')).toBe(true);
      const ingest = manager.vectorStoreIngest([{ text: 'a', pubDate: 1, source: 's', url: 'u' }]);
      manager.terminate();
      workerHarness.autoReady = true;
      expect(await manager.init()).toBe(true);

      await expect(ingest).resolves.toBe(0);
      const sent = workerHarness.instances.flatMap(worker => worker.posted.map(({ type }) => type));
      expect(sent).not.toContain('vector-store-ingest');
    });

    it('does not search stored headlines when Headline Memory is turned off during the swap', async () => {
      const manager = createManager();
      expect(await manager.init()).toBe(true);
      for (const id of ['embeddings', 'sentiment', 'ner']) {
        expect(await manager.loadModel(id)).toBe(true);
      }

      workerHarness.autoLoadModels = false;
      expect(await manager.unloadModel('ner')).toBe(true);
      const replacement = workerHarness.instances[1]!;
      await vi.waitFor(() => expect(replacement.pendingModelLoads).toHaveLength(1));
      replacement.respondToNextModelLoad();
      await vi.waitFor(() => expect(replacement.pendingModelLoads).toHaveLength(1));
      // Embeddings is back, sentiment is still loading. A country brief asks
      // for history, then the user turns Headline Memory off; the worker has
      // not yet confirmed the unload when the swap completes.
      const search = manager.vectorStoreSearch(['q']);
      workerHarness.deferUnloads = true;
      void manager.unloadModel('embeddings');
      replacement.respondToNextModelLoad();

      await expect(search).resolves.toEqual([]);
      expect(replacement.posted.map(({ type }) => type)).not.toContain('vector-store-search');
    });

    it('withholds stored headlines found after Headline Memory was turned off', async () => {
      const manager = createManager();
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      const worker = workerHarness.instances[0]!;

      // The search is already running when the user turns the feature off. A
      // country brief would send what it returns to the server.
      const search = manager.vectorStoreSearch(['q']);
      const sent = () => worker.posted.find(({ type }) => type === 'vector-store-search');
      await vi.waitFor(() => expect(sent()).toBeDefined());
      workerHarness.deferUnloads = true;
      void manager.unloadModel('embeddings');
      worker.onmessage?.({
        data: {
          type: 'vector-store-search-result',
          id: sent()!.id,
          results: [{ text: 'a', pubDate: 1, source: 's', score: 0.9 }],
        },
      } as MessageEvent);

      await expect(search).resolves.toEqual([]);
    });

    it('counts an unload whose reply arrives after the request timed out', async () => {
      const manager = createManager();
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      expect(await manager.loadModel('ner')).toBe(true);
      const first = workerHarness.instances[0]!;

      workerHarness.deferUnloads = true;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const unloading = manager.unloadModel('ner');
        await vi.advanceTimersByTimeAsync(120_000);
        await expect(unloading).resolves.toBe(false);
        expect(first.terminated).toBe(false);

        const unload = first.posted.find(({ type }) => type === 'unload-model')!;
        first.onmessage?.({
          data: { type: 'model-unloaded', id: unload.id, modelId: 'ner' },
        } as MessageEvent);
        expect(manager.isModelLoaded('ner')).toBe(false);
        expect(first.terminated).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reloads a model asked for again before its late unload reply', async () => {
      const manager = createManager();
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      expect(await manager.loadModel('ner')).toBe(true);
      const first = workerHarness.instances[0]!;
      const embeddingLoads = () => first.posted
        .filter(({ type, modelId }) => type === 'load-model' && modelId === 'embeddings').length;

      workerHarness.deferUnloads = true;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const unloading = manager.unloadModel('embeddings');
        // Turned back on before the worker has confirmed the unload.
        expect(await manager.loadModel('embeddings')).toBe(true);
        await vi.advanceTimersByTimeAsync(120_000);
        await expect(unloading).resolves.toBe(false);
        expect(embeddingLoads()).toBe(1);

        const unload = first.posted.find(({ type }) => type === 'unload-model')!;
        first.onmessage?.({
          data: { type: 'model-unloaded', id: unload.id, modelId: 'embeddings' },
        } as MessageEvent);
        await vi.advanceTimersByTimeAsync(0);
        expect(embeddingLoads()).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('sends other work to its fallback and stores a batch after the first replacement failed', async () => {
      const manager = createManager({ readyTimeoutMs: 20, recoveryBaseDelayMs: 200 });
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      expect(await manager.loadModel('ner')).toBe(true);

      workerHarness.autoReady = false;
      expect(await manager.unloadModel('ner')).toBe(true);
      const replacement = workerHarness.instances[1]!;
      await vi.waitFor(() => expect(replacement.terminated).toBe(true));
      // The manager is between the failed replacement and its retry. Clustering,
      // briefs and summaries have a fallback and must not wait for the retries;
      // a feed batch has none, so it is still taken and kept for the retry.
      await vi.waitFor(() => expect(manager.isAvailable).toBe(false));
      expect(manager.isModelLoaded('embeddings')).toBe(false);
      expect(manager.canStoreHeadlines).toBe(true);
      const ingest = manager.vectorStoreIngest([{ text: 'a', pubDate: 1, source: 's', url: 'u' }]);
      workerHarness.autoReady = true;

      await expect(ingest).resolves.toBe(1);
      expect(manager.isAvailable).toBe(true);
    });

    it('refuses headlines after Headline Memory is turned off between retries', async () => {
      const manager = createManager({ readyTimeoutMs: 20, recoveryBaseDelayMs: 200 });
      expect(manager.canStoreHeadlines).toBe(false);
      expect(await manager.init()).toBe(true);
      expect(manager.canStoreHeadlines).toBe(false);
      expect(await manager.loadModel('embeddings')).toBe(true);
      expect(manager.canStoreHeadlines).toBe(true);
      expect(await manager.loadModel('ner')).toBe(true);

      workerHarness.autoReady = false;
      expect(await manager.unloadModel('ner')).toBe(true);
      await vi.waitFor(() => expect(workerHarness.instances[1]!.terminated).toBe(true));
      expect(manager.canStoreHeadlines).toBe(true);
      await manager.unloadModel('embeddings');
      expect(manager.canStoreHeadlines).toBe(false);
    });

    it('does not store a held batch when the setting was turned off in another tab', async () => {
      const manager = createManager();
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      expect(await manager.loadModel('ner')).toBe(true);

      workerHarness.autoReady = false;
      expect(await manager.unloadModel('ner')).toBe(true);
      // No unload reaches this manager: only the tab that changed the setting
      // hears about it. The shared stored value is all this tab can check.
      let enabled = true;
      const ingest = manager.vectorStoreIngest(
        [{ text: 'a', pubDate: 1, source: 's', url: 'u' }],
        () => enabled,
      );
      enabled = false;
      workerHarness.instances[1]!.emitReady();

      await expect(ingest).resolves.toBe(0);
      const sent = workerHarness.instances.flatMap(worker => worker.posted.map(({ type }) => type));
      expect(sent).not.toContain('vector-store-ingest');
    });

    it('keeps a whenReady() waiter through a failed replacement', async () => {
      const manager = createManager({ readyTimeoutMs: 20, recoveryBaseDelayMs: 50 });
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      expect(await manager.loadModel('ner')).toBe(true);

      workerHarness.autoReady = false;
      expect(await manager.unloadModel('ner')).toBe(true);
      const waiter = manager.whenReady('during-swap');
      await vi.waitFor(() => expect(workerHarness.instances[1]!.terminated).toBe(true));
      workerHarness.autoReady = true;

      await expect(waiter).resolves.toBe(true);
      expect(manager.isModelLoaded('embeddings')).toBe(true);
    });

    it('answers a whenReady() waiter false once the swap has used every retry', async () => {
      const manager = createManager({ readyTimeoutMs: 10 });
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      expect(await manager.loadModel('ner')).toBe(true);

      workerHarness.autoReady = false;
      expect(await manager.unloadModel('ner')).toBe(true);
      await expect(manager.whenReady('during-swap')).resolves.toBe(false);
      // The first replacement plus three retries, and no waiter left behind.
      expect(workerHarness.instances).toHaveLength(5);
      expect((manager as unknown as { readyWaiters: Map<string, unknown> }).readyWaiters.size).toBe(0);
    });

    it('answers an init made while the swap is retrying once a retry succeeds', async () => {
      const manager = createManager({ readyTimeoutMs: 200 });
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      expect(await manager.loadModel('ner')).toBe(true);

      workerHarness.autoReady = false;
      expect(await manager.unloadModel('ner')).toBe(true);
      await vi.waitFor(() => expect(workerHarness.instances[1]!.terminated).toBe(true));
      // Headline Memory is switched on now; the retry this call joins fails too.
      const init = manager.init();
      await vi.waitFor(() => expect(workerHarness.instances).toHaveLength(3));
      workerHarness.autoReady = true;

      await expect(init).resolves.toBe(true);
    });

    it('still replaces the worker when a model load outlasted the forgiveness window', async () => {
      const manager = createManager({ recoveryStableMs: 50 });
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      workerHarness.instances[0]!.emitError('runtime crash');
      await vi.waitFor(() => expect(manager.isAvailable).toBe(true));
      const recovered = workerHarness.instances[1]!;

      // A model load is in flight when the forgiveness timer fires.
      workerHarness.autoLoadModels = false;
      const loading = manager.loadModel('ner');
      await vi.waitFor(() => expect(recovered.pendingModelLoads).toHaveLength(1));
      await new Promise(resolve => setTimeout(resolve, 120));
      recovered.respondToNextModelLoad();
      expect(await loading).toBe(true);
      workerHarness.autoLoadModels = true;

      expect(await manager.unloadModel('ner')).toBe(true);
      await vi.waitFor(() => expect(workerHarness.instances).toHaveLength(3));
      expect(recovered.terminated).toBe(true);
    });

    // Crash and recover, then let a model load outlast the forgiveness window
    // and fail on every attempt, so the crash is still counted.
    const failLoadAcrossForgivenessWindow = async (manager: MLWorkerManager) => {
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('sentiment')).toBe(true);
      workerHarness.instances[0]!.emitError('runtime crash');
      await vi.waitFor(() => expect(manager.isAvailable).toBe(true));
      const recovered = workerHarness.instances[1]!;

      workerHarness.autoLoadModels = false;
      const loading = manager.loadModel('ner');
      await vi.waitFor(() => expect(recovered.pendingModelLoads).toHaveLength(1));
      await new Promise(resolve => setTimeout(resolve, 120));
      workerHarness.failModelLoads = 10;
      const first = recovered.pendingModelLoads.shift()!;
      recovered.onmessage?.({
        data: { type: 'error', id: first.id, error: 'model load failed' },
      } as MessageEvent);
      expect(await loading).toBe(false);
      workerHarness.failModelLoads = 0;
      workerHarness.autoLoadModels = true;
      return recovered;
    };

    it('still replaces the worker when a load that outlasted the forgiveness window failed', async () => {
      const manager = createManager({ recoveryStableMs: 50 });
      const recovered = await failLoadAcrossForgivenessWindow(manager);

      await manager.unloadOptionalModels();
      await vi.waitFor(() => expect(workerHarness.instances).toHaveLength(3));
      expect(recovered.terminated).toBe(true);
    });

    it('replaces the worker once a model that never loaded is given up later', async () => {
      const manager = createManager({ recoveryStableMs: 50 });
      const recovered = await failLoadAcrossForgivenessWindow(manager);

      expect(await manager.unloadModel('sentiment')).toBe(true);
      // ner is still wanted, so the forgiveness window passes without effect.
      await new Promise(resolve => setTimeout(resolve, 120));
      expect(recovered.terminated).toBe(false);

      await manager.unloadModel('ner');
      await vi.waitFor(() => expect(workerHarness.instances).toHaveLength(3));
      expect(recovered.terminated).toBe(true);
    });

    it('drops a request that waited for a crash recovery when the manager is restarted', async () => {
      const manager = createManager();
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      workerHarness.instances[0]!.emitError('runtime crash');

      // The restart lands after the recovery succeeded and before the waiting
      // request resumes: this continuation is queued ahead of the request's.
      const { recoveryPromise } = manager as unknown as { recoveryPromise: Promise<boolean> };
      let restarted: Promise<boolean> | null = null;
      void recoveryPromise.then(() => {
        manager.terminate();
        restarted = manager.init();
      });
      const ingest = manager.vectorStoreIngest([{ text: 'a', pubDate: 1, source: 's', url: 'u' }]);

      await expect(ingest).resolves.toBe(0);
      expect(await restarted).toBe(true);
      const sent = workerHarness.instances.flatMap(worker => worker.posted.map(({ type }) => type));
      expect(sent).not.toContain('vector-store-ingest');
    });

    it('forgives a crash when a model load outlasted the forgiveness window', async () => {
      const manager = createManager({ recoveryStableMs: 50 });
      expect(await manager.init()).toBe(true);
      expect(await manager.loadModel('embeddings')).toBe(true);
      workerHarness.instances[0]!.emitError('runtime crash');
      await vi.waitFor(() => expect(manager.isAvailable).toBe(true));
      const recovered = workerHarness.instances[1]!;

      workerHarness.autoLoadModels = false;
      const loading = manager.loadModel('ner');
      await vi.waitFor(() => expect(recovered.pendingModelLoads).toHaveLength(1));
      await new Promise(resolve => setTimeout(resolve, 120));
      const state = manager as unknown as { recoveryAttempts: number };
      expect(state.recoveryAttempts).toBe(1);
      recovered.respondToNextModelLoad();
      expect(await loading).toBe(true);

      // Nothing is unloaded here: the restored worker alone earns the reset.
      await vi.waitFor(() => expect(state.recoveryAttempts).toBe(0));
      expect(recovered.terminated).toBe(false);
    });

    it('drops a caller whose initialization finished just before a restart', async () => {
      const manager = createManager();
      const first = manager.init();
      const { initPromise } = manager as unknown as { initPromise: Promise<boolean> };
      let restarted: Promise<boolean> | null = null;
      // Queued ahead of the second caller's continuation on the same promise.
      void initPromise.then(() => {
        manager.terminate();
        restarted = manager.init();
      });
      const second = manager.init();

      expect(await first).toBe(true);
      expect(await second).toBe(false);
      expect(await restarted).toBe(true);
    });

    it('keeps a waiter from after a restart when the earlier initialization ends', async () => {
      const manager = createManager();
      workerHarness.autoReady = false;
      const first = manager.init();
      await vi.waitFor(() => expect(workerHarness.instances).toHaveLength(1));
      manager.terminate();
      workerHarness.autoReady = true;
      const restarted = manager.init();
      const waiter = manager.whenReady('after-restart');

      expect(await first).toBe(false);
      expect(await restarted).toBe(true);
      await expect(waiter).resolves.toBe(true);
    });
  });
});
