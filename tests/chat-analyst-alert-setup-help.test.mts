import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildActionEvents } from '../server/worldmonitor/intelligence/v1/chat-analyst-actions.ts';
import {
  buildProductHelpContext,
  detectProductHelpTopic,
  isAlertSetupRequest,
} from '../server/worldmonitor/intelligence/v1/chat-analyst-product-help.ts';
import {
  FREE_ALERT_MAX_COUNTRIES,
  PAID_ALERT_MAX_COUNTRIES,
} from '../shared/alert-capabilities.ts';

// #12019: "How do I set up an alert for anything about Taiwan?" never reached
// product help, so the analyst told a Pro user Taiwan could not be tracked.

const ALERT_SETUP_QUESTIONS = [
  'How do I set up an alert for anything about Taiwan?',
  'How can I create an alert for Iran?',
  'Can I add a Taiwan alert?',
  'Set up an alert for Red Sea shipping',
  'Please create a price alert for gold',
  'I want to get alerts about Venezuela',
  'How do I receive notifications about earthquakes in Japan?',
  'Alert me if China moves on Taiwan',
  'Can you notify me when the Strait of Hormuz closes?',
  'How do I get notified about new sanctions on Russia?',
  'Is there a way to be alerted about coups in West Africa?',
  'Configure alerts for Lebanon',
  'We need to turn on notifications for Sudan',
  'Can you set up an alert for Taiwan?',
  'Could you create an alert for Iran?',
  'Would you please add an alert for the Red Sea?',
  "I'd like to get notified about Iran",
  'I would like to set up alerts for Taiwan',
  'Help me set up a chokepoint alert',
  'Turn on alerts for Taiwan',
  'How to set up an alert for Iran?',
  'Help me figure out how to set up alerts for Taiwan',
  'Can you notify me about Iran?',
  'Please alert me when Sudan escalates',
  'I want to set up alerts. Alert me about Iran',
  'Can you notify us when the Strait of Hormuz closes?',
  'Can I get alerts for Taiwan?',
  'Should I enable notifications for Lebanon?',
  'May I receive alerts for Taiwan?',
  'Please notify us.',
];

const NOT_ALERT_SETUP = [
  'What should I watch for in Taiwan this week?',
  'Did Israel get an alert before the strike?',
  'Did the Home Front Command set up missile alerts in Haifa?',
  'Why did Japan issue a tsunami alert?',
  'What does a red alert in Tel Aviv mean?',
  'Is the Red Sea alert level rising?',
  'Summarize the latest Taiwan news',
  'Will Congress be notified before the strike?',
  'Did the US create a missile alert system for Guam?',
  'Will Iran notify US forces before it fires?',
  'Tell me whether Israelis get alerts before strikes',
  'Turn on the Weather Alerts layer',
  'Enable the Canada Alerts overlay',
  'Add the Security Alerts panel',
  'Can we confirm whether Israel did get an alert before the strike?',
  'I think Japan will get an alert before the strike?',
  'We saw that residents get alerts minutes before impact',
  'Turn on the Weather Alerts and Fires layers',
  'Enable the Weather Alerts, Fires and Earthquakes layers',
  'Can you add Weather Alerts to the map?',
  'Enable the Weather Alerts, Fires, and Earthquakes layers',
  'Did the embassy notify me about Iran?',
  'Why did nobody alert me before the strike?',
  'Would I get an alert before a missile strike in Tel Aviv?',
  'Do we get alerts before rocket fire in Haifa?',
  'Should I notify US officials about the missile threat?',
  'Can you alert US forces in the Gulf?',
];

function summarize(query: string): string[] {
  return buildActionEvents(query).map((action) =>
    action.type === 'open_settings' ? `open_settings:${action.section ?? ''}` : action.type);
}

