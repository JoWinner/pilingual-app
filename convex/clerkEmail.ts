import { ConvexError } from "convex/values";
import { affiliateEmail } from "./affiliatePolicy";

type ClerkUser = {
  id?: string;
  banned?: boolean;
  locked?: boolean;
  primary_email_address_id?: string | null;
  email_addresses?: {
    id: string;
    email_address: string;
    verification?: { status?: string } | null;
  }[];
};

export async function verifiedClerkEmail(subject: string): Promise<string> {
  const key = process.env.CLERK_SECRET_KEY?.trim();
  if (!key) throw new ConvexError("identity_service_unavailable");
  const response = await fetch(`https://api.clerk.com/v1/users/${encodeURIComponent(subject)}`, {
    headers: { Authorization: `Bearer ${key}` },
    redirect: "error",
    signal: typeof AbortSignal !== "undefined" ? AbortSignal.timeout?.(8_000) : undefined,
  }).catch(() => null);
  if (!response?.ok) throw new ConvexError("identity_service_unavailable");
  const user = await response.json().catch(() => null) as ClerkUser | null;
  if (!user) throw new ConvexError("identity_service_unavailable");
  const address = user.email_addresses?.find(({ id }) => id === user.primary_email_address_id);
  const email = address?.verification?.status === "verified" ? affiliateEmail(address.email_address) : null;
  if (user.id !== subject || user.banned || user.locked || !email) throw new ConvexError("verified_email_required");
  return email;
}
