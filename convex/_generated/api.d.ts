/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as accountDeletion_batches from "../accountDeletion/batches.js";
import type * as accountDeletion_clerkWebhook from "../accountDeletion/clerkWebhook.js";
import type * as accountDeletion_erase from "../accountDeletion/erase.js";
import type * as accountDeletion_guard from "../accountDeletion/guard.js";
import type * as accountDeletion_registry from "../accountDeletion/registry.js";
import type * as accountDeletion_sideEffects from "../accountDeletion/sideEffects.js";
import type * as admin_mcpReads from "../admin/mcpReads.js";
import type * as agentFeedback from "../agentFeedback.js";
import type * as agentSources from "../agentSources.js";
import type * as alertRules from "../alertRules.js";
import type * as alertScopeMigration from "../alertScopeMigration.js";
import type * as apiKeys from "../apiKeys.js";
import type * as apiPlanLimitEmails from "../apiPlanLimitEmails.js";
import type * as apiPlanLimitNotices from "../apiPlanLimitNotices.js";
import type * as apiPlanLimitUsage from "../apiPlanLimitUsage.js";
import type * as audienceProfile from "../audienceProfile.js";
import type * as broadcast__blackFridayAudience from "../broadcast/_blackFridayAudience.js";
import type * as broadcast__localeHeuristic from "../broadcast/_localeHeuristic.js";
import type * as broadcast__poolSelection from "../broadcast/_poolSelection.js";
import type * as broadcast__resendContacts from "../broadcast/_resendContacts.js";
import type * as broadcast_audienceExport from "../broadcast/audienceExport.js";
import type * as broadcast_audienceWaveExport from "../broadcast/audienceWaveExport.js";
import type * as broadcast_backfillCanaryWaveStamps from "../broadcast/backfillCanaryWaveStamps.js";
import type * as broadcast_batchRunner from "../broadcast/batchRunner.js";
import type * as broadcast_batchTransport from "../broadcast/batchTransport.js";
import type * as broadcast_blackFriday from "../broadcast/blackFriday.js";
import type * as broadcast_blackFridayEmailContent from "../broadcast/blackFridayEmailContent.js";
import type * as broadcast_metrics from "../broadcast/metrics.js";
import type * as broadcast_proLaunchEmailContent from "../broadcast/proLaunchEmailContent.js";
import type * as broadcast_rampRunner from "../broadcast/rampRunner.js";
import type * as broadcast_sendBroadcast from "../broadcast/sendBroadcast.js";
import type * as broadcast_waveRuns from "../broadcast/waveRuns.js";
import type * as companyMonitoring__shared from "../companyMonitoring/_shared.js";
import type * as companyMonitoring_accounts from "../companyMonitoring/accounts.js";
import type * as companyMonitoring_admission from "../companyMonitoring/admission.js";
import type * as companyMonitoring_admissionSnapshot from "../companyMonitoring/admissionSnapshot.js";
import type * as companyMonitoring_claimPolicyMigration from "../companyMonitoring/claimPolicyMigration.js";
import type * as companyMonitoring_companies from "../companyMonitoring/companies.js";
import type * as companyMonitoring_evidence from "../companyMonitoring/evidence.js";
import type * as companyMonitoring_imports from "../companyMonitoring/imports.js";
import type * as companyMonitoring_orchestration from "../companyMonitoring/orchestration.js";
import type * as companyMonitoring_validators from "../companyMonitoring/validators.js";
import type * as config_productCatalog from "../config/productCatalog.js";
import type * as constants from "../constants.js";
import type * as contactMessages from "../contactMessages.js";
import type * as crons from "../crons.js";
import type * as digestTrials from "../digestTrials.js";
import type * as emailEngagement from "../emailEngagement.js";
import type * as emailSuppressions from "../emailSuppressions.js";
import type * as emailUnsubscribe from "../emailUnsubscribe.js";
import type * as embedKeys from "../embedKeys.js";
import type * as enterpriseAccounts from "../enterpriseAccounts.js";
import type * as enterpriseSeats from "../enterpriseSeats.js";
import type * as entitlements from "../entitlements.js";
import type * as followedBeats from "../followedBeats.js";
import type * as followedCountries from "../followedCountries.js";
import type * as http from "../http.js";
import type * as intelHistory from "../intelHistory.js";
import type * as investigations from "../investigations.js";
import type * as lib_agentFeedbackValidators from "../lib/agentFeedbackValidators.js";
import type * as lib_alertCapabilities from "../lib/alertCapabilities.js";
import type * as lib_alertScopeSeed from "../lib/alertScopeSeed.js";
import type * as lib_auth from "../lib/auth.js";
import type * as lib_blackFridayQuietWindow from "../lib/blackFridayQuietWindow.js";
import type * as lib_dashboardTabRecord from "../lib/dashboardTabRecord.js";
import type * as lib_dodo from "../lib/dodo.js";
import type * as lib_emailDomain from "../lib/emailDomain.js";
import type * as lib_emailShape from "../lib/emailShape.js";
import type * as lib_emailUnsubscribe from "../lib/emailUnsubscribe.js";
import type * as lib_enterpriseAccounts from "../lib/enterpriseAccounts.js";
import type * as lib_entitlementFeaturesValidator from "../lib/entitlementFeaturesValidator.js";
import type * as lib_entitlements from "../lib/entitlements.js";
import type * as lib_env from "../lib/env.js";
import type * as lib_identitySigning from "../lib/identitySigning.js";
import type * as lib_investigationValidators from "../lib/investigationValidators.js";
import type * as lib_iso2 from "../lib/iso2.js";
import type * as lib_notificationDelivery from "../lib/notificationDelivery.js";
import type * as lib_notificationEmail from "../lib/notificationEmail.js";
import type * as lib_resendEmail from "../lib/resendEmail.js";
import type * as lib_shards from "../lib/shards.js";
import type * as lib_signupAlertValidators from "../lib/signupAlertValidators.js";
import type * as lib_svixVerify from "../lib/svixVerify.js";
import type * as lib_teamDashboardLayout from "../lib/teamDashboardLayout.js";
import type * as lifecycle_copy from "../lifecycle/copy.js";
import type * as lifecycle_enrollment from "../lifecycle/enrollment.js";
import type * as lifecycle_readout from "../lifecycle/readout.js";
import type * as lifecycle_scan from "../lifecycle/scan.js";
import type * as lifecycle_send from "../lifecycle/send.js";
import type * as mcpProTokens from "../mcpProTokens.js";
import type * as notificationChannels from "../notificationChannels.js";
import type * as paginationCursor from "../paginationCursor.js";
import type * as payments_annualRenewalPrice from "../payments/annualRenewalPrice.js";
import type * as payments_backfillCustomerNormalizedEmail from "../payments/backfillCustomerNormalizedEmail.js";
import type * as payments_billing from "../payments/billing.js";
import type * as payments_businessSeats from "../payments/businessSeats.js";
import type * as payments_cacheActions from "../payments/cacheActions.js";
import type * as payments_cancellationEmailCopy from "../payments/cancellationEmailCopy.js";
import type * as payments_checkout from "../payments/checkout.js";
import type * as payments_checkoutRateLimit from "../payments/checkoutRateLimit.js";
import type * as payments_checkoutRateLimitAlarm from "../payments/checkoutRateLimitAlarm.js";
import type * as payments_checkoutRecoveryEmailCopy from "../payments/checkoutRecoveryEmailCopy.js";
import type * as payments_checkoutRecoveryEmails from "../payments/checkoutRecoveryEmails.js";
import type * as payments_checkoutSessionLog from "../payments/checkoutSessionLog.js";
import type * as payments_passEmails from "../payments/passEmails.js";
import type * as payments_planChangeCredit from "../payments/planChangeCredit.js";
import type * as payments_repairStaleOnHoldDerivedState from "../payments/repairStaleOnHoldDerivedState.js";
import type * as payments_returnUrlOrigin from "../payments/returnUrlOrigin.js";
import type * as payments_seedProductPlans from "../payments/seedProductPlans.js";
import type * as payments_subscriptionEmails from "../payments/subscriptionEmails.js";
import type * as payments_subscriptionHelpers from "../payments/subscriptionHelpers.js";
import type * as payments_unattributedPayments from "../payments/unattributedPayments.js";
import type * as payments_webhookHandlers from "../payments/webhookHandlers.js";
import type * as payments_webhookMutations from "../payments/webhookMutations.js";
import type * as readouts_dispatch from "../readouts/dispatch.js";
import type * as readouts_ledger from "../readouts/ledger.js";
import type * as readouts_mcpQueries from "../readouts/mcpQueries.js";
import type * as readouts_watchdog from "../readouts/watchdog.js";
import type * as registerInterest from "../registerInterest.js";
import type * as resendWebhookHandler from "../resendWebhookHandler.js";
import type * as signupHealth from "../signupHealth.js";
import type * as teamDashboards from "../teamDashboards.js";
import type * as telegramPairingTokens from "../telegramPairingTokens.js";
import type * as userPreferences from "../userPreferences.js";
import type * as users from "../users.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  "accountDeletion/batches": typeof accountDeletion_batches;
  "accountDeletion/clerkWebhook": typeof accountDeletion_clerkWebhook;
  "accountDeletion/erase": typeof accountDeletion_erase;
  "accountDeletion/guard": typeof accountDeletion_guard;
  "accountDeletion/registry": typeof accountDeletion_registry;
  "accountDeletion/sideEffects": typeof accountDeletion_sideEffects;
  "admin/mcpReads": typeof admin_mcpReads;
  agentFeedback: typeof agentFeedback;
  agentSources: typeof agentSources;
  alertRules: typeof alertRules;
  alertScopeMigration: typeof alertScopeMigration;
  apiKeys: typeof apiKeys;
  apiPlanLimitEmails: typeof apiPlanLimitEmails;
  apiPlanLimitNotices: typeof apiPlanLimitNotices;
  apiPlanLimitUsage: typeof apiPlanLimitUsage;
  audienceProfile: typeof audienceProfile;
  "broadcast/_blackFridayAudience": typeof broadcast__blackFridayAudience;
  "broadcast/_localeHeuristic": typeof broadcast__localeHeuristic;
  "broadcast/_poolSelection": typeof broadcast__poolSelection;
  "broadcast/_resendContacts": typeof broadcast__resendContacts;
  "broadcast/audienceExport": typeof broadcast_audienceExport;
  "broadcast/audienceWaveExport": typeof broadcast_audienceWaveExport;
  "broadcast/backfillCanaryWaveStamps": typeof broadcast_backfillCanaryWaveStamps;
  "broadcast/batchRunner": typeof broadcast_batchRunner;
  "broadcast/batchTransport": typeof broadcast_batchTransport;
  "broadcast/blackFriday": typeof broadcast_blackFriday;
  "broadcast/blackFridayEmailContent": typeof broadcast_blackFridayEmailContent;
  "broadcast/metrics": typeof broadcast_metrics;
  "broadcast/proLaunchEmailContent": typeof broadcast_proLaunchEmailContent;
  "broadcast/rampRunner": typeof broadcast_rampRunner;
  "broadcast/sendBroadcast": typeof broadcast_sendBroadcast;
  "broadcast/waveRuns": typeof broadcast_waveRuns;
  "companyMonitoring/_shared": typeof companyMonitoring__shared;
  "companyMonitoring/accounts": typeof companyMonitoring_accounts;
  "companyMonitoring/admission": typeof companyMonitoring_admission;
  "companyMonitoring/admissionSnapshot": typeof companyMonitoring_admissionSnapshot;
  "companyMonitoring/claimPolicyMigration": typeof companyMonitoring_claimPolicyMigration;
  "companyMonitoring/companies": typeof companyMonitoring_companies;
  "companyMonitoring/evidence": typeof companyMonitoring_evidence;
  "companyMonitoring/imports": typeof companyMonitoring_imports;
  "companyMonitoring/orchestration": typeof companyMonitoring_orchestration;
  "companyMonitoring/validators": typeof companyMonitoring_validators;
  "config/productCatalog": typeof config_productCatalog;
  constants: typeof constants;
  contactMessages: typeof contactMessages;
  crons: typeof crons;
  digestTrials: typeof digestTrials;
  emailEngagement: typeof emailEngagement;
  emailSuppressions: typeof emailSuppressions;
  emailUnsubscribe: typeof emailUnsubscribe;
  embedKeys: typeof embedKeys;
  enterpriseAccounts: typeof enterpriseAccounts;
  enterpriseSeats: typeof enterpriseSeats;
  entitlements: typeof entitlements;
  followedBeats: typeof followedBeats;
  followedCountries: typeof followedCountries;
  http: typeof http;
  intelHistory: typeof intelHistory;
  investigations: typeof investigations;
  "lib/agentFeedbackValidators": typeof lib_agentFeedbackValidators;
  "lib/alertCapabilities": typeof lib_alertCapabilities;
  "lib/alertScopeSeed": typeof lib_alertScopeSeed;
  "lib/auth": typeof lib_auth;
  "lib/blackFridayQuietWindow": typeof lib_blackFridayQuietWindow;
  "lib/dashboardTabRecord": typeof lib_dashboardTabRecord;
  "lib/dodo": typeof lib_dodo;
  "lib/emailDomain": typeof lib_emailDomain;
  "lib/emailShape": typeof lib_emailShape;
  "lib/emailUnsubscribe": typeof lib_emailUnsubscribe;
  "lib/enterpriseAccounts": typeof lib_enterpriseAccounts;
  "lib/entitlementFeaturesValidator": typeof lib_entitlementFeaturesValidator;
  "lib/entitlements": typeof lib_entitlements;
  "lib/env": typeof lib_env;
  "lib/identitySigning": typeof lib_identitySigning;
  "lib/investigationValidators": typeof lib_investigationValidators;
  "lib/iso2": typeof lib_iso2;
  "lib/notificationDelivery": typeof lib_notificationDelivery;
  "lib/notificationEmail": typeof lib_notificationEmail;
  "lib/resendEmail": typeof lib_resendEmail;
  "lib/shards": typeof lib_shards;
  "lib/signupAlertValidators": typeof lib_signupAlertValidators;
  "lib/svixVerify": typeof lib_svixVerify;
  "lib/teamDashboardLayout": typeof lib_teamDashboardLayout;
  "lifecycle/copy": typeof lifecycle_copy;
  "lifecycle/enrollment": typeof lifecycle_enrollment;
  "lifecycle/readout": typeof lifecycle_readout;
  "lifecycle/scan": typeof lifecycle_scan;
  "lifecycle/send": typeof lifecycle_send;
  mcpProTokens: typeof mcpProTokens;
  notificationChannels: typeof notificationChannels;
  paginationCursor: typeof paginationCursor;
  "payments/annualRenewalPrice": typeof payments_annualRenewalPrice;
  "payments/backfillCustomerNormalizedEmail": typeof payments_backfillCustomerNormalizedEmail;
  "payments/billing": typeof payments_billing;
  "payments/businessSeats": typeof payments_businessSeats;
  "payments/cacheActions": typeof payments_cacheActions;
  "payments/cancellationEmailCopy": typeof payments_cancellationEmailCopy;
  "payments/checkout": typeof payments_checkout;
  "payments/checkoutRateLimit": typeof payments_checkoutRateLimit;
  "payments/checkoutRateLimitAlarm": typeof payments_checkoutRateLimitAlarm;
  "payments/checkoutRecoveryEmailCopy": typeof payments_checkoutRecoveryEmailCopy;
  "payments/checkoutRecoveryEmails": typeof payments_checkoutRecoveryEmails;
  "payments/checkoutSessionLog": typeof payments_checkoutSessionLog;
  "payments/passEmails": typeof payments_passEmails;
  "payments/planChangeCredit": typeof payments_planChangeCredit;
  "payments/repairStaleOnHoldDerivedState": typeof payments_repairStaleOnHoldDerivedState;
  "payments/returnUrlOrigin": typeof payments_returnUrlOrigin;
  "payments/seedProductPlans": typeof payments_seedProductPlans;
  "payments/subscriptionEmails": typeof payments_subscriptionEmails;
  "payments/subscriptionHelpers": typeof payments_subscriptionHelpers;
  "payments/unattributedPayments": typeof payments_unattributedPayments;
  "payments/webhookHandlers": typeof payments_webhookHandlers;
  "payments/webhookMutations": typeof payments_webhookMutations;
  "readouts/dispatch": typeof readouts_dispatch;
  "readouts/ledger": typeof readouts_ledger;
  "readouts/mcpQueries": typeof readouts_mcpQueries;
  "readouts/watchdog": typeof readouts_watchdog;
  registerInterest: typeof registerInterest;
  resendWebhookHandler: typeof resendWebhookHandler;
  signupHealth: typeof signupHealth;
  teamDashboards: typeof teamDashboards;
  telegramPairingTokens: typeof telegramPairingTokens;
  userPreferences: typeof userPreferences;
  users: typeof users;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  dodopayments: import("@dodopayments/convex/_generated/component.js").ComponentApi<"dodopayments">;
};
