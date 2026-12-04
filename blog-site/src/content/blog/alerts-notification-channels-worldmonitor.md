---
title: "How to Get Telegram or Slack Alerts When a Conflict Escalates"
description: "Create a World Monitor alert rule for the countries you follow and receive critical events in Telegram, Slack, email, or browser push. Setup steps, free vs. Pro ($39.99/month) limits, and what real-time alerts send."
metaTitle: "Telegram and Slack Alerts for Conflicts by Country | World Monitor"
keywords: "telegram conflict alerts, geopolitical alerts app, telegram news alerts, slack conflict alerts, discord intelligence alerts, microsoft teams alerts, alert fatigue quiet hours, intelligence notifications"
audience: "Analysts, ops and security teams, traders, journalists, anyone who can't watch a dashboard all day"
heroImage: "/blog/images/blog/alerts-notification-channels-worldmonitor.jpg"
pubDate: "2026-07-21"
modifiedDate: "2026-12-01"
---

**To get a Telegram message when a conflict escalates in a country you follow, connect Telegram in World Monitor's notification settings, turn on notifications, and add your countries under Country scope.** Telegram, Slack, Discord, Microsoft Teams, and webhooks are included in [Pro](https://www.worldmonitor.app/pro) ($39.99/month or $359.99/year, one named user). A free World Monitor account already includes real-time critical alerts by **email and browser push** for up to **3 followed countries**. Real-time delivery uses critical severity (with event-specific exceptions below for enabled Pro watched-site/reservoir alerts and aviation recovery notices); High and All sensitivity levels arrive in a scheduled digest instead.

Setup takes four steps:

1. Open **Settings → Notifications** in the dashboard while signed in and choose **Connect** next to Telegram (or **Add to Slack** for Slack).
2. Follow the generated pairing link or command and complete the bot's confirmation step. Opening the bot alone does not finish pairing.
3. Choose **Real-time (immediate)** (critical events) or a Pro digest cadence, switch **Enable notifications** on, and add the countries you follow under **Country scope**. You can also turn on opt-in alerts for **Chokepoint disruption alerts**, **Watchlist story alerts**, and (on Pro) **Satellite imaging windows**, **Confirmed imagery changes**, or **Reservoir alerts**.
4. Set your **Timezone** and **Quiet Hours**.

What to expect: a real-time rule is quiet most days because general real-time alerts require critical severity (enabled Pro watched-site and reservoir alerts, plus aviation traffic-collapse recovery notices, have event-specific exceptions described below). Local events (conflict, sirens, severe weather, airport disruption) reach you only for the countries in your Country scope; global critical events (such as a market-wide move or national airspace shutdown) reach every rule regardless of country scope. World Monitor relays published reports and does not verify them on the ground, so open the linked source before acting on an alert. It is not a life-safety warning system; if you or people close to you are in an affected area, rely on official local emergency alerts.

The same notification settings deliver across seven channels: Telegram, Slack, Discord, Microsoft Teams, email, browser push, and HMAC-SHA256 signed webhooks.

*Cover: an archived dashboard image. Displayed readings and interface details are illustrative, not current observations.*

## Connect the destination

Open the dashboard's notification settings while signed in. For Slack, choose **Add to Slack**, complete the authorization flow and select the permitted destination. Workspace permissions can affect which destination you can connect. The authorization provisions an incoming webhook for the destination you pick, so Slack's [incoming-webhook guide](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks) describes the delivery contract behind it. Return to World Monitor and check the connection state.

For Telegram, choose **Connect** and follow the generated pairing link or command. Complete the bot's confirmation step; opening the bot alone does not finish pairing. Return to the dashboard and wait for the connected state.

Keep pairing links, QR codes and webhook addresses out of screenshots and shared notes. This guide describes setup; it does not claim that a message was sent to a real Slack workspace or Telegram chat during editorial validation.

## Match sensitivity to the delivery mode

| Mode | Supported use |
| --- | --- |
| Realtime | Uses critical sensitivity; high/all settings are not supported. Event-specific exceptions are described below. |
| Scheduled digest | Broader supported sensitivity and a chosen cadence, where enabled. |

Paid users can also receive enabled watched-site and reservoir alerts in realtime at their actual, non-critical severity. Aviation traffic-collapse recovery notices also bypass the critical-only delivery check. These exceptions do not enable high/all realtime sensitivity settings, and quiet hours still apply according to the event's actual severity.

Choose a narrower rule first. A digest helps review a collection of material; it is not a guaranteed replay of every individual event. Deployment configuration can affect whether a digest option is enabled. Use the controls actually available in your account.

## Scope the event, not just the country

