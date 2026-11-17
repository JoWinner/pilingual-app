import { ConvexError } from "convex/values";
import { internal } from "./_generated/api";
import { hashCredential } from "./credentials";
import type { ActionCtx, QueryCtx } from "./_generated/server";

type AuthCtx = Pick<QueryCtx, "auth">;

async function person(ctx: AuthCtx) {
  const identity = await ctx.auth.getUserIdentity();
  const issuer = process.env.CLERK_JWT_ISSUER_DOMAIN?.replace(/\/$/, "");
  const origin = process.env.PORTAL_ORIGIN;
  if (!identity || !issuer || identity.issuer !== issuer || !origin || identity["azp"] !== origin ||
      typeof identity["sid"] !== "string" || !identity["sid"].startsWith("sess_") ||
      identity["sts"] === "pending" || identity["act"] !== undefined) return null;
  return identity;
}

export async function requirePerson(ctx: AuthCtx) {
  const identity = await person(ctx);
  if (!identity) throw new ConvexError("sign_in_required");
  return identity;
}

export async function ownerIdentity(ctx: AuthCtx) {
  const identity = await person(ctx);
  if (!identity || identity.subject !== process.env.ADMIN_OWNER_SUBJECT || identity["pilingual_role"] !== "owner") {
    throw new ConvexError("owner_access_required");
  }
  return { subject: identity.subject, sessionId: String(identity["sid"]), factorAge: identity["fva"] };
}

export async function ownerMfaKey() {
  const seed = process.env.ADMIN_TOTP_SECRET?.trim().toUpperCase();
  return seed && /^[A-Z2-7]{32}$/.test(seed)
    ? { seed, hash: await hashCredential(seed) } : null;
}

export async function ownerMfaGrant(
  ctx: Pick<QueryCtx, "db">, subject: string, sessionId: string, keyHash: string,
): Promise<number | null> {
  const grant = await ctx.db.query("ownerMfaSessions").withIndex("by_subject_session", (q) =>
    q.eq("subject", subject).eq("sessionId", sessionId)).unique();
  return grant && grant.keyHash === keyHash && grant.expiresAt > Date.now() ? grant.expiresAt : null;
}

type OwnerCtx = AuthCtx & (Pick<QueryCtx, "db"> | Pick<ActionCtx, "runQuery">);

export async function requireOwner(ctx: OwnerCtx): Promise<string> {
  const { subject, sessionId, factorAge } = await ownerIdentity(ctx);
  const key = await ownerMfaKey();
  if (key) {
    const until: number | null = "db" in ctx
      ? await ownerMfaGrant(ctx, subject, sessionId, key.hash)
      : await ctx.runQuery(internal.ownerMfa.verifiedUntil, { subject, sessionId, keyHash: key.hash });
    if (until === null) throw new ConvexError("owner_mfa_required");
  } else {
    if (process.env.ADMIN_TOTP_SECRET !== undefined ||
        !Array.isArray(factorAge) || typeof factorAge[1] !== "number" ||
        !Number.isFinite(factorAge[1]) || factorAge[1] < 0) {
      throw new ConvexError("owner_mfa_required");
    }
  }
  return subject;
}
