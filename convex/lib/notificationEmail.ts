import { ConvexError, v } from "convex/values";

export const weeklyCountryEmailPayloadValidator = v.object({
  to: v.string(),
  from: v.string(),
  subject: v.string(),
  html: v.string(),
  text: v.string(),
  unsubscribeUrl: v.string(),
});

/** Only the authenticated identity or the server's Clerk lookup supplies proof. */
export function requireVerifiedAccountEmail(requested: string | undefined, verifiedEmail: string | undefined): string {
  const email = verifiedEmail?.trim();
  if (!email || typeof requested !== "string" || requested.trim().toLowerCase() !== email.toLowerCase()) {
    throw new ConvexError({ code: "EMAIL_OWNERSHIP_REQUIRED", message: "Connect your verified account email to receive notifications." });
  }
  return email;
}

type ClerkEmailUser = {
  id?: string;
  primary_email_address_id?: string;
  email_addresses?: Array<{ id: string; email_address: string; verification?: { status?: string } }>;
};

function verifiedPrimaryEmail(user: ClerkEmailUser) {
  return user.email_addresses?.find(address =>
    address.id === user.primary_email_address_id && address.verification?.status === "verified",
  )?.email_address;
}

function fetchClerkUsers(suffix: string) {
  const secret = process.env.CLERK_SECRET_KEY;
  if (!secret) throw new Error("EMAIL_VERIFICATION_UNAVAILABLE");
  return fetch(`https://api.clerk.com/v1/users${suffix}`, {
    headers: { Authorization: `Bearer ${secret}`, "User-Agent": "worldmonitor-convex/1.0" },
    signal: AbortSignal.timeout(5_000),
  });
}

export async function lookupVerifiedAccountEmail(userId: string, options: { allowMissingUser?: boolean } = {}): Promise<string | undefined> {
  const response = await fetchClerkUsers(`/${encodeURIComponent(userId)}`);
  if (response.status === 404 && options.allowMissingUser) return undefined;
  if (!response.ok) throw new Error("EMAIL_VERIFICATION_UNAVAILABLE");
  const user = await response.json() as ClerkEmailUser;
  if (user.id !== userId) throw new Error("EMAIL_VERIFICATION_UNAVAILABLE");
  return verifiedPrimaryEmail(user);
}

export async function lookupUserByVerifiedPrimaryEmail(email: string): Promise<string | undefined> {
  const query = new URLSearchParams({ email_address: email, limit: "2" });
  const response = await fetchClerkUsers(`?${query}`);
  if (!response.ok) throw new Error("EMAIL_VERIFICATION_UNAVAILABLE");
  const users = await response.json() as ClerkEmailUser[];
  if (!Array.isArray(users)) throw new Error("EMAIL_VERIFICATION_UNAVAILABLE");
  const user = users.length === 1 ? users[0] : undefined;
  return user && verifiedPrimaryEmail(user)?.toLowerCase() === email ? user.id : undefined;
}
