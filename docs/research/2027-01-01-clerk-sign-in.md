# Dashboard sign-in stalls · 1 January 2027

## What the incident shows

The production Sentry sample for the 24 hours ending 1 January at 02:00 UTC, reviewed for [WorldMonitor #13170](https://github.com/koala73/worldmonitor/issues/13170), contains nine attempts with no modal and one with hidden controls. Three had renderer warnings. Only one had an explicit failure to load `ui-common` chunk 6666. Four translated pages had earlier `removeChild` errors. These groups can overlap. The sample does not establish a common cause or explain why the chunk failed.

## What the production versions do

[Clerk’s JavaScript reference](https://clerk.com/docs/js-frontend/reference/objects/clerk#open-sign-in) describes a void modal call. [Clerk JS 6.13.0](https://github.com/clerk/javascript/blob/@clerk/clerk-js@6.13.0/packages/clerk-js/src/core/clerk.ts#L726-L743) waits for `ensureMounted` internally before calling `openModal`. The caller gets no promise for that work. A successful return cannot confirm a visible form.

In the [UI 1.42.4 UMD bundle](https://unpkg.com/@clerk/ui@1.42.4/dist/ui.browser.js), both renderer startup and SignIn loading require chunk 6666. A rejection during startup prevents the modal from opening. The renderer retains that promise, so opening again on the same instance can reuse the rejection. The 10-second diagnostic only says mounting has not finished. It neither cancels the attempt nor proves a failed download.

## Comparable reports and limits

[Kimito #429](https://github.com/kimito-link/web-ios-android/issues/429) reproduced the same chunk 6666 failure on a production sign-in page running UI 1.47.2. Its automated follow-up recorded no recurrence and did not identify a fix. [T3 Code #23693](https://github.com/pingdotgg/t3code/issues/23693) includes the renderer warning with a different failed chunk, 26. Neither report establishes why our request failed.

[Clerk’s renderer diagnostics PR](https://github.com/clerk/javascript/pull/8379) describes a loaded SDK with no rendered components in a development sandbox. Its stalled development proxy does not establish a production cause. The [1.48.0 renderer](https://unpkg.com/@clerk/ui@1.48.0/dist/Components.js) still retains the initialization promise after rejection. An upgrade alone cannot be assumed to fix this.

[React issue #11538](https://github.com/facebook/react/issues/11538) reproduces translation-related DOM changes that break node removal. The earlier errors alone cannot identify the affected subtree or link them to sign-in.

## Practical response

Offer the dashboard’s hosted sign-in option at the 10-second warning while the modal continues loading, or earlier on a confirmed renderer failure. Keep the choice accessible to keyboard users. For failures before SDK initialization, [Clerk documents direct Account Portal links](https://clerk.com/docs/guides/account-portal/direct-links) with an explicit trusted return URL. Verify this path separately in a browser before relying on it. Recheck for a late form or completed session before navigation. Preserve the intended return path. Test a rejected chunk, a delayed mount, and hidden controls separately. Compare translated and untranslated runs with the same assets. Capture the failed asset name, request outcome, timing and renderer error together before attributing a cause.
