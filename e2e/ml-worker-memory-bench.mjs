#!/usr/bin/env node
// Measures what each in-browser ML model costs in memory, in real Chromium,
// through the app's own mlWorker path, and records the model outputs so a
// memory change can be proven to leave every output unchanged.
//
//   node e2e/ml-worker-memory-bench.mjs --label baseline --out <dir> \
//     [--models embeddings,sentiment,...] [--base http://127.0.0.1:4391] \
//     [--headlines e2e/fixtures/ml-bench-headlines.json] [--limit 500] \
//     [--channel chrome|bundled] [--skip-hidden-tab]
//
// Needs a Vite dev server for this checkout on --base. Start it WITHOUT
// .env.local (a bootstrapped worktree links production credentials):
//   env -i PATH="$PATH" HOME="$(mktemp -d)" npx vite --port 4391 --strictPort
//
// Memory is the physical footprint of the renderer process that hosts the page and
// its worker, sampled every 40 ms, minus the same process before the worker
// starts. It counts everything the model costs: the fetched file, the copy in
// the WASM heap, the parsed session and the activations. Nothing is excluded
// for being "mapped". The WASM heap size is recorded beside it because that
// heap only ever grows.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';

const execFileP = promisify(execFile);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
}

const LABEL = arg('label', 'run');
const OUT_DIR = resolve(arg('out', join(repoRoot, '.cache/ml-bench/results')));
const BASE = arg('base', 'http://127.0.0.1:4391');
const BASE_ORIGIN = new URL(BASE).origin;
const MODELS = arg('models', 'embeddings,sentiment,ner,summarization-beta,summarization').split(',').filter(Boolean);
const LIMIT = Number(arg('limit', '500'));
const HEADLINES = JSON.parse(readFileSync(resolve(arg('headlines', join(repoRoot, 'e2e/fixtures/ml-bench-headlines.json'))), 'utf8')).slice(0, LIMIT);
const PROFILE_ROOT = join(repoRoot, '.cache/ml-bench/profiles');
const CHANNEL = arg('channel', 'chrome');
const SAMPLE_MS = 40;

mkdirSync(OUT_DIR, { recursive: true });

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mb = (bytes) => Math.round((bytes / 1048576) * 10) / 10;

// Same prompt the dashboard builds for a headline brief (summarization.ts).
function summaryPrompts(headlines) {
  const prompts = [];
  for (let i = 0; i + 5 <= headlines.length; i += 5) {
    const combined = headlines.slice(i, i + 5).map((h) => h.slice(0, 80)).join('. ');
    prompts.push(`Summarize the most important headline in 2 concise sentences (under 60 words): ${combined}`);
  }
  return prompts;
}

async function rendererPids(profileDir) {
  const { stdout } = await execFileP('ps', ['-axo', 'pid=,command='], { maxBuffer: 16 * 1048576 });
  const pids = stdout.split('\n')
    .filter((line) => line.includes(profileDir) && line.includes('--type=renderer'))
    .map((line) => Number(line.trim().split(/\s+/, 1)[0]));
  if (!pids.length) throw new Error('no renderer process found for the bench profile');
  return pids;
}

// macOS: phys_footprint, the figure Activity Monitor shows. Unlike RSS it keeps
// counting pages the kernel compressed and stops counting pages a process gave
// back. Elsewhere: RSS from ps.
const FOOTPRINT_PY = `
import ctypes, sys, threading, time
lib = ctypes.CDLL('/usr/lib/libproc.dylib')
pids = [int(p) for p in sys.argv[1:]]
buf = ctypes.create_string_buffer(1024)
def read():
    total = 0
    for pid in pids:
        if lib.proc_pid_rusage(pid, 4, buf) == 0:
            total += int.from_bytes(buf.raw[72:80], 'little')
    return total
state = {'peak': 0}
def loop():
    while True:
        state['peak'] = max(state['peak'], read())
        time.sleep(${SAMPLE_MS / 1000})
threading.Thread(target=loop, daemon=True).start()
for line in sys.stdin:
    cmd = line.strip()
    if cmd == 'reset':
        state['peak'] = read()
    print(state['peak'], read(), flush=True)
`;

