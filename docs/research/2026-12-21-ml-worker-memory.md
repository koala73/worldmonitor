# In-browser ML worker memory: baseline, fix and floor (2026-12-21)

Question: can the in-browser models (`src/config/ml-config.ts`) use 10x less memory with no change to any output?

Answer: no for a model that stays loaded. For a model that was unloaded, memory used to stay where it was and now drops 5x to 21x per model. A hidden tab goes from 413 MB to 128 MB, 3.2x.

## Method

`node e2e/ml-worker-memory-bench.mjs --label <name> --out <dir>` against a Vite dev server for the checkout.

- Google Chrome 159, headless, macOS arm64, one fresh browser process per model.
- Each model loads through `mlWorker`, the path the dashboard uses.
- Memory is the renderer process's physical footprint, sampled every 40 ms, minus the same process with the worker started and no model loaded. It counts the fetched file, the copy in the WASM heap, the parsed session and the activations.
- Inputs: the 500 headlines in `e2e/fixtures/ml-bench-headlines.json`, collected from public news feeds on 2026-12-21. Summaries use the dashboard's headline-brief prompt over groups of five headlines, so 100 prompts per summary model.
- Outputs are written to disk and compared byte for byte between runs.

## Baseline (origin/main at d29db654bc)

| Model | Weights | Cold load peak | Warm load peak | Loaded | Inference peak | After unload | WASM heap |
|---|---|---|---|---|---|---|---|
| embeddings | 21.9 MB | 156 MB | 138 MB | 112 MB | 146 MB | 126 MB | 73.7 MB |
| sentiment | 64.5 MB | 265 MB | 367 MB | 211 MB | 214 MB | 209 MB | 179.5 MB |
| ner | 103.9 MB | 388 MB | 477 MB | 309 MB | 328 MB | 303 MB | 277.6 MB |
| summarization-beta | 90.7 MB | 358 MB | 442 MB | 269 MB | 459 MB | 294 MB | 225.2 MB |
| summarization | 262.5 MB | 849 MB | 925 MB | 585 MB | 827 MB | 608 MB | 598.4 MB |

Load peaks are not repeatable: sentiment's cold load peak was 431 MB in one run and 265 MB in another on the same code, because the peak depends on when the browser collects the fetched file. The loaded, after-unload and heap columns repeat within a few MB for the three single-file models. The two summary models create an encoder and a decoder session at the same time, and summarization-beta's heap lands on either 225.2 MB or 191.9 MB depending on which allocates first (seen in four runs of unchanged inference code: 225.2, 191.9, 225.2, 191.9), with the loaded figure moving with it (269, 232, 271, 233 MB).

A loaded model costs 2.2x to 5.1x its weight file. The WASM heap alone is 2.3x to 3.4x: while a session is created the heap holds the file, the parsed model and the final tensors at once, and a WASM heap never shrinks.

Hidden tab (embeddings, sentiment and ner in use, then `unloadOptionalModels()`): 416 MB in use, 413 MB after the unload.

## Fix: replace the worker after an unload

`MLWorkerManager` now ends the worker and starts a new one when the weights unloaded from it are at least as large as the weights still wanted. The new worker reloads the wanted models from the browser cache.

Rules the swap follows:

- It waits until no request is in flight, including a request the host timed out and the worker has not yet answered.
- It waits until earlier worker crashes are forgiven, so a replacement that fails to start has the full retry budget.
- If the replacement fails, the manager retries on its own. While the first replacement starts, `isAvailable` and `isModelLoaded()` keep answering for the models being reloaded. Once it has failed they report the worker as unavailable, so clustering, briefs and summaries use their fallback instead of waiting. RSS headlines have no fallback, so `canStoreHeadlines` stays true and a batch is held for the retry.
- A headline ingest or search that was waiting is dropped if Headline Memory is turned off in the meantime. A search that was already running returns nothing.

| Model | After unload, before | After unload, after |
|---|---|---|
| embeddings | 126 MB | 20 MB |
| sentiment | 209 MB | 17 MB |
| ner | 303 MB | 14 MB |
| summarization-beta | 294 MB | 57 MB |
| summarization | 608 MB | 55 MB |

