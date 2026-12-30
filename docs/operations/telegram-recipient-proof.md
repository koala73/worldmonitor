# Telegram recipient proof

Issue #7896 restricts Telegram binding to the secret-authenticated bot callback.
Generic channel setters reject Telegram. Pairing-token redemption is internal;
the callback supplies the chat ID from a recent private-chat Telegram update.
Successful pairing writes `telegramOwnership: "verified_callback"`.

## Existing connections

Existing rows without this marker cannot prove how their chat ID was bound.
Account and relay channel reads report them as unverified. Realtime, held-alert,
and digest delivery also require the marker. No customer rows are rewritten.

After deployment, users with an existing Telegram connection must connect again
in notification settings and follow the bot pairing link. A successful callback
replaces the old destination with the update's chat ID. It preserves existing
alert-rule channel choices; users can enable Telegram on their rules if needed.

The digest worker counts each due rule that names such a row and reaches the
channel lookup in the `ownershipMissingRules` field of
`seed-meta:digest:last-run`. A due rule with no stories in its window is
skipped before that lookup, so an absent count does not prove that no user
needs to reconnect. The count is not a send failure and does not change the
run's health status, because only the owner can repair it.

## Webhook registration

Two-step pairing (#9113) requires **both** `message` (for `/start <token>`, which stages the chat and sends the inline **Confirm** button) and `callback_query` (for the **Confirm** tap, which claims the token and binds the chat). If `allowed_updates` omits `callback_query`, Telegram delivers `/start` and shows **Confirm**, then drops every **Confirm** tap silently (#11832).

Always pass both `allowed_updates` and `secret_token` when registering or updating the webhook — calling `setWebhook` without `secret_token` clears the secret header on Telegram's side, causing `/api/telegram-pair-callback` to fail closed and reject all updates. Ensure the Convex CLI targets the **same deployment** that serves `CONVEX_SITE_URL` (via `--deployment` or a deployment-scoped `CONVEX_DEPLOY_KEY`) before reading the secrets:

```bash
set -euo pipefail
: "${CONVEX_SITE_URL:?Set CONVEX_SITE_URL to the target Convex HTTPS site URL (e.g. https://<deployment>.convex.site)}"
: "${CONVEX_DEPLOYMENT_NAME:?Set CONVEX_DEPLOYMENT_NAME to the Convex deployment serving CONVEX_SITE_URL}"

TELEGRAM_BOT_TOKEN="$(npx convex env get --deployment "${CONVEX_DEPLOYMENT_NAME}" TELEGRAM_BOT_TOKEN)"
TELEGRAM_WEBHOOK_SECRET="$(npx convex env get --deployment "${CONVEX_DEPLOYMENT_NAME}" TELEGRAM_WEBHOOK_SECRET)"
: "${TELEGRAM_BOT_TOKEN:?Could not read TELEGRAM_BOT_TOKEN from Convex}"
: "${TELEGRAM_WEBHOOK_SECRET:?Could not read TELEGRAM_WEBHOOK_SECRET from Convex}"

WEBHOOK_URL="${CONVEX_SITE_URL%/}/api/telegram-pair-callback" \
TELEGRAM_WEBHOOK_SECRET="${TELEGRAM_WEBHOOK_SECRET}" \
  jq -nc '{url: env.WEBHOOK_URL, secret_token: env.TELEGRAM_WEBHOOK_SECRET, allowed_updates: ["message", "callback_query"]}' \
  | curl -fsS -X POST \
      -K <(printf 'url = "https://api.telegram.org/bot%s/setWebhook"\n' "${TELEGRAM_BOT_TOKEN}") \
      -H "Content-Type: application/json" \
      --data-binary @-
```

Verify with `getWebhookInfo` that `url` matches `${CONVEX_SITE_URL%/}/api/telegram-pair-callback` and `allowed_updates` contains both `"message"` and `"callback_query"`. Note that `getWebhookInfo` does not return or verify `secret_token`, so the live pairing test below is the only check that catches a deployment-to-secret mismatch:

```bash
curl -fsS -K <(printf 'url = "https://api.telegram.org/bot%s/getWebhookInfo"\n' "${TELEGRAM_BOT_TOKEN}") | jq .
```

## Deployment and acceptance

Deploy Convex first, then the notification relay and digest worker. The Convex
read guard protects older consumers during this order. Deploying workers first
suspends Telegram delivery until Convex writes the marker through new pairing.
Do not roll back the guards to restore delivery to unproven rows.

With separate deployment and live-message authorization, verify one test account:

- Its old connection shows disconnected and receives no alerts.
- A fresh private-chat pairing connects the account and sends one welcome.
- A reused or expired link does not change its destination or send a welcome.
- Realtime and digest messages reach only the newly paired chat.
- Deactivation stops delivery even when the marker remains on the stored row.

Local tests use synthetic users, fake secrets, and mocked Telegram transport.
They do not establish deployment or production acceptance.
