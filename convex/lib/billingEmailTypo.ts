import { FREE_EMAIL_DOMAINS } from "../../shared/free-email-domains";

/**
 * Is the Dodo billing email a likely typo of the account's sign-in email?
 *
 * Buyers type the checkout email by hand, and a slip such as `gmai.com`,
 * `gamil.com` or a dropped letter in the local part often lands on a domain
 * that accepts mail. Nothing bounces, so every receipt and failed-payment
 * notice disappears. Production on 2026-12-06 had six live subscriptions like
 * this, five of them on hold.
 *
 * The rule is deliberately narrow, because a billing address that differs on
 * purpose (a finance inbox, a colleague, another company domain) must never be
 * overwritten. Every typo seen in production was a dropped letter, an extra
 * letter or two swapped letters, so only those count as one edit; a changed
 * letter counts as two (`asmith@` vs `jsmith@` are different people):
 * - at most 1 edit in the local part, which must then have 5+ characters;
 * - at most 1 edit in the domain, and only when both domains share the same
 *   ending (`acme.io` vs `acme.ai`, `yahoo.ca` vs `yahoo.com` are deliberate)
 *   and the billing domain is not itself a known consumer provider;
 * - at most 2 edits overall;
 * - addresses that reach the same mailbox (case, Gmail dots and `+tags`) are
 *   not a typo: nothing needs fixing.
 */
export function isLikelyBillingEmailTypo(billingEmail: string, loginEmail: string): boolean {
  const billing = splitEmail(billingEmail);
  const login = splitEmail(loginEmail);
  if (!billing || !login) return false;
  if (sameMailbox(billing, login)) return false;

  const localEdits = editDistance(billing.local, login.local);
  const domainEdits = editDistance(billing.domain, login.domain);
  if (localEdits > 1 || domainEdits > 1 || localEdits + domainEdits > 2) return false;
  if (localEdits === 1 && Math.min(billing.local.length, login.local.length) < 5) return false;
  if (domainEdits === 1) {
    if (topLevel(billing.domain) !== topLevel(login.domain)) return false;
    if (FREE_EMAIL_DOMAINS.has(billing.domain)) return false;
  }
  return true;
}

type EmailParts = { local: string; domain: string };

function splitEmail(raw: string): EmailParts | null {
  const email = raw.trim().toLowerCase();
  const at = email.lastIndexOf("@");
  if (at <= 0 || at === email.length - 1) return null;
  const domain = email.slice(at + 1);
  if (!domain.includes(".")) return null;
  return { local: email.slice(0, at), domain };
}

function topLevel(domain: string): string {
  return domain.slice(domain.lastIndexOf(".") + 1);
}

const GMAIL_DOMAINS = new Set(["gmail.com", "googlemail.com"]);

function canonicalMailbox({ local, domain }: EmailParts): string {
  const base = local.split("+")[0] ?? local;
  if (GMAIL_DOMAINS.has(domain)) return `${base.replace(/\./g, "")}@gmail.com`;
  return `${base}@${domain}`;
}

function sameMailbox(a: EmailParts, b: EmailParts): boolean {
  return canonicalMailbox(a) === canonicalMailbox(b);
}

/**
 * Edit distance where dropping, adding or swapping two adjacent letters costs
 * 1 and changing a letter costs 2 (optimal string alignment, substitution
 * weighted). `gmai` vs `gmail` and `gamil` vs `gmail` are 1; `asmith` vs
 * `jsmith` is 2.
 */
function editDistance(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d: number[][] = Array.from({ length: rows }, (_, i) => {
    const row = new Array<number>(cols).fill(0);
    row[0] = i;
    return row;
  });
  for (let j = 0; j < cols; j++) d[0]![j] = j;
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 2;
      let best = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1] && a[i - 1] !== a[i - 2]) {
        best = Math.min(best, d[i - 2]![j - 2]! + 1);
      }
      d[i]![j] = best;
    }
  }
  return d[rows - 1]![cols - 1]!;
}