Each supported event type belongs to one of three delivery tiers. A global type reaches every rule, scoped or not: a market-wide move, global shipping stress, a national air-traffic collapse, and news that names no single country or clears the critical importance bar. A local type reaches only a rule that lists the event's country, or for a regional event a member country of its region, so a rule with no countries receives none of them and a local event with no resolvable country reaches nobody. An opt-in type uses its own scope instead of a country filter: chokepoint-disruption alerts require explicit event selection, and an empty chokepoint selection matches every chokepoint, so select identifiers to narrow it. These tiers govern realtime delivery. A scheduled digest builds its pool from the variant, language and sensitivity of the rule rather than its country list, so country scope does not narrow digest content.

Start with the place or corridor you genuinely monitor and the supported event type that answers your question. Do not assume that arbitrary market thresholds, private portfolio rules or every observed map change can trigger a notification.

## Set the schedule and quiet hours

Review the selected timezone as well as the clock time. A schedule that looks correct in your local browser can still be wrong for the team receiving the briefing. Check the supported quiet-hours behavior in the current settings before assuming that an alert will pass through or be held.

For a daily review, choose a digest cadence where available and retain source links in the resulting research process. An automated delivery saves you a dashboard visit; it does not remove the need to inspect important claims.

## Other delivery channels

Across its seven channels, the settings also support email, browser push, Discord, Microsoft Teams and webhooks, subject to access and channel configuration. Browser push needs browser permission. Teams setup uses its supported Workflows connection, which Microsoft's [webhooks and Workflows guidance](https://learn.microsoft.com/en-us/microsoftteams/platform/webhooks-and-connectors/what-are-webhooks-and-connectors) documents. A webhook requires a receiving system and is a developer integration, not a prerequisite for native Slack or Telegram setup.

Use the [notification documentation](/docs/api-notifications) for channel-specific requirements and [current plans](/docs/pricing) for access. Do not assume every channel has the same test control; the documented send-test action is Teams-specific.

## When a notification does not arrive

Check the connection state, whether the rule is enabled, the event type, its scope, the sensitivity/mode combination, and the timezone/quiet hours. Then distinguish “no matching event” from a failed connection or delivery.

Do not reconnect repeatedly or purchase another plan solely because an entitlement check is temporarily unavailable. Record the error and follow its retry guidance. A Teams destination can also fail at the platform level if its workflow is left without a valid owner; Microsoft's [guidance on sharing a cloud flow](https://learn.microsoft.com/en-us/power-automate/create-team-flows) covers adding a second one. A configured rule is not proof that a qualifying event occurred, and a delivered story is not proof its claim is true.

For each important delivered item, open the original source and inspect the timestamp. Coverage labels describe available source coverage, not a verdict of truth. The [AI reliability guide](/blog/posts/ai-intelligence-summary-reliability/) applies to generated digests too.

The public [notification settings implementation](https://github.com/koala73/worldmonitor/blob/760126f7dc/src/services/notifications-settings.ts) documents the behavior behind this guide.

## Frequently Asked Questions

**How much does it cost for one person to get alerts on major world events as they happen?**

$0 on a free World Monitor account for real-time critical alerts delivered by email and browser push for up to 3 followed countries. Pro ($39.99/month or $359.99/year for one named user) unlocks all seven channels — Telegram, Slack, Discord, Microsoft Teams, email, browser push, and webhooks — plus up to 50 countries or worldwide scope, High/All sensitivity, and daily, twice-daily, or weekly digests. The live dashboard itself is free with no account.

**Can a small security team use this to hear about incidents near its offices?**

Alert rules filter by country and severity, not by a radius around a street address. Pro's watched-site alerts cover satellite imaging windows and confirmed radar changes at registry sites, not local incident geofencing. A team that needs alerts within a fixed radius of an office or phone-call escalation should look at a dedicated alerting service; teams monitoring exposure by country can use Pro or Pro Business (each seat is one named person).

**Do Slack and Telegram alerts require code?**

The native connection flows do not require writing a webhook receiver. You do need the relevant account access and destination permissions.

**Can I receive every event in realtime?**

Realtime uses the critical sensitivity setting. Enabled watched-site and reservoir alerts, and aviation traffic-collapse recovery notices, have event-specific delivery exceptions. Broader high/all sensitivity settings belong in a digest cadence where enabled.

**Does Country Scope filter chokepoint alerts?**

No. Chokepoint alerts use their own explicit event selection and chokepoint scope. An empty chokepoint selection matches all chokepoints; select identifiers to narrow it. Country scope gates the local tier only, so it does not apply uniformly to all events.

**Does a connected channel guarantee delivery?**

No. A matching rule, eligible event, schedule and functioning destination are also necessary. Check each stage when diagnosing a missing notification.

Open [World Monitor](https://www.worldmonitor.app) and configure one destination with a narrow rule before expanding your alert coverage.
