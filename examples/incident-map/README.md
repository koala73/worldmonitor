# Incident Map Integration Example

Runnable server-side map integration for World Monitor's Unified Public Safety Incident API (`GET /api/incidents/v1/list-incidents`, `GET /api/incidents/v1/list-incident-changes`) and signed `incident_update` webhooks.

## What this example demonstrates

- Server-side `X-WorldMonitor-Key` authentication (no API key or webhook signing secret ever reaches browser assets or logs).
- Full cursor-paginated initial backfill (`nextCursor` loop with expired-cursor restart).
- GeoJSON `FeatureCollection` conversion for `point`, `locality`, `region`, and `multi_area` locations with explicit uncertainty/precision labels and source attribution.
- Separate listing of `unknown` / `suppress_pin` / unlocated records without fabricating map coordinates.
- Idempotent pin upsert and removal by `id` and monotonic `revision`.
- Constant-time HMAC-SHA256 webhook signature verification (`X-WM-Signature`, `X-WM-Timestamp`, `X-WM-Delivery-Id`).
- Reconnect reconciliation via `GET /api/incidents/v1/list-incident-changes` using the map’s own REST checkpoint. The map keeps webhook recovery metadata separately and runs a full backfill when its checkpoint expires.
- Distinct coverage banners for `quiet` (healthy with 0 incidents), `degraded` (`partial`), `stale`, `unavailable` (`outage` / `upstreamUnavailable`), and `unsupported`.

## Clean-environment fixture demo (no API key required)

Use Node 24 from the repository root. Install the development dependencies, including `tsx`, before running the France fixtures. The demo creates a temporary cursor secret.

```sh
npm ci --include=dev
node --import tsx examples/incident-map/demo.mjs
```

## Live server-side mode

```sh
export WORLDMONITOR_API_KEY="wm_..."
export WORLDMONITOR_WEBHOOK_SECRET="whsec_..."
node examples/incident-map/server.mjs
```

Then open `http://127.0.0.1:8787` in a browser. Configure your webhook receiver URL as `https://<your-host>/webhooks/incidents` in [notification settings](https://www.worldmonitor.app/dashboard?settings=notifications).

Install the signing secret returned at registration as `WORLDMONITOR_WEBHOOK_SECRET` on the receiver. Enable the notification rule, select the `webhook` channel, and explicitly include `incident_update` in `eventTypes`. See the [incident webhook setup instructions](../../docs/api-notifications.mdx#incident-update-webhooks).