Hidden tab: 411 to 413 MB before (three runs), 124 to 129 MB after (eleven runs across the commits of this change). Outputs were identical in every run.

Using all three models again after the unload took 6990 ms before and 6994 to 7136 ms after in the first session. In a later session, with the machine under heavy load from other work (load average 18, batch times up to twice as slow), it took 7013 and 9535 ms before and 9219 and 13201 ms after. That session cannot show whether the swap adds to the time to resume.

A third session alternated the two versions on the same machine with 20 headlines (one-minute load average 5 to 8 at the start of each run): 1899, 2139 and 4012 ms before, 2133 and 2967 ms after. The ranges overlap, and there are too few runs to rule out a small slowdown. A model that was swapped out still has to be loaded again in both versions; what the swap adds is starting a worker and reloading embeddings, which happens at the unload and not at the resume.

Cost: the first embeddings request after the unload waits for the new worker and a reload of embeddings from the browser cache, 236 to 292 ms in the first session and 390 and 425 ms under load. `isAvailable` and `isModelLoaded('embeddings')` stay true through the swap, so callers that branch on them without awaiting take the same path as before.

What remains after an unload (14 to 57 MB) is the new worker and memory Chrome had not yet returned when the reading was taken.

Outputs: all five output files are byte-identical between the baseline run and the run with the fix (500 embeddings, 500 sentiment results, 500 entity lists, 100 + 100 summaries). The embeddings file was also identical across three baseline runs.

Median warm batch time, before and after: embeddings 121 and 110 ms, sentiment 428 and 399 ms, ner 910 and 839 ms, summarization-beta 366 and 239 ms, summarization 674 and 629 ms. The fix does not touch inference. Two more runs of summarization-beta with the fix gave 270 and 239 ms, so its 366 ms baseline reading is the outlier; the machine was not otherwise idle during the baseline run.

## Why a loaded model cannot reach 10x

- A tenth of every warm load peak is smaller than that model's weight file: 14 MB against 21.9 MB for embeddings, 37 against 64.5 for sentiment, 48 against 103.9 for ner, 44 against 90.7 for summarization-beta, 93 against 262.5 for summarization.
- The weights are already 8-bit (`quantized: true` is the library default in `@xenova/transformers` 2.17.2).
- From reading the code, not from a measurement: the library creates a session with `InferenceSession.create(buffer)` and passes no session options, and the runtime it bundles (onnxruntime-web 1.14.0) copies the whole buffer into the heap before parsing it.

The first two points prove 10x is out of reach. They do not prove the loaded figures above are the lowest possible on this runtime; see Not tested.

## Newer runtime, tested and rejected

`@huggingface/transformers` 4.3.2 with onnxruntime-web 1.31.0-dev, same weight file (`Xenova/all-MiniLM-L6-v2`, `dtype: 'q8'`, WASM, one thread), same 500 headlines:

| | Current | Newer runtime |
|---|---|---|
| Warm load peak | 138 MB | 230 MB |
| Loaded | 112 MB | 144 MB |
| WASM heap | 73.7 MB | 78.3 MB |
| Median batch | 121 ms | 177 ms |

All 500 embeddings differ (lowest cosine against the current output 0.9913). The ten nearest neighbours change for 301 of 500 headlines. It uses more memory and changes outputs, so it was not pursued for the other models.

## Not tested

- Session options on the current runtime (memory arena off, memory pattern off, lower graph optimization). The library does not pass them through, so trying them means patching how it creates sessions. They could lower the loaded figure; graph optimization changes could also change outputs.
- Loading weights as external data, which would keep them out of the heap's load-time copies. It needs the newer runtime, which already changes outputs, and model files hosted in a different layout.
- Lower-precision weight files and WebGPU. Both mean different arithmetic on the newer runtime.
- Firefox and Safari. The benchmark drives Chrome only; off macOS it falls back to RSS.