async function openMeter(profileDir) {
  const pids = await rendererPids(profileDir);
  if (process.platform !== 'darwin') {
    const now = async () => {
      const { stdout } = await execFileP('ps', ['-o', 'rss=', '-p', pids.join(',')]);
      return stdout.split('\n').reduce((n, l) => n + (Number(l.trim()) || 0), 0) * 1024;
    };
    let peak = 0;
    let open = true;
    const loop = (async () => { while (open) { peak = Math.max(peak, await now().catch(() => 0)); await sleep(SAMPLE_MS); } })();
    return {
      metric: 'rss',
      now,
      reset: async () => { peak = await now(); },
      peak: async () => peak,
      close: async () => { open = false; await loop; },
    };
  }
  const child = spawn('python3', ['-I', '-c', FOOTPRINT_PY, ...pids.map(String)], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout });
  const waiting = [];
  lines.on('line', (line) => waiting.shift()?.(line.split(' ').map(Number)));
  const ask = (cmd) => new Promise((done) => { waiting.push(done); child.stdin.write(`${cmd}\n`); });
  return {
    metric: 'phys_footprint',
    now: async () => (await ask('read'))[1],
    reset: async () => { await ask('reset'); },
    peak: async () => (await ask('read'))[0],
    close: async () => { child.stdin.end(); },
  };
}

async function routeNetwork(context) {
  const modelFiles = [];
  await context.route((url) => url.origin !== BASE_ORIGIN, async (route) => {
    const url = route.request().url();
    const wasm = /\/@xenova\/transformers@[^/]+\/dist\/(ort-[\w-]+\.wasm)$/.exec(url);
    if (wasm) {
      return route.fulfill({
        path: join(repoRoot, 'node_modules/@xenova/transformers/dist', wasm[1]),
        contentType: 'application/wasm',
        headers: { 'access-control-allow-origin': '*' },
      });
    }
    // Model files come straight from the Hugging Face hub, as they do for a
    // user. (Fulfilling a 100 MB body through the DevTools protocol kills the
    // browser.) Each weight file's commit and sha256 are recorded from the hub.
    const host = new URL(url).hostname;
    if (host !== 'huggingface.co' && !host.endsWith('.huggingface.co') && !host.endsWith('.hf.co')) return route.abort();
    if (host === 'huggingface.co' && url.endsWith('.onnx') && !modelFiles.some((f) => f.url === url)) {
      modelFiles.push({ url, file: url.split('/resolve/main/')[1] });
    }
    return route.continue();
  });
  return modelFiles;
}

// Runs in the worker before the runtime instantiates, so the WASM heap can be
// read at any point afterwards.
const WASM_HOOK = () => {
  if (globalThis.__wasmMems) return;
  const mems = (globalThis.__wasmMems = []);
  const note = (m) => { if (m instanceof WebAssembly.Memory && !mems.includes(m)) mems.push(m); };
  const scan = (result, imports) => {
    for (const mod of Object.values(imports ?? {})) for (const v of Object.values(mod ?? {})) note(v);
    const instance = result?.instance ?? result;
    for (const v of Object.values(instance?.exports ?? {})) note(v);
    return result;
  };
  for (const name of ['instantiate', 'instantiateStreaming']) {
    const original = WebAssembly[name];
    WebAssembly[name] = function patched(source, imports) {
      return original.call(this, source, imports).then((r) => scan(r, imports));
    };
  }
};

