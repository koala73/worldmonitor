import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const modalSrc = readFileSync(resolve(root, 'src/components/SearchModal.ts'), 'utf8');
const stylesSrc = readFileSync(resolve(root, 'src/styles/main.css'), 'utf8');

function extractMethod(signature: string): string {
  const start = modalSrc.indexOf(signature);
  assert.ok(start >= 0, `SearchModal must contain ${signature}`);
  const braceStart = modalSrc.indexOf('{', start);
  let depth = 0;
  for (let i = braceStart; i < modalSrc.length; i++) {
    if (modalSrc[i] === '{') depth++;
    if (modalSrc[i] === '}' && --depth === 0) {
      return modalSrc.slice(start, i + 1).replace(/^(public|private)\s+/, '');
    }
  }
  throw new Error(`Could not find the end of ${signature}`);
}

// SearchModal cannot be imported under node:test because its alias graph reads
// Vite-only globals. Compile its actual lifecycle methods into a minimal DOM
// harness instead, so this covers observable scheduling and cancellation rather
// than the formatting of its source.
const harnessSource = `
  class SearchModalHarness {
    constructor() {
      this.closeTimeoutId = null;
      this.mobileInitialPopulationGeneration = 0;
      this.debouncedSearch = { cancel() {} };
      this.viewportHandler = null;
      this.sources = [];
      this.overlay = null;
      this.input = null;
      this.resultsList = null;
      this.chipsContainer = null;
      this.results = [];
      this.commandResults = [];
      this.selectedIndex = 0;
      this.currentFlightCallsign = null;
      this.flightSearchFired = false;
      this.showingAllCommands = false;
      this.lastSearchedQuery = '';
      this.isMobile = true;
      this.scopes = ['all'];
      this.activeScope = 'all';
      this.flightLookups = [];
      this.flightAnswerEl = null;
      this.flightAnswer = null;
      this.flightAnswerGeneration = 0;
      this.humanInteractionCalls = 0;
      this.onHumanInteraction = () => { this.humanInteractionCalls++; };
      this.createModalCalls = 0;
      this.focusCalls = 0;
      this.recentOrEmptyCalls = 0;
      this.chipRenderCalls = 0;
    }

    createModal() {
      this.createModalCalls++;
      this.overlay = {
        classList: { remove() {} },
        remove() {},
      };
      this.input = { value: '', focus: () => { this.focusCalls++; } };
      this.resultsList = {};
      this.chipsContainer = {};
    }

    showRecentOrEmpty() { this.recentOrEmptyCalls++; }
    renderChips() { this.chipRenderCalls++; }

    ${extractMethod('public open(replaceOverlayId?: OverlayId): void {')}
    ${extractMethod("public close(origin: OverlayCloseOrigin = 'control'): void {")}
    ${extractMethod('private closeInternal(origin: OverlayCloseOrigin): void {')}
    ${extractMethod('public closeForProgrammaticSelection(): void {')}
    ${extractMethod('public refreshSearch(): void {')}
    ${extractMethod('private scheduleMobileReveal(overlay: HTMLElement): void {')}
    ${extractMethod('private scheduleMobileInitialPopulation(): void {')}
    ${extractMethod('private handleSearch(): void {')}
    ${extractMethod('private readFlightLookups(rawInput: string): FlightLookup[] {')}
    ${extractMethod('private dropFlightAnswer(): void {')}
    ${extractMethod('private closeFlightAnswer(restoreList = true): void {')}
  }

  return SearchModalHarness;
`;
const harnessJs = ts.transpileModule(harnessSource, {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None },
}).outputText;
interface SearchModalHarness {
  open(): void;
  close(): void;
  closeForProgrammaticSelection(): void;
  refreshSearch(): void;
  input: { value: string };
  createModalCalls: number;
  focusCalls: number;
  recentOrEmptyCalls: number;
  chipRenderCalls: number;
  humanInteractionCalls: number;
}
// This suite covers #5158 scheduling, and its harness overlay is a plain object
// with no querySelectorAll, so the real trap cannot run against it. The stub
// below reproduces only the one behavior open() depends on: activate() resolves
// initialFocus and focuses it. tests/focus-trap.test.mts pins that behavior on
// the real utility, so the stub cannot drift from it unnoticed.
const Harness = new Function('isMobileDevice', 'overlayHistory', 'createFocusTrap', harnessJs)(
  () => true,
  { open() {}, replace() {}, close() {} },
  (
    _container: HTMLElement,
    options: { initialFocus?: HTMLElement | null | (() => HTMLElement | null) } = {},
  ) => ({
    activate() {
      const initialFocus =
        typeof options.initialFocus === 'function' ? options.initialFocus() : options.initialFocus;
      initialFocus?.focus();
    },
    deactivate() {},
  }),
) as new () => SearchModalHarness;

