import { v } from "convex/values";
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { ownerIdentity, ownerMfaGrant, ownerMfaKey } from "./ownerAuth";

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const periodMs = 30_000;
const durationMs = 30 * 60_000;
const attemptWindowMs = 5 * 60_000;
const attemptsAllowed = 5;

function decodeSeed(seed: string) {
  const bytes = new Uint8Array(20);
  let bits = 0;
  let remaining = 0;
  let index = 0;
  for (const char of seed) {
    bits = (bits << 5) | alphabet.indexOf(char);
    remaining += 5;
    if (remaining >= 8) {
      remaining -= 8;
      bytes[index++] = (bits >>> remaining) & 255;
    }
  }
  return bytes;
}

async function matchingStep(seed: string, code: string, now: number) {
  if (!/^\d{6}$/.test(code)) return null;
  const step = Math.floor(now / periodMs);
  const key = await crypto.subtle.importKey("raw", decodeSeed(seed), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  for (const candidate of [step, step - 1, step + 1]) {
    const counter = new DataView(new ArrayBuffer(8));
    counter.setBigUint64(0, BigInt(candidate));
    const digest = new DataView(await crypto.subtle.sign("HMAC", key, counter));
    const offset = digest.getUint8(digest.byteLength - 1) & 15;
    const expected = String((digest.getUint32(offset) & 0x7fff_ffff) % 1_000_000).padStart(6, "0");
    let difference = 0;
    for (let i = 0; i < expected.length; i++) difference |= expected.charCodeAt(i) ^ code.charCodeAt(i);
    if (difference === 0) return candidate;
  }
  return null;
}

const grantLookup = { subject: v.string(), sessionId: v.string(), keyHash: v.string() };

export const verifiedUntil = internalQuery({
  args: grantLookup,
  returns: v.union(v.number(), v.null()),
  handler: (ctx, { subject, sessionId, keyHash }) => ownerMfaGrant(ctx, subject, sessionId, keyHash),
});

export const status = query({
  args: {},
  returns: v.union(v.number(), v.null()),
  handler: async (ctx) => {
    const owner = await ownerIdentity(ctx);
    const key = await ownerMfaKey();
    return key ? ownerMfaGrant(ctx, owner.subject, owner.sessionId, key.hash) : null;
  },
});

export const verify = mutation({
  args: { code: v.string() },
  returns: v.object({
    status: v.union(v.literal("verified"), v.literal("invalid_code"), v.literal("rate_limited"), v.literal("not_configured")),
  }),
  handler: async (ctx, { code }) => {
    const { subject, sessionId } = await ownerIdentity(ctx);
    const key = await ownerMfaKey();
    if (!key) return { status: "not_configured" } as const;
    const now = Date.now();
    const row = await ctx.db.query("ownerMfaAttempts").withIndex("by_subject", (q) => q.eq("subject", subject)).unique();
    const current = row?.keyHash === key.hash ? row : null;
    const windowStartedAt = current && now - current.windowStartedAt < attemptWindowMs ? current.windowStartedAt : now;
    const attempts = current && windowStartedAt === current.windowStartedAt ? current.attempts : 0;
    if (attempts >= attemptsAllowed) return { status: "rate_limited" } as const;
    const step = await matchingStep(key.seed, code, now);
    const lastAcceptedStep = current?.lastAcceptedStep ?? -1;
    const accepted = step !== null && step > lastAcceptedStep;
    const progress = {
      subject, keyHash: key.hash, windowStartedAt, attempts: accepted ? 0 : attempts + 1,
      lastAcceptedStep: accepted ? step : lastAcceptedStep,
    };
    if (row) await ctx.db.patch(row._id, progress);
    else await ctx.db.insert("ownerMfaAttempts", progress);
    if (!accepted) return { status: "invalid_code" } as const;

    const existing = await ctx.db.query("ownerMfaSessions").withIndex("by_subject_session", (q) =>
      q.eq("subject", subject).eq("sessionId", sessionId)).unique();
    const expiresAt = now + durationMs;
    if (existing) await ctx.db.patch(existing._id, { keyHash: key.hash, expiresAt });
    else await ctx.db.insert("ownerMfaSessions", { subject, sessionId, keyHash: key.hash, expiresAt });
    return { status: "verified" } as const;
  },
});

export const lock = mutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const { subject, sessionId } = await ownerIdentity(ctx);
    const grant = await ctx.db.query("ownerMfaSessions").withIndex("by_subject_session", (q) =>
      q.eq("subject", subject).eq("sessionId", sessionId)).unique();
    if (grant) await ctx.db.delete(grant._id);
    return null;
  },
});

export const cleanup = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const expired = await ctx.db.query("ownerMfaSessions").withIndex("by_expiresAt", (q) => q.lte("expiresAt", Date.now())).take(100);
    for (const grant of expired) await ctx.db.delete(grant._id);
    return null;
  },
});