async function runModel(modelId, pass) {
  const profileDir = join(PROFILE_ROOT, `${LABEL}-${modelId}`);
  if (pass === 'cold') rmSync(profileDir, { recursive: true, force: true });
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    channel: CHANNEL === 'bundled' ? undefined : CHANNEL,
    args: ['--js-flags=--expose-gc'],
  });
  let meter;
  try {
    browserVersion = context.browser()?.version() ?? CHANNEL;
    const modelFiles = await routeNetwork(context);
    const page = context.pages()[0] ?? await context.newPage();
    const workers = [];
    if (process.env.ML_BENCH_DEBUG) {
      page.on('crash', () => console.error('[bench] page crashed'));
      page.on('console', (m) => console.error('[page]', m.text().slice(0, 300)));
      page.on('pageerror', (e) => console.error('[pageerror]', e.message));
      context.on('close', () => console.error('[bench] context closed'));
    }
    page.on('worker', (worker) => { workers.push(worker); worker.evaluate(WASM_HOOK).catch(() => {}); });
    await page.goto(`${BASE}/tests/runtime-harness.html`);

    const liveWorker = () => workers.filter((w) => !w.__closed).at(-1);
    page.on('worker', (worker) => worker.on('close', () => { worker.__closed = true; }));
    const wasmBytes = async () => {
      const worker = liveWorker();
      if (!worker) return 0;
      return worker.evaluate(() => (globalThis.__wasmMems ?? []).reduce((n, m) => n + m.buffer.byteLength, 0)).catch(() => 0);
    };
    const settle = async () => {
      for (let i = 0; i < 3; i += 1) {
        await liveWorker()?.evaluate(() => globalThis.gc?.()).catch(() => {});
        await page.evaluate(() => globalThis.gc?.());
        await sleep(700);
      }
      return meter.now();
    };

    await sleep(1500);
    meter = await openMeter(profileDir);
    const pageOnly = await settle();
    await page.evaluate(async () => {
      const { initI18n } = await import('/src/services/i18n.ts');
      await initI18n();
      const { mlWorker } = await import('/src/services/ml-worker.ts');
      if (!await mlWorker.init()) throw new Error('ML worker not supported in this browser');
    });
    const workerIdle = await settle();

    await meter.reset();
    const loadMs = await page.evaluate(async (id) => {
      const { mlWorker } = await import('/src/services/ml-worker.ts');
      const t0 = performance.now();
      if (!await mlWorker.loadModel(id)) throw new Error(`model ${id} did not load`);
      return performance.now() - t0;
    }, modelId);
    const loadPeak = await meter.peak();
    const wasmAfterLoad = await wasmBytes();
    const afterLoad = await settle();

    const result = {
      model: modelId,
      pass,
      label: LABEL,
      modelFiles,
      fileBytes: 0,
      loadMs: Math.round(loadMs),
      metric: meter.metric,
      rss: { pageOnly, workerIdle, loadPeak, afterLoad },
      wasm: { afterLoad: wasmAfterLoad },
    };
    if (pass === 'cold') {
      for (const f of modelFiles) {
        const head = await fetch(f.url, { method: 'HEAD', redirect: 'manual', headers: { 'User-Agent': 'ml-worker-memory-bench' } });
        f.bytes = Number(head.headers.get('x-linked-size') ?? head.headers.get('content-length') ?? 0);
        f.sha256 = (head.headers.get('x-linked-etag') ?? head.headers.get('etag') ?? '').replaceAll('"', '');
        f.commit = head.headers.get('x-repo-commit') ?? '';
      }
      result.fileBytes = modelFiles.reduce((n, f) => n + f.bytes, 0);
      return result;
    }

    const inputs = modelId.startsWith('summarization') ? summaryPrompts(HEADLINES) : HEADLINES;
    await meter.reset();
    const inference = await page.evaluate(async ({ id, texts }) => {
      const { mlWorker } = await import('/src/services/ml-worker.ts');
      const outputs = [];
      const warm = [];
      const call = async (batch) => {
        if (id === 'embeddings') return mlWorker.embedTexts(batch);
        if (id === 'sentiment') return mlWorker.classifySentiment(batch);
        if (id === 'ner') return mlWorker.extractEntities(batch);
        return mlWorker.summarize(batch, id);
      };
      const size = id.startsWith('summarization') ? 1 : 20;
      const t0 = performance.now();
      for (let i = 0; i < texts.length; i += size) {
        const t1 = performance.now();
        outputs.push(...await call(texts.slice(i, i + size)));
        if (i > 0) warm.push(performance.now() - t1);
      }
      warm.sort((a, b) => a - b);
      return { outputs, totalMs: performance.now() - t0, medianBatchMs: warm[Math.floor(warm.length / 2)] ?? 0, batchSize: size };
    }, { id: modelId, texts: inputs });
    result.rss.inferencePeak = await meter.peak();
    result.wasm.afterInference = await wasmBytes();
    result.rss.afterInference = await settle();

    await page.evaluate(async (id) => {
      const { mlWorker } = await import('/src/services/ml-worker.ts');
      await mlWorker.unloadModel(id);
    }, modelId);
    result.rss.afterUnload = await settle();
    result.wasm.afterUnload = await wasmBytes();

    result.inputs = inputs.length;
    result.inferenceMs = Math.round(inference.totalMs);
    result.medianBatchMs = Math.round(inference.medianBatchMs * 10) / 10;
    result.batchSize = inference.batchSize;
    result.outputsSha256 = sha256(JSON.stringify(inference.outputs));
    writeFileSync(join(OUT_DIR, `${LABEL}-${modelId}-outputs.json`), JSON.stringify(inference.outputs));
    return result;
  } finally {
    await meter?.close();
    await context.close().catch(() => {});
  }
}

function summarize(cold, warm) {
  const base = warm.rss.workerIdle;
  const delta = (v) => mb(Math.max(0, v - base));
  return {
    model: warm.model,
    metric: warm.metric,
    fileMB: mb(cold.fileBytes),
    coldLoadPeakMB: mb(Math.max(0, cold.rss.loadPeak - cold.rss.workerIdle)),
    loadPeakMB: delta(warm.rss.loadPeak),
    afterLoadMB: delta(warm.rss.afterLoad),
    inferencePeakMB: delta(warm.rss.inferencePeak),
    afterInferenceMB: delta(warm.rss.afterInference),
    afterUnloadMB: delta(warm.rss.afterUnload),
    wasmHeapMB: mb(warm.wasm.afterInference),
    wasmHeapAfterUnloadMB: mb(warm.wasm.afterUnload),
    loadMs: warm.loadMs,
    medianBatchMs: warm.medianBatchMs,
    outputsSha256: warm.outputsSha256,
  };
}