function withAnimationFrames(run: (frames: FrameRequestCallback[]) => void): void {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
  const frames: FrameRequestCallback[] = [];
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    configurable: true,
    value: (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    },
  });
  try {
    run(frames);
  } finally {
    if (original) Object.defineProperty(globalThis, 'requestAnimationFrame', original);
    else delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
  }
}

function runNextFrame(frames: FrameRequestCallback[]): void {
  const frame = frames.shift();
  assert.ok(frame, 'expected a scheduled animation frame');
  frame(0);
}

test('programmatic selection closes the mobile palette without claiming human authority', () => {
  withAnimationFrames(() => {
    const modal = new Harness();
    modal.open();
    modal.closeForProgrammaticSelection();
    assert.equal(modal.humanInteractionCalls, 0);

    const humanModal = new Harness();
    humanModal.open();
    humanModal.close();
    assert.equal(humanModal.humanInteractionCalls, 1);
  });
});

test('mobile search renders only its shell in the tap task, then populates after the reveal frame (#5158)', () => {
  withAnimationFrames((frames) => {
    const modal = new Harness();
    modal.open();

    assert.equal(modal.createModalCalls, 1);
    assert.equal(modal.focusCalls, 1);
    assert.equal(modal.recentOrEmptyCalls, 0);
    assert.equal(modal.chipRenderCalls, 0);

    runNextFrame(frames);
    assert.equal(modal.recentOrEmptyCalls, 0, 'the reveal frame must stay free of list work');
    runNextFrame(frames);
    assert.equal(modal.recentOrEmptyCalls, 1);
    assert.equal(modal.chipRenderCalls, 1);
  });
});

test('a typed query or a reopened sheet invalidates stale initial mobile population (#5158)', () => {
  withAnimationFrames((frames) => {
    const modal = new Harness();
    modal.open();
    runNextFrame(frames);
    modal.input.value = 'iran';
    runNextFrame(frames);
    assert.equal(modal.recentOrEmptyCalls, 0, 'initial empty state must not overwrite an early query');
    assert.equal(modal.chipRenderCalls, 0);

    modal.close();
    modal.open();
    modal.close();
    modal.open();

    while (frames.length > 0) runNextFrame(frames);
    assert.equal(modal.recentOrEmptyCalls, 1, 'only the reopened sheet may populate');
    assert.equal(modal.chipRenderCalls, 1);
  });
});

test('a direct refresh before the inner reveal frame owns mobile search results (#5158)', () => {
  withAnimationFrames((frames) => {
    const modal = new Harness();
    modal.open();
    runNextFrame(frames);

    modal.refreshSearch();
    assert.equal(modal.recentOrEmptyCalls, 1, 'the direct refresh renders immediately');
    assert.equal(modal.chipRenderCalls, 1);

    runNextFrame(frames);
    assert.equal(modal.recentOrEmptyCalls, 1, 'stale initial population must not overwrite refreshed results');
    assert.equal(modal.chipRenderCalls, 1);
  });
});

test('a close before the queued reveal frame cannot reopen the outgoing mobile sheet (#5158)', () => {
  withAnimationFrames((frames) => {
    const modal = new Harness() as unknown as SearchModalHarness & {
      overlay: HTMLElement | null;
      scheduleMobileReveal(overlay: HTMLElement): void;
    };
    const classOperations: string[] = [];
    const overlay = {
      classList: {
        add: (name: string) => classOperations.push(`add:${name}`),
        remove: (name: string) => classOperations.push(`remove:${name}`),
      },
      remove() {},
    } as unknown as HTMLElement;
    modal.overlay = overlay;

    modal.scheduleMobileReveal(overlay);
    modal.close();
    runNextFrame(frames);

    assert.deepEqual(classOperations, ['remove:open']);
    modal.open(); // Clears close's removal timer before this test returns.
  });
});

test('mobile search CSS never hides the sheet or input with content-visibility (#5158)', () => {
  assert.doesNotMatch(
    stylesSrc,
    /\.search-overlay\.search-mobile[^{}]*(?:\.search-sheet|\.search-input)[^{}]*\{[^}]*content-visibility\s*:\s*hidden/i,
  );
});

test('responsive search caps do not mutate the open session history mode', () => {
  const searchMethod = extractMethod('public search(rawInput: string, scope: SearchScope = this.activeScope, options?: SearchQueryOptions): SearchIndexQueryResult {');
  assert.match(searchMethod, /const currentViewportIsMobile = isMobileDevice\(\);/);
  assert.match(searchMethod, /isMobile: currentViewportIsMobile/);
  assert.doesNotMatch(searchMethod, /this\.isMobile\s*=/);
});
