const DISPOSABLE_DOMAINS = new Set<string>([
  'guerrillamail.com', 'guerrillamail.de', 'guerrillamail.net', 'guerrillamail.org',
  'guerrillamailblock.com', 'grr.la', 'sharklasers.com', 'spam4.me',
  'tempmail.com', 'temp-mail.org', 'temp-mail.io',
  'throwaway.email', 'throwaway.com',
  'mailinator.com', 'mailnesia.com', 'maildrop.cc',
  'yopmail.com', 'yopmail.fr', 'yopmail.net',
  'trashmail.com', 'trashmail.me', 'trashmail.net',
  'dispostable.com', 'discard.email',
  'fakeinbox.com', 'fakemail.net',
  'getnada.com', 'nada.email',
  'tempinbox.com', 'tempr.email', 'tempmailaddress.com',
  'emailondeck.com', '33mail.com',
  'mohmal.com', 'mohmal.im', 'mohmal.in',
  'harakirimail.com', 'crazymailing.com',
  'inboxbear.com', 'mailcatch.com',
  'mintemail.com', 'mt2015.com',
  'spamgourmet.com', 'spamgourmet.net',
  'mailexpire.com', 'mailforspam.com',
  'safetymail.info', 'trashymail.com',
  'mytemp.email', 'tempail.com',
  'burnermail.io',
  'passinbox.com', 'passmail.net', 'passmail.com',
  'silomails.com', 'slmail.me',
  'spam.me', 'spambox.us',
]);

const OFFENSIVE_RE = /(nigger|faggot|fuckfaggot)/i;

// RFC 2606 / RFC 6761 names that can never receive mail. Checked before DNS so a
// failed lookup (which fails open) cannot let them through.
const RESERVED_DOMAIN_RE = /(^|\.)(example\.(com|org|net)|example|test|invalid|localhost)$/;

const TYPO_TLDS = new Set<string>(['con', 'coma', 'comhade', 'gmai', 'gmial']);

export type EmailValidationResult = { valid: true } | { valid: false; reason: string };

async function hasMxRecords(domain: string): Promise<boolean> {
  try {
    const res = await fetch(
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=MX`,
      { headers: { Accept: 'application/dns-json', 'User-Agent': 'worldmonitor-server/1.0' }, signal: AbortSignal.timeout(3000) },
    );
    if (!res.ok) return true;
    const data = (await res.json()) as { Answer?: Array<{ type?: number; data?: string }> };
    if (!Array.isArray(data.Answer) || data.Answer.length === 0) return false;
    // RFC 7505 null MX ("0 .") declares that the domain accepts no mail.
    // example.com, example.org and example.net publish one. Any other answer,
    // including a CNAME-only one, keeps the previous accept behaviour.
    const mx = data.Answer.filter((r) => r.type === 15 && typeof r.data === 'string');
    return !(mx.length > 0 && mx.every((r) => /^\d+\s+\.$/.test((r.data as string).trim())));
  } catch {
    return true;
  }
}

export async function validateEmail(email: string): Promise<EmailValidationResult> {
  const normalized = email.trim().toLowerCase();
  const atIdx = normalized.indexOf('@');
  if (atIdx < 1) return { valid: false, reason: 'Invalid email format' };

  // A trailing dot names the same DNS domain ("example.com." is example.com).
  const domain = normalized.slice(atIdx + 1).replace(/\.+$/, '');
  const localPart = normalized.slice(0, atIdx);

  if (OFFENSIVE_RE.test(localPart) || OFFENSIVE_RE.test(domain)) {
    return { valid: false, reason: 'Email address not accepted' };
  }

  if (DISPOSABLE_DOMAINS.has(domain)) {
    return { valid: false, reason: 'Disposable email addresses are not allowed. Please use a permanent email.' };
  }

  if (RESERVED_DOMAIN_RE.test(domain)) {
    return { valid: false, reason: 'This email domain does not accept mail. Please use a real address.' };
  }

  const tld = domain.split('.').pop();
  if (tld && TYPO_TLDS.has(tld)) {
    return { valid: false, reason: 'This email domain looks like a typo. Please check the ending.' };
  }

  const mx = await hasMxRecords(domain);
  if (!mx) {
    return { valid: false, reason: 'This email domain does not accept mail. Please check for typos.' };
  }

  return { valid: true };
}
