export const AFFILIATE_AGREEMENT_VERSION = "pilingual-affiliate-clerk-2026-11-16";
export const INVITE_LINK_MS = 24 * 60 * 60_000;

export function affiliateCode(value: unknown) {
  if (typeof value !== "string" || value.length > 128) return null;
  const code = value.trim().toUpperCase();
  return /^[A-Z0-9][A-Z0-9_-]{0,62}$/.test(code) ? code : null;
}

export function affiliateEmail(value: unknown) {
  if (typeof value !== "string" || value.length > 254) return null;
  const email = value.trim().toLowerCase();
  return /^[^\s@<>]+@[^\s@<>.]+(?:\.[^\s@<>.]+)+$/.test(email) ? email : null;
}

export function portalOrigin() {
  const origin = process.env.PORTAL_ORIGIN?.trim();
  if (!origin) return null;
  try {
    const parsed = new URL(origin);
    const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
    return parsed.origin === origin && (parsed.protocol === "https:" || (local && parsed.protocol === "http:"))
      ? origin
      : null;
  } catch {
    return null;
  }
}