describe('#12019 — alert setup questions get product help and the Notifications button', () => {
  it('routes alert-setup phrasings to settings product help', () => {
    const missed = ALERT_SETUP_QUESTIONS.filter((q) => detectProductHelpTopic(q) !== 'settings');
    assert.deepEqual(missed, []);
  });

  it('leaves questions about alerts in the news to analysis', () => {
    const routed = NOT_ALERT_SETUP.filter((q) => detectProductHelpTopic(q) === 'settings');
    assert.deepEqual(routed, []);
  });

  it('offers the Notifications settings button for alert-setup phrasings, even as a question', () => {
    const wrong = ALERT_SETUP_QUESTIONS
      .map((q) => [q, summarize(q)] as const)
      .filter(([, actions]) => !actions.includes('open_settings:notifications'));
    assert.deepEqual(wrong, []);
    const action = buildActionEvents('How do I set up an alert for anything about Taiwan?')
      .find((a) => a.type === 'open_settings');
    assert.equal(action?.label, 'Open Notification settings');
  });

  it('offers no settings button for questions about alerts in the news', () => {
    const wrong = NOT_ALERT_SETUP
      .map((q) => [q, summarize(q)] as const)
      .filter(([, actions]) => actions.some((a) => a.startsWith('open_settings')));
    assert.deepEqual(wrong, []);
  });

  it('emits one Notifications button when the message also names notification settings', () => {
    assert.deepEqual(summarize('Open notification settings and alert me about Taiwan'), ['open_settings:notifications']);
  });

  it('keeps a how-to question about opening settings in its own sentence to the reply', () => {
    assert.deepEqual(summarize('How do I open notification settings?'), []);
  });

  it('matches a long run of list words in linear time (ReDoS)', () => {
    // A 500-character question is the route's cap. Before the fix, the layer
    // check backtracked exponentially: 219 characters took 0.4 s and each two
    // more items multiplied it by about 2.6.
    for (const query of [
      `set up an alert${' and x'.repeat(80)}`,
      `set up an alert${' or the x y'.repeat(44)}`,
      `Turn on the Weather Alerts${', x'.repeat(150)}`,
      `set up an alert${', and x'.repeat(70)}`,
    ]) {
      const started = performance.now();
      isAlertSetupRequest(query.slice(0, 500));
      const elapsed = performance.now() - started;
      assert.ok(elapsed < 50, `${query.slice(0, 40)}… took ${elapsed.toFixed(0)} ms`);
    }
  });

  it('gives the settings guide the alert scopes, plan caps and the missing keyword alerts', () => {
    const guide = buildProductHelpContext('settings');
    assert.match(guide, /Settings -> Notifications/);
    assert.match(guide, /countr/i);
    assert.match(guide, /chokepoint/i);
    assert.match(guide, /Taiwan Strait/);
    assert.match(guide, /watchlist/i);
    assert.match(guide, /watched sites?/i);
    assert.match(guide, /reservoir/i);
    assert.match(guide, new RegExp(`up to ${PAID_ALERT_MAX_COUNTRIES} countries`));
    assert.match(guide, new RegExp(`up to ${FREE_ALERT_MAX_COUNTRIES} countries`));
    assert.match(guide, /keyword[^.]*not available yet/i);
    assert.match(guide, /Slack/);
    assert.match(guide, /browser push/);
  });

  it('says watched-site and reservoir alerts arrive in real time at their own severity', () => {
    const guide = buildProductHelpContext('settings');
    assert.match(guide, /real time \(Critical events only[^)]*watched-site and reservoir alerts/i);
    assert.match(guide, /real time \(Critical events only[^)]*air traffic recover/i);
  });

  it('says confirmed imagery-change alerts are held, and keeps imaging-window alerts available', () => {
    const guide = buildProductHelpContext('settings');
    assert.match(guide, /imagery-change alerts[^.]*held/i);
    assert.match(guide, /satellite imaging windows? (?:at|for) your watched sites/i);
    assert.doesNotMatch(guide, /imaging windows and confirmed imagery changes/i);
  });
});
