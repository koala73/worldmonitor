// Dedicated worker thread for the Pelyr AIS WebSocket stream.
//
// Pelyr delivers large bursts and closes a connection (code 4008) when a slow
// consumer falls more than 1,000 messages/minute behind. Isolating the socket
// and JSON decoding in a worker thread ensures main-thread work in
// scripts/ais-relay.cjs (snapshot compression, HTTP, background seeders) never
// stalls socket reads. The worker keeps only the newest position (and latest
// static record) per MMSI and flushes coalesced batches to the main thread.

import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import WebSocket from 'ws';
import { createPelyrDecoder, sanitizeLogField } from '../../shared/ais-feeds.js';

const DEFAULT_FLUSH_INTERVAL_MS = 250;
const DEFAULT_FLUSH_MAX_BATCH = 2_000;
const DEFAULT_MAX_PENDING_PER_MAP = 50_000;

/**
 * Pure per-MMSI batch coalescer. Keeps only the newest position and latest
 * static metadata per ship between flushes to the main thread, with bounded
 * memory under hostile or bursty traffic.
 */
export function createPelyrBatchCoalescer({ maxPending = DEFAULT_MAX_PENDING_PER_MAP } = {}) {
  const positions = new Map();
  const statics = new Map();
  let frames = 0;
  let coalesced = 0;

  return {
    recordFrame() {
      frames += 1;
    },
    addPosition(record) {
      frames += 1;
      const prev = positions.get(record.mmsi);
      if (prev) {
        coalesced += 1;
        if (Number.isFinite(record.ts) && Number.isFinite(prev.ts) && record.ts < prev.ts) {
          return;
        }
        positions.delete(record.mmsi);
      }
      positions.set(record.mmsi, record);
      if (positions.size > maxPending) {
        positions.delete(positions.keys().next().value);
      }
    },
    addStatic(record) {
      frames += 1;
      if (!(record.shipType > 0)) return;
      statics.delete(record.mmsi);
      statics.set(record.mmsi, record);
      if (statics.size > maxPending) {
        statics.delete(statics.keys().next().value);
      }
    },
    get size() {
      return statics.size + positions.size;
    },
    get hasPending() {
      return statics.size > 0 || positions.size > 0 || frames > 0;
    },
    drain() {
      const batch = {
        statics: [...statics.values()],
        positions: [...positions.values()],
        frames,
        coalesced,
      };
      statics.clear();
      positions.clear();
      frames = 0;
      coalesced = 0;
      return batch;
    },
  };
}

function runWorker() {
  const {
    url,
    headers,
    testBbox,
    handshakeTimeout,
    flushIntervalMs = DEFAULT_FLUSH_INTERVAL_MS,
    flushMaxBatch = DEFAULT_FLUSH_MAX_BATCH,
  } = workerData;

  const decode = createPelyrDecoder({ testBbox });
  const coalescer = createPelyrBatchCoalescer();
  const socket = new WebSocket(url, { handshakeTimeout, headers });

  let batchInFlight = false;
  let flushTimer = null;
  let settled = false;

  const clearFlushTimer = () => {
    if (!flushTimer) return;
    clearTimeout(flushTimer);
    flushTimer = null;
  };

  const flush = (force = false) => {
    clearFlushTimer();
    if (!coalescer.hasPending) return;
    if (batchInFlight && !force) return;
    if (!force) batchInFlight = true;
    parentPort.postMessage({ type: 'batch', ...coalescer.drain() });
  };

  const scheduleFlush = () => {
    if (batchInFlight) return;
    if (coalescer.size >= flushMaxBatch) {
      flush();
      return;
    }
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flush();
    }, flushIntervalMs);
    flushTimer.unref?.();
  };

  const sendSubscription = (message) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify(message));
    } catch (err) {
      const messageText = sanitizeLogField(err?.message || 'subscription write failed') || 'subscription write failed';
      flush(true);
      parentPort.postMessage({ type: 'feedError', message: messageText, statusCode: 0 });
      try { socket.terminate(); } catch {}
    }
  };

  parentPort.on('message', (msg) => {
    if (msg?.type === 'ack') {
      batchInFlight = false;
      if (coalescer.hasPending) flush();
      return;
    }
    if (msg?.type === 'terminate') {
      settled = true;
      clearFlushTimer();
      flush(true);
      try { socket.terminate(); } catch {}
      process.exit(0);
    }
  });

  socket.on('open', () => {
    parentPort.postMessage({ type: 'open' });
  });

  socket.on('message', (data) => {
    try {
      const event = decode(JSON.parse(data));
      switch (event?.kind) {
        case 'position':
          coalescer.addPosition(event.record);
          scheduleFlush();
          return;
        case 'static':
          coalescer.addStatic(event.record);
          scheduleFlush();
          return;
        case 'subscribe':
          coalescer.recordFrame();
          for (const message of event.messages) sendSubscription(message);
          return;
        case 'log':
          coalescer.recordFrame();
          parentPort.postMessage({ type: 'log', level: event.level, message: event.message });
          return;
        case 'error':
          coalescer.recordFrame();
          flush(true);
          parentPort.postMessage({ type: 'feedError', message: event.message, statusCode: event.statusCode || 0 });
          try { socket.terminate(); } catch {}
          return;
        default:
          coalescer.recordFrame();
      }
    } catch {
      coalescer.recordFrame();
    }
  });

  socket.on('error', (err) => {
    if (settled) return;
    parentPort.postMessage({ type: 'error', message: sanitizeLogField(err?.message || '') });
  });

  // Installing unexpected-response transfers teardown to us: `ws` emits no
  // subsequent error/close event, so report immediately and exit cleanly.
  socket.on('unexpected-response', (req, res) => {
    res.resume();
    req.destroy();
    if (settled) return;
    settled = true;
    clearFlushTimer();
    parentPort.postMessage({
      type: 'unexpectedResponse',
      statusCode: Number(res?.statusCode) || 0,
      retryAfterHeader: res?.headers?.['retry-after'] ?? null,
    });
    process.exit(0);
  });

  socket.on('close', (code, reason) => {
    if (settled) return;
    settled = true;
    clearFlushTimer();
    flush(true);
    parentPort.postMessage({
      type: 'close',
      code,
      reason: reason ? reason.toString() : '',
    });
    process.exit(0);
  });
}

if (!isMainThread && parentPort) {
  runWorker();
}
