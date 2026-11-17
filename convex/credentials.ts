export const AGREEMENT_VERSION = "pilingual-user-2026-11-17";

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function newCredential(byteCount = 32): string {
  return toHex(crypto.getRandomValues(new Uint8Array(byteCount)));
}

export async function hashCredential(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return toHex(new Uint8Array(digest));
}

export async function bearerHash(request: Request): Promise<string | null> {
  const authorization = request.headers.get("Authorization");
  const token = /^Bearer ([A-Za-z0-9_-]{32,128})$/i.exec(authorization ?? "")?.[1];
  return token ? hashCredential(token) : null;
}
