import { PRODUCT_CATALOG } from './_product-catalog.generated.js';
import { checkRateLimit, hasCloudflareTransitProof } from './_rate-limit.js';

// Dodo CountryCode, ISO 3166-1 alpha-2. Never forward a caller's query country.
const countries = new Set(`
AF AX AL DZ AS AD AO AI AQ AG AR AM AW AU AT AZ BS BH BD BB BY BE BZ BJ BM BT BO BQ BA BW BV BR IO BN BG BF BI KH CM CA CV KY CF TD CL CN CX CC CO KM CG CD CK CR CI HR CU CW CY CZ
DK DJ DM DO EC EG SV GQ ER EE ET FK FO FJ FI FR GF PF TF GA GM GE DE GH GI GR GL GD GP GU GT GG GN GW GY HT HM VA HN HK HU IS IN ID IR IQ IE IM IL IT JM JP JE JO KZ KE KI KP KR KW KG
LA LV LB LS LR LY LI LT LU MO MK MG MW MY MV ML MT MH MQ MR MU YT MX FM MD MC MN ME MS MA MZ MM NA NR NP NL NC NZ NI NE NG NU NF MP NO OM PK PW PS PA PG PY PE PH PN PL PT PR QA RE RO RU RW
BL SH KN LC MF PM VC WS SM ST SA SN RS SC SL SG SX SK SI SB SO ZA GS SS ES LK SD SR SJ SZ SE CH SY TW TJ TZ TH TL TG TK TO TT TN TR TM TC TV UG UA AE GB UM US UY UZ VU VE VN VG VI WF EH YE ZM ZW
`.trim().split(/\s+/));
const products = new Map(Object.entries(PRODUCT_CATALOG)
  .filter(([, plan]) => ['pro_monthly', 'pro_annual'].includes(plan.planKey))
  .map(([id, plan]) => [id, plan.billingPeriod]));

// At most two products per country per environment. Share concurrent misses.
const estimates = new Map();

async function loadEstimate(req, productId, country, host, key, limit) {
  // Protect the shared checkout key across edge instances, even on provider errors.
  if (await limit(req, {}, {
    scope: 'pro-price-preview', identifier: 'provider', limit: 30, window: '60 s', failClosed: true,
  })) return null;

  // Same read-only operation as checkoutSessions.preview in the Dodo SDK.
  const response = await fetch(`https://${host}.dodopayments.com/checkouts/preview`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      'User-Agent': 'WorldMonitor/ProPricing',
    },
    body: JSON.stringify({
      product_cart: [{ product_id: productId, quantity: 1 }],
      billing_address: { country },
    }),
    signal: AbortSignal.timeout(2500),
    redirect: 'error',
  });
  if (!response.ok) return null;
  const data = await response.json();
  const item = data?.product_cart?.[0];
  const current = data?.current_breakup;
  const total = current?.total_amount;
  const tax = current?.tax ?? data?.total_tax;
  if (data?.billing_country !== country || data.product_cart?.length !== 1 ||
      item?.product_id !== productId || item.quantity !== 1 || !item.is_subscription ||
      current?.discount !== 0 || !Number.isSafeInteger(total) || total <= 0 ||
      !Number.isSafeInteger(tax) || tax < 0 || tax > total ||
      !/^[A-Z]{3}$/.test(data.currency) || item.currency !== data.currency) return null;
  return { productId, billing: products.get(productId), country, currency: data.currency, total, tax };
}

export async function proPricePreview(req, productId, limit = checkRateLimit) {
  const country = hasCloudflareTransitProof(req)
    ? req.headers.get('cf-ipcountry') : req.headers.get('x-vercel-ip-country');
  const key = process.env.DODO_API_KEY;
  if (!key || !products.has(productId) || !countries.has(country)) return null;
  const host = process.env.DODO_PAYMENTS_ENVIRONMENT === 'live_mode' ? 'live' : 'test';
  const cacheKey = `${host}:${productId}:${country}`;
  const cached = estimates.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.value;
  const value = loadEstimate(req, productId, country, host, key, limit).catch(() => null);
  estimates.set(cacheKey, { value, expires: Date.now() + 300_000 });
  const result = await value;
  if (!result && estimates.get(cacheKey)?.value === value) estimates.delete(cacheKey);
  return result;
}
