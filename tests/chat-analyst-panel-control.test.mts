import assert from 'node:assert/strict';
import { after, afterEach, describe, it } from 'node:test';

import { createChatAnalystPanelHarness } from './helpers/chat-analyst-panel-harness.mjs';

const harness = await createChatAnalystPanelHarness();

after(() => {
  harness.cleanup();
});

afterEach(() => {
  const globals = globalThis as typeof globalThis & {
    __wmAppliedAnalystActions?: unknown[];
    __wmAnalystControlTelemetry?: unknown[];
  };
  globals.__wmAppliedAnalystActions = [];
  globals.__wmAnalystControlTelemetry = [];
  globalThis.localStorage?.clear?.();
});

function sseReader(events: unknown[]): ReadableStreamDefaultReader<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n`));
      }
      controller.close();
    },
  }).getReader();
}

async function feedAction(panel: unknown, action: unknown): Promise<HTMLElement> {
  const panelAny = panel as {
    appendStreamingBubble: () => { bubble: HTMLElement; body: HTMLElement };
    readStream: (
      reader: ReadableStreamDefaultReader<Uint8Array>,
      bubble: HTMLElement,
      body: HTMLElement,
      onToken: (text: string) => void,
    ) => Promise<string>;
  };
  const { bubble, body } = panelAny.appendStreamingBubble();
  // Partial text renders on an animation frame, so read the streamed text from
  // the token callback rather than the bubble body.
  let streamed = '';
  const status = await panelAny.readStream(
    sseReader([{ action }, { delta: 'Answer continues.' }, { done: true }]),
    bubble,
    body,
    (text) => { streamed = text; },
  );
  assert.equal(status, 'done');
  assert.equal(streamed, 'Answer continues.', 'text stream should continue after action');
  // Flush microtasks for async dashboard action handlers.
  await Promise.resolve();
  await Promise.resolve();
  return bubble;
}

describe('ChatAnalystPanel — risk-tiered dashboard control', () => {
  it('removes the superfluous dashboard-control opt-in checkbox and pause bar from Options', () => {
    const panel = harness.createPanel();
    const root = panel.getElement();

    assert.equal(root.querySelector('.chat-analyst-control-bar'), null, 'control bar removed');
    assert.equal(root.querySelector('.chat-control-toggle'), null, 'opt-in checkbox removed');
    assert.equal(root.querySelector('.chat-control-pause'), null, 'pause button removed');
    assert.ok(root.querySelector('.chat-analyst-chips'), 'domain focus chips remain in Options');
  });

  it('auto-executes Tier 1 view-state actions by default with inline Undo and telemetry', async () => {
    const globals = globalThis as typeof globalThis & {
      __wmAppliedAnalystActions?: Array<{ action: { type: string } }>;
      __wmAnalystControlTelemetry?: Array<{ actionType: string; status: string; reason?: string; tier?: string }>;
    };
    globals.__wmAppliedAnalystActions = [];
    globals.__wmAnalystControlTelemetry = [];

    let undoCalled = 0;
    const panel = harness.createPanel();
    panel.setDashboardActionHandler((action: { type: string }) => {
      globals.__wmAppliedAnalystActions?.push({ action });
      return {
        ok: true,
        status: 'applied',
        actionType: action.type,
        label: 'Show Europe',
        message: 'Moved the map to eu.',
        targets: [{ target: 'eu', status: 'applied' }],
        undo: () => {
          undoCalled += 1;
          return Promise.resolve('undone');
        },
      };
    });

    const bubble = await feedAction(panel, {
      type: 'set_view',
      label: 'Show Europe',
      view: 'eu',
    });

    assert.equal(globals.__wmAppliedAnalystActions.length, 1);
    assert.equal(globals.__wmAppliedAnalystActions[0]?.action.type, 'set_view');
    assert.ok(bubble.querySelector('.chat-action-chip--applied'), 'applied chip rendered');
    const undoBtn = bubble.querySelector('.chat-action-undo-btn') as HTMLButtonElement | null;
    assert.ok(undoBtn, 'inline Undo button rendered');

    undoBtn.click();
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(undoCalled, 1, 'Undo callback invoked');
    assert.ok(bubble.querySelector('.chat-action-chip--undone'), 'chip transitions to undone state');
    assert.equal(bubble.querySelector('.chat-action-undo-btn'), null, 'Undo button removed after undo');
    assert.deepEqual(globals.__wmAnalystControlTelemetry, [
      { actionType: 'set_view', status: 'applied', tier: 'auto_undo' },
      { actionType: 'set_view', status: 'undone', reason: 'user_undo', tier: 'auto_undo' },
    ]);
  });

  it('keeps a superseded Undo disabled and explains why instead of reverting', async () => {
    const panel = harness.createPanel();
    panel.setDashboardActionHandler((action: { type: string }) => ({
      ok: true,
      status: 'applied',
      actionType: action.type,
      label: 'Show Europe',
      message: 'Moved the map to eu.',
      targets: [{ target: 'eu', status: 'applied' }],
      undo: () => Promise.resolve('superseded'),
    }));

    const bubble = await feedAction(panel, { type: 'set_view', label: 'Show Europe', view: 'eu' });
    const undoBtn = bubble.querySelector('.chat-action-undo-btn') as HTMLButtonElement | null;
    assert.ok(undoBtn);
    undoBtn.click();
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(undoBtn.disabled, true, 'a superseded Undo cannot be retried');
    assert.equal(undoBtn.textContent, 'Can\u2019t undo');
    assert.ok(bubble.querySelector('.chat-action-chip--applied'), 'the chip still reports the original action');
    assert.equal(bubble.querySelector('.chat-action-chip--undone'), null);
  });

  it('upgrades open_panel panel_disabled denial into a 1-click Tier 2 confirm chip instead of dead-ending', async () => {
    const globals = globalThis as typeof globalThis & {
      __wmAppliedAnalystActions?: Array<{ action: { type: string; panelId?: string } }>;
      __wmAnalystControlTelemetry?: Array<{ actionType: string; status: string; reason?: string; tier?: string }>;
    };
    globals.__wmAppliedAnalystActions = [];
    globals.__wmAnalystControlTelemetry = [];

    let undoDisableCalled = 0;
    const panel = harness.createPanel();
    panel.setDashboardActionHandler((action: { type: string; panelId?: string }) => {
      globals.__wmAppliedAnalystActions?.push({ action });
      if (action.type === 'open_panel') {
        return {
          ok: false,
          status: 'denied',
          actionType: 'open_panel',
          label: 'Open Forecasts',
          reason: 'panel_disabled',
          message: 'Panel is disabled: Forecasts.',
          targets: [{ target: 'forecast', status: 'denied', reason: 'panel_disabled' }],
        };
      }
      return {
        ok: true,
        status: 'applied',
        actionType: 'enable_panel',
        label: 'Enable & open Forecasts',
        message: 'Enabled and opened Forecasts.',
        targets: [{ target: 'forecast', status: 'applied' }],
        undo: () => {
          undoDisableCalled += 1;
          return Promise.resolve('undone');
        },
      };
    });

    const bubble = await feedAction(panel, {
      type: 'open_panel',
      label: 'Open Forecasts',
      panelId: 'forecast',
    });

    // Only open_panel ran automatically; enable_panel waits for user click.
    assert.equal(globals.__wmAppliedAnalystActions.length, 1);
    assert.equal(globals.__wmAppliedAnalystActions[0]?.action.type, 'open_panel');

    const confirmBtn = bubble.querySelector('.chat-action-chip--confirm') as HTMLButtonElement | null;
    assert.ok(confirmBtn, 'confirmable Enable & open chip rendered');
    assert.match(confirmBtn.textContent ?? '', /Enable & open Forecasts/);

    confirmBtn.click();
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(globals.__wmAppliedAnalystActions.length, 2);
    assert.equal(globals.__wmAppliedAnalystActions[1]?.action.type, 'enable_panel');
    assert.equal(globals.__wmAppliedAnalystActions[1]?.action.panelId, 'forecast');
    assert.ok(bubble.querySelector('.chat-action-chip--applied'), 'panel enabled after confirmation');

    const undoBtn = bubble.querySelector('.chat-action-undo-btn') as HTMLButtonElement | null;
    assert.ok(undoBtn, 'Undo offered after confirming panel enablement');
    undoBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(undoDisableCalled, 1);

    assert.deepEqual(globals.__wmAnalystControlTelemetry, [
      { actionType: 'open_panel', status: 'denied', reason: 'panel_disabled', tier: 'auto_undo' },
      { actionType: 'enable_panel', status: 'proposed', reason: 'panel_disabled_recovery', tier: 'confirm' },
      { actionType: 'enable_panel', status: 'confirmed', tier: 'confirm' },
      { actionType: 'enable_panel', status: 'undone', reason: 'user_undo', tier: 'confirm' },
    ]);
  });

  it('never auto-executes Tier 2 persistent mutations (enable_panel, set_layers) until clicked', async () => {
    const globals = globalThis as typeof globalThis & {
      __wmAppliedAnalystActions?: Array<{ action: { type: string } }>;
      __wmAnalystControlTelemetry?: Array<{ actionType: string; status: string; reason?: string; tier?: string }>;
    };
    globals.__wmAppliedAnalystActions = [];
    globals.__wmAnalystControlTelemetry = [];

    const panel = harness.createPanel();
    panel.setDashboardActionHandler((action: { type: string }) => {
      globals.__wmAppliedAnalystActions?.push({ action });
      return {
        ok: true,
        status: 'applied',
        actionType: action.type,
        label: 'Update map layers',
        message: 'Updated map layers.',
        targets: [{ target: 'conflicts', status: 'applied' }],
      };
    });

    const bubble = await feedAction(panel, {
      type: 'set_layers',
      label: 'Enable Conflicts layer',
      layers: { conflicts: true },
    });

    assert.equal(globals.__wmAppliedAnalystActions.length, 0, 'Tier 2 action must not auto-execute');
    const confirmBtn = bubble.querySelector('.chat-action-chip--confirm') as HTMLButtonElement | null;
    assert.ok(confirmBtn, 'Tier 2 confirm chip rendered');

    confirmBtn.click();
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(globals.__wmAppliedAnalystActions.length, 1);
    assert.equal(globals.__wmAppliedAnalystActions[0]?.action.type, 'set_layers');
    assert.deepEqual(globals.__wmAnalystControlTelemetry, [
      { actionType: 'set_layers', status: 'proposed', tier: 'confirm' },
      { actionType: 'set_layers', status: 'confirmed', tier: 'confirm' },
    ]);
  });

  it('renders Tier 3 open_billing as a click-only handoff chip and never auto-opens over streaming text', async () => {
    const globals = globalThis as typeof globalThis & {
      __wmAppliedAnalystActions?: Array<{ action: { type: string } }>;
      __wmAnalystControlTelemetry?: Array<{ actionType: string; status: string; reason?: string; tier?: string }>;
    };
    globals.__wmAppliedAnalystActions = [];
    globals.__wmAnalystControlTelemetry = [];

    const panel = harness.createPanel();
    panel.setDashboardActionHandler((action: { type: string }) => {
      globals.__wmAppliedAnalystActions?.push({ action });
      return {
        ok: true,
        status: 'applied',
        actionType: 'open_billing',
        label: 'Open Account & Plans',
        message: 'Opened Account & Plans.',
        targets: [{ target: 'upgrade', status: 'applied' }],
      };
    });

    const bubble = await feedAction(panel, {
      type: 'open_billing',
      label: 'Open Account & Plans',
      intent: 'upgrade',
    });

    assert.equal(globals.__wmAppliedAnalystActions.length, 0, 'billing handoff must not auto-open');
    const handoffBtn = bubble.querySelector('.chat-action-chip--handoff') as HTMLButtonElement | null;
    assert.ok(handoffBtn, 'handoff button rendered');

    handoffBtn.click();
    handoffBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    handoffBtn.click();
    await Promise.resolve();

    assert.equal(globals.__wmAppliedAnalystActions.length, 1, 'repeat clicks must not reopen the handoff');
    assert.equal(globals.__wmAppliedAnalystActions[0]?.action.type, 'open_billing');
    assert.deepEqual(globals.__wmAnalystControlTelemetry, [
      { actionType: 'open_billing', status: 'proposed', reason: 'upgrade', tier: 'handoff' },
      { actionType: 'open_billing', status: 'applied', tier: 'handoff' },
    ]);
    assert.equal(bubble.querySelector('.chat-action-chip--handoff'), null, 'handoff button replaced after click');
    assert.equal(bubble.querySelector('.chat-action-chip--applied')?.textContent, 'Opened Account & Plans');
  });

  it('renders open_settings as a click-only handoff so Settings never auto-opens over the reply or traps Undo', async () => {
    const globals = globalThis as typeof globalThis & {
      __wmAppliedAnalystActions?: Array<{ action: { type: string; section?: string } }>;
      __wmAnalystControlTelemetry?: Array<{ actionType: string; status: string; reason?: string; tier?: string }>;
    };
    globals.__wmAppliedAnalystActions = [];
    globals.__wmAnalystControlTelemetry = [];

    const panel = harness.createPanel();
    panel.setDashboardActionHandler((action: { type: string; section?: string }) => {
      globals.__wmAppliedAnalystActions?.push({ action });
      return {
        ok: true,
        status: 'applied',
        actionType: 'open_settings',
        label: 'Open Notification settings',
        message: 'Opened notifications settings.',
        targets: [{ target: 'notifications', status: 'applied' }],
        undo: () => Promise.resolve('undone'),
      };
    });

    const bubble = await feedAction(panel, {
      type: 'open_settings',
      label: 'Open Notification settings',
      section: 'notifications',
    });

    assert.equal(globals.__wmAppliedAnalystActions.length, 0, 'open_settings must not auto-open over streaming text');
    const handoffBtn = bubble.querySelector('.chat-action-chip--handoff') as HTMLButtonElement | null;
    assert.ok(handoffBtn, 'settings handoff button rendered');
    assert.match(handoffBtn.textContent ?? '', /Open Notification settings/);

    handoffBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(globals.__wmAppliedAnalystActions.length, 1);
    assert.equal(globals.__wmAppliedAnalystActions[0]?.action.type, 'open_settings');
    assert.equal(bubble.querySelector('.chat-action-undo-btn'), null, 'handoff modal never renders a trapped Undo button');
    assert.equal(bubble.querySelector('.chat-action-chip--applied')?.textContent, 'Opened Notification settings');
    assert.deepEqual(globals.__wmAnalystControlTelemetry, [
      { actionType: 'open_settings', status: 'proposed', tier: 'handoff' },
      { actionType: 'open_settings', status: 'applied', tier: 'handoff' },
    ]);
  });

  it('tracks the suggest-widget handoff once and shows that the widget creator opened', async () => {
    const globals = globalThis as typeof globalThis & {
      __wmAnalystControlTelemetry?: Array<{ actionType: string; status: string; reason?: string; tier?: string }>;
    };
    globals.__wmAnalystControlTelemetry = [];

    const panel = harness.createPanel();
    const opened: unknown[] = [];
    panel.getElement().addEventListener('wm:open-widget-creator', (e: Event) => {
      const detail = (e as CustomEvent<{ initialMessage: string; launch?: Promise<string> }>).detail;
      opened.push(detail.initialMessage);
      detail.launch = Promise.resolve('opened');
    });

    const bubble = await feedAction(panel, {
      type: 'suggest-widget',
      label: 'Create chart widget',
      prefill: 'Gold price chart',
    });
    assert.deepEqual(globals.__wmAnalystControlTelemetry, [
      { actionType: 'suggest-widget', status: 'proposed', tier: 'handoff' },
    ]);

    const handoffBtn = bubble.querySelector('.chat-action-chip--handoff') as HTMLButtonElement | null;
    assert.ok(handoffBtn, 'widget handoff button rendered');
    handoffBtn.click();
    handoffBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.deepEqual(opened, ['Gold price chart']);
    assert.deepEqual(globals.__wmAnalystControlTelemetry, [
      { actionType: 'suggest-widget', status: 'proposed', tier: 'handoff' },
      { actionType: 'suggest-widget', status: 'applied', tier: 'handoff' },
    ]);
    assert.equal(bubble.querySelector('.chat-action-chip--handoff'), null);
    assert.equal(bubble.querySelector('.chat-action-chip--applied')?.textContent, 'Opened the widget creator');
  });

  it('tracks pin_investigation as a confirm action with one terminal status per click', async () => {
    const globals = globalThis as typeof globalThis & {
      __wmAnalystControlTelemetry?: Array<{ actionType: string; status: string; reason?: string; tier?: string }>;
    };
    globals.__wmAnalystControlTelemetry = [];

    const requests: Array<{ onSuccess: () => void; onError: () => void }> = [];
    const win = window as unknown as { dispatchEvent?: (e: Event) => boolean };
    win.dispatchEvent = (e: Event) => {
      if (e.type === 'wm:pin-investigation-request') requests.push((e as CustomEvent).detail);
      return true;
    };
    try {
      const panel = harness.createPanel();
      const bubble = await feedAction(panel, {
        type: 'pin_investigation',
        investigationId: 'inv-1',
        label: 'Pin investigation',
      });
      assert.deepEqual(globals.__wmAnalystControlTelemetry, [
        { actionType: 'pin_investigation', status: 'proposed', tier: 'confirm' },
      ]);

      const pinBtn = bubble.querySelector('.chat-action-chip--confirm') as HTMLButtonElement | null;
      assert.ok(pinBtn);
      pinBtn.click();
      pinBtn.click();
      assert.equal(requests.length, 1, 'a pending pin ignores repeat clicks');
      requests[0]?.onError();
      pinBtn.click();
      assert.equal(requests.length, 2, 'retry after failure sends a new request');
      requests[1]?.onSuccess();

      assert.deepEqual(globals.__wmAnalystControlTelemetry, [
        { actionType: 'pin_investigation', status: 'proposed', tier: 'confirm' },
        { actionType: 'pin_investigation', status: 'denied', reason: 'action_error', tier: 'confirm' },
        { actionType: 'pin_investigation', status: 'confirmed', tier: 'confirm' },
      ]);
      assert.equal(pinBtn.textContent, 'Pinned: inv-1');
      assert.equal(pinBtn.disabled, true);
    } finally {
      delete win.dispatchEvent;
    }
  });

  it('re-enables the pin chip with a skipped status when the account changes mid-request', async () => {
    const globals = globalThis as typeof globalThis & {
      __wmAnalystControlTelemetry?: Array<{ actionType: string; status: string; reason?: string; tier?: string }>;
    };
    globals.__wmAnalystControlTelemetry = [];

    const requests: Array<{ onCancel: () => void }> = [];
    const win = window as unknown as { dispatchEvent?: (e: Event) => boolean };
    win.dispatchEvent = (e: Event) => {
      if (e.type === 'wm:pin-investigation-request') requests.push((e as CustomEvent).detail);
      return true;
    };
    try {
      const panel = harness.createPanel();
      const bubble = await feedAction(panel, {
        type: 'pin_investigation',
        investigationId: 'inv-1',
        label: 'Pin investigation',
      });
      const pinBtn = bubble.querySelector('.chat-action-chip--confirm') as HTMLButtonElement | null;
      assert.ok(pinBtn);
      pinBtn.click();
      requests[0]?.onCancel();

      assert.deepEqual(globals.__wmAnalystControlTelemetry, [
        { actionType: 'pin_investigation', status: 'proposed', tier: 'confirm' },
        { actionType: 'pin_investigation', status: 'skipped', reason: 'account_changed', tier: 'confirm' },
      ]);
      assert.equal(pinBtn.disabled, false);
      assert.equal(pinBtn.textContent, 'Pin investigation →');
    } finally {
      delete win.dispatchEvent;
    }
  });

  it('keeps the widget chip retryable when the widget creator fails to open or is gated', async () => {
    const globals = globalThis as typeof globalThis & {
      __wmAnalystControlTelemetry?: Array<{ actionType: string; status: string; reason?: string; tier?: string }>;
    };
    globals.__wmAnalystControlTelemetry = [];

    const panel = harness.createPanel();
    const outcomes = ['failed', 'gated', 'opened'];
    let launches = 0;
    panel.getElement().addEventListener('wm:open-widget-creator', (e: Event) => {
      launches += 1;
      (e as CustomEvent<{ launch?: Promise<string> }>).detail.launch = Promise.resolve(outcomes.shift() ?? 'opened');
    });

    const bubble = await feedAction(panel, {
      type: 'suggest-widget',
      label: 'Create chart widget',
      prefill: 'Gold price chart',
    });
    const handoffBtn = bubble.querySelector('.chat-action-chip--handoff') as HTMLButtonElement | null;
    assert.ok(handoffBtn);
    handoffBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(handoffBtn.disabled, false);
    assert.equal(handoffBtn.textContent, 'Retry Create chart widget →');
    handoffBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(handoffBtn.disabled, false);
    assert.equal(handoffBtn.textContent, 'Sign in or upgrade →');
    assert.equal(handoffBtn.title, 'Sign in or upgrade to open the widget creator.');
    assert.equal(bubble.querySelector('.chat-action-chip--applied'), null);
    handoffBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(launches, 3);
    assert.deepEqual(globals.__wmAnalystControlTelemetry, [
      { actionType: 'suggest-widget', status: 'proposed', tier: 'handoff' },
      { actionType: 'suggest-widget', status: 'denied', reason: 'action_error', tier: 'handoff' },
      { actionType: 'suggest-widget', status: 'skipped', reason: 'gated', tier: 'handoff' },
      { actionType: 'suggest-widget', status: 'applied', tier: 'handoff' },
    ]);
    assert.equal(bubble.querySelector('.chat-action-chip--applied')?.textContent, 'Opened the widget creator');
  });

  it('tracks panel_not_entitled denials and offers an upgrade handoff chip', async () => {
    const globals = globalThis as typeof globalThis & {
      __wmAnalystControlTelemetry?: Array<{ actionType: string; status: string; reason?: string; tier?: string }>;
    };
    globals.__wmAnalystControlTelemetry = [];

    const panel = harness.createPanel();
    panel.setDashboardActionHandler((action: { type: string; label?: string }) => (action.type === 'open_billing'
      ? {
        ok: true,
        status: 'applied',
        actionType: action.type,
        label: action.label,
        message: 'Opened Account & Plans.',
        targets: [],
      }
      : {
        ok: false,
        status: 'denied',
        actionType: action.type,
        label: 'Open Forecasts',
        reason: 'panel_not_entitled',
        message: 'Panel is not available on this plan: Forecasts.',
        targets: [{ target: action.type, status: 'denied', reason: 'panel_not_entitled' }],
      }));

    const bubble = await feedAction(panel, {
      type: 'open_panel',
      label: 'Open Forecasts',
      panelId: 'forecast',
    });

    assert.ok(bubble.querySelector('.chat-action-chip--denied'), 'denied chip rendered');
    const handoffBtn = bubble.querySelector('.chat-action-chip--handoff') as HTMLButtonElement | null;
    assert.ok(handoffBtn, 'upgrade handoff chip offered on entitlement denial');
    assert.match(handoffBtn.textContent ?? '', /View plans & upgrade/);
    assert.deepEqual(globals.__wmAnalystControlTelemetry, [
      { actionType: 'open_panel', status: 'denied', reason: 'panel_not_entitled', tier: 'auto_undo' },
      { actionType: 'open_billing', status: 'proposed', reason: 'panel_not_entitled_recovery', tier: 'handoff' },
    ]);

    handoffBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(
      bubble.querySelector('.chat-action-chip--applied')?.textContent,
      'Opened Account & Plans',
      'the status names the destination, not the chip label',
    );
  });

  it('recovers cleanly when a confirm action rejects or an Undo callback throws synchronously', async () => {
    const panel = harness.createPanel();
    panel.setDashboardActionHandler((action: { type: string }) => {
      if (action.type === 'enable_panel') {
        return Promise.reject(new Error('enable failed'));
      }
      return {
        ok: true,
        status: 'applied',
        actionType: action.type,
        label: 'Show Europe',
        message: 'Moved map.',
        targets: [],
        undo: () => {
          throw new Error('sync undo failure');
        },
      };
    });

    const confirmBubble = await feedAction(panel, {
      type: 'enable_panel',
      label: 'Enable & open Forecasts',
      panelId: 'forecast',
    });
    const confirmBtn = confirmBubble.querySelector('.chat-action-chip--confirm') as HTMLButtonElement | null;
    assert.ok(confirmBtn);
    confirmBtn.click();
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(confirmBubble.querySelector('.chat-action-chip--denied'), 'rejected confirm renders denied status');

    const undoBubble = await feedAction(panel, {
      type: 'set_view',
      label: 'Show Europe',
      view: 'eu',
    });
    const undoBtn = undoBubble.querySelector('.chat-action-undo-btn') as HTMLButtonElement | null;
    assert.ok(undoBtn);
    undoBtn.click();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(undoBtn.disabled, false, 'synchronous undo throw re-enables the Undo button');
  });
});