// What a real tab does: embeddings stay loaded, sentiment and entity models
// load on first use, and hiding the tab unloads the optional ones.
async function runHiddenTab() {
  const profileDir = join(PROFILE_ROOT, `${LABEL}-hidden-tab`);
  rmSync(profileDir, { recursive: true, force: true });
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    channel: CHANNEL === 'bundled' ? undefined : CHANNEL,
    args: ['--js-flags=--expose-gc'],
  });
  let meter;
  try {
    await routeNetwork(context);
    const page = context.pages()[0] ?? await context.newPage();
    const workers = [];
    page.on('worker', (worker) => { workers.push(worker); worker.on('close', () => { worker.__closed = true; }); });
    await page.goto(`${BASE}/tests/runtime-harness.html`);
    await sleep(1500);
    meter = await openMeter(profileDir);
    const settle = async () => {
      for (let i = 0; i < 3; i += 1) {
        await workers.filter((w) => !w.__closed).at(-1)?.evaluate(() => globalThis.gc?.()).catch(() => {});
        await page.evaluate(() => globalThis.gc?.());
        await sleep(700);
      }
      return meter.now();
    };
    await page.evaluate(async () => {
      const { initI18n } = await import('/src/services/i18n.ts');
      await initI18n();
      const { mlWorker } = await import('/src/services/ml-worker.ts');
      if (!await mlWorker.init()) throw new Error('ML worker not supported in this browser');
    });
    const workerIdle = await settle();
    const texts = HEADLINES.slice(0, 100);
    const use = (texts) => page.evaluate(async (texts) => {
      const { mlWorker } = await import('/src/services/ml-worker.ts');
      await mlWorker.loadModel('embeddings');
      const out = [];
      for (let i = 0; i < texts.length; i += 20) {
        const batch = texts.slice(i, i + 20);
        out.push(await mlWorker.embedTexts(batch), await mlWorker.classifySentiment(batch), await mlWorker.extractEntities(batch));
      }
      return out;
    }, texts);
    const before = await use(texts);
    const inUse = await settle();
    // Callers branch on these two without awaiting, so a gap here would send
    // them down their no-ML path. Read in the same task the unload resolves in.
    const gates = await page.evaluate(async () => {
      const { mlWorker } = await import('/src/services/ml-worker.ts');
      await mlWorker.unloadOptionalModels();
      const available = mlWorker.isAvailable && mlWorker.isModelLoaded('embeddings');
      const t = performance.now();
      await mlWorker.embedTexts(['first request after the unload']);
      return { available, firstEmbedMs: Math.round(performance.now() - t) };
    });
    const hidden = await settle();
    const t1 = Date.now();
    const after = await use(texts);
    const resumeMs = Date.now() - t1;
    return {
      scenario: 'hidden-tab',
      metric: meter.metric,
      inUseMB: mb(inUse - workerIdle),
      hiddenMB: mb(hidden - workerIdle),
      availableRightAfterUnload: gates.available,
      firstEmbedAfterUnloadMs: gates.firstEmbedMs,
      resumeMs,
      sameOutputsAfterResume: JSON.stringify(before) === JSON.stringify(after),
      outputsSha256: sha256(JSON.stringify(before)),
    };
  } finally {
    await meter?.close();
    await context.close().catch(() => {});
  }
}

const rows = [];
let browserVersion = '';
for (const modelId of MODELS) {
  console.error(`[bench] ${LABEL} ${modelId}: cold load`);
  const cold = await runModel(modelId, 'cold');
  console.error(`[bench] ${LABEL} ${modelId}: warm load + ${HEADLINES.length} headlines`);
  const warm = await runModel(modelId, 'warm');
  writeFileSync(join(OUT_DIR, `${LABEL}-${modelId}.json`), JSON.stringify({ cold, warm }, null, 2));
  rows.push(summarize(cold, warm));
  console.error(JSON.stringify(rows.at(-1)));
}
const skipHiddenTab = process.argv.includes('--skip-hidden-tab');
if (!skipHiddenTab) console.error(`[bench] ${LABEL} hidden tab`);
const hiddenTab = skipHiddenTab ? null : await runHiddenTab();
if (hiddenTab) console.error(JSON.stringify(hiddenTab));
writeFileSync(join(OUT_DIR, `${LABEL}-summary.json`), JSON.stringify({ label: LABEL, headlines: HEADLINES.length, browser: browserVersion, rows, hiddenTab }, null, 2));
console.table(rows.map(({ outputsSha256, ...r }) => ({ ...r, outputs: outputsSha256.slice(0, 12) })));
