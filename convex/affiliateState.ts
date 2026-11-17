import { paginationOptsValidator } from "convex/server";
import { v, ConvexError, type Infer } from "convex/values";
import { requirePerson } from "./ownerAuth";
import { internalMutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { affiliateLinkPurpose } from "./affiliateSchema";
import {
  AFFILIATE_AGREEMENT_VERSION, affiliateEmail, INVITE_LINK_MS,
} from "./affiliatePolicy";
import { affiliateEarnings, affiliateEarningsValidator } from "./settlement";

const minute = 60_000;
const limits = {
  availability: { global: 180, target: 12, window: minute },
  signup: { global: 40, target: 4, window: 20 * minute },
  verify: { global: 120, target: 6, window: minute },
};
type RateOperation = keyof typeof limits;
type DbCtx = QueryCtx | MutationCtx;

async function allow(ctx: MutationCtx, operation: RateOperation, targets: string[]) {
  const now = Date.now();
  const { global, target, window } = limits[operation];
  const keys = [
    { key: operation, max: global },
    ...targets.map((value) => ({ key: `${operation}:${value}`, max: target })),
  ];
  const buckets = await Promise.all(keys.map(async ({ key, max }) => {
    const row = await ctx.db.query("affiliateRateLimits").withIndex("by_key", (q) => q.eq("key", key)).unique();
    return { row, key, max, count: row && row.expiresAt > now ? row.count : 0 };
  }));
  if (buckets.some(({ count, max }) => count >= max)) return false;

  for (const { row, key, count } of buckets) {
    if (row) {
      await ctx.db.patch(row._id, { count: count + 1, expiresAt: count ? row.expiresAt : now + window });
    } else {
      await ctx.db.insert("affiliateRateLimits", { key, count: 1, expiresAt: now + window });
    }
  }
  return true;
}

function getPartner(ctx: DbCtx, code: string) {
  return ctx.db.query("affiliatePartners").withIndex("by_code", (q) => q.eq("code", code)).unique();
}

function getLink(ctx: DbCtx, code: string, purpose: Infer<typeof affiliateLinkPurpose>) {
  return ctx.db.query("affiliateLinks").withIndex("by_code_and_purpose", (q) =>
    q.eq("code", code).eq("purpose", purpose)).unique();
}

function linkByToken(ctx: DbCtx, tokenHash: string) {
  return ctx.db.query("affiliateLinks").withIndex("by_tokenHash", (q) => q.eq("tokenHash", tokenHash)).unique();
}

async function codeInUse(ctx: DbCtx, code: string) {
  const [partner, invoice, checkout] = await Promise.all([
    getPartner(ctx, code),
    ctx.db.query("billingInvoices").withIndex("by_partnerCode", (q) => q.eq("partnerCode", code)).first(),
    ctx.db.query("billingCheckouts").withIndex("by_partnerCode", (q) => q.eq("partnerCode", code)).first(),
  ]);
  return Boolean(partner || invoice || checkout);
}

export const availability = internalMutation({
  args: { code: v.string(), alternative: v.string() },
  returns: v.union(v.null(), v.object({ available: v.boolean(), alternative: v.optional(v.string()) })),
  handler: async (ctx, { code, alternative }) => {
    if (!await allow(ctx, "availability", [code])) return null;
    const [issued, link] = await Promise.all([codeInUse(ctx, code), getLink(ctx, code, "signup")]);
    if (!issued && (!link || link.expiresAt <= Date.now())) return { available: true };
    const [alternativeIssued, alternativeLink] = await Promise.all([
      codeInUse(ctx, alternative), getLink(ctx, alternative, "signup"),
    ]);
    return {
      available: false,
      ...(!alternativeIssued && (!alternativeLink || alternativeLink.expiresAt <= Date.now()) && { alternative }),
    };
  },
});

export const prepareInvite = internalMutation({
  args: { tokenHash: v.string(), code: v.string(), email: v.string(), actor: v.string(), reason: v.string() },
  returns: v.null(),
  handler: async (ctx, { actor, reason, ...invite }) => {
    const partner = await getPartner(ctx, invite.code);
    if (!partner || partner.verifiedAt !== undefined) throw new ConvexError("legacy_partner_required");
    const existing = await getLink(ctx, invite.code, "invite");
    const now = Date.now();
    const data = { ...invite, purpose: "invite" as const, expiresAt: now + INVITE_LINK_MS };
    if (existing) await ctx.db.replace(existing._id, data);
    else await ctx.db.insert("affiliateLinks", data);
    await ctx.db.insert("adminAudit", {
      actor, action: "affiliate.invite", reason, partnerCode: invite.code, occurredAt: now,
    });
    return null;
  },
});

export const discardLink = internalMutation({
  args: { tokenHash: v.string() },
  returns: v.null(),
  handler: async (ctx, { tokenHash }) => {
    const link = await linkByToken(ctx, tokenHash);
    if (link) await ctx.db.delete(link._id);
    return null;
  },
});

const clerkLinkFields = { clerkIdentity: v.string(), email: v.string() };
const clearedPin = { pinHash: undefined, pinSalt: undefined, pinVersion: undefined };

function linkedAccounts(ctx: DbCtx, clerkIdentity: string) {
  return ctx.db.query("affiliatePartners").withIndex("by_clerkIdentity", (q) => q.eq("clerkIdentity", clerkIdentity));
}

export const permitClerkLink = internalMutation({
  args: { clerkIdentity: v.string(), operation: v.union(v.literal("signup"), v.literal("verify")) },
  returns: v.boolean(),
  handler: (ctx, { operation, clerkIdentity }) => allow(ctx, operation, [clerkIdentity]),
});

export const registerClerk = internalMutation({
  args: { ...clerkLinkFields, code: v.string(), name: v.string(), agreementVersion: v.string() },
  returns: v.union(v.literal("ok"), v.literal("affiliate_already_registered"), v.literal("code_unavailable")),
  handler: async (ctx, args) => {
    const sameCode = await getPartner(ctx, args.code);
    if (sameCode?.clerkIdentity === args.clerkIdentity) return "ok";
    if (await linkedAccounts(ctx, args.clerkIdentity).first()) return "affiliate_already_registered";
    const [issued, pending] = await Promise.all([codeInUse(ctx, args.code), getLink(ctx, args.code, "signup")]);
    const now = Date.now();
    if (issued || (pending && pending.expiresAt > now)) return "code_unavailable";
    await ctx.db.insert("affiliatePartners", { ...args, verifiedAt: now, agreementAcceptedAt: now, enabled: true });
    return "ok";
  },
});

export const linkClerk = internalMutation({
  args: { ...clerkLinkFields, code: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { code, email, clerkIdentity }) => {
    const partner = await getPartner(ctx, code);
    if (!partner) return false;
    if (partner.clerkIdentity) return partner.clerkIdentity === clerkIdentity;
    if (partner.verifiedAt === undefined || affiliateEmail(partner.email) !== email) return false;
    await ctx.db.patch(partner._id, { clerkIdentity, ...clearedPin });
    return true;
  },
});

export const redeemClerkLink = internalMutation({
  args: { ...clerkLinkFields, tokenHash: v.string() },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { tokenHash, clerkIdentity, email }) => {
    const link = await linkByToken(ctx, tokenHash);
    const now = Date.now();
    if (!link || link.expiresAt <= now || affiliateEmail(link.email) !== email || link.purpose === "recover") return null;
    const fields = {
      clerkIdentity, email, verifiedAt: now, agreementVersion: AFFILIATE_AGREEMENT_VERSION, agreementAcceptedAt: now,
    };

    if (link.purpose === "signup") {
      if (!link.name || await codeInUse(ctx, link.code)) return null;
      await ctx.db.insert("affiliatePartners", { ...fields, name: link.name, code: link.code, enabled: true });
    } else {
      const partner = await getPartner(ctx, link.code);
      if (!partner || partner.clerkIdentity || partner.verifiedAt !== undefined) return null;
      await ctx.db.patch(partner._id, { ...fields, ...clearedPin });
    }

    await ctx.db.delete(link._id);
    return link.code;
  },
});

export const profile = query({
  args: {},
  returns: v.object({ accounts: v.array(v.object({ code: v.string(), enabled: v.boolean() })) }),
  handler: async (ctx) => {
    const identity = await requirePerson(ctx);
    const accounts = await linkedAccounts(ctx, identity.tokenIdentifier).take(100);
    return { accounts: accounts.map(({ code, enabled }) => ({ code, enabled })) };
  },
});

export const earnings = query({
  args: { code: v.string(), paginationOpts: paginationOptsValidator },
  returns: affiliateEarningsValidator,
  handler: async (ctx, { code, paginationOpts }): Promise<Infer<typeof affiliateEarningsValidator>> => {
    const identity = await requirePerson(ctx);
    if (code.length > 63) throw new ConvexError("affiliate_access_required");
    const partner = await getPartner(ctx, code);
    if (partner?.clerkIdentity !== identity.tokenIdentifier) throw new ConvexError("affiliate_access_required");
    return affiliateEarnings(ctx, partner.code, paginationOpts);
  },
});

export const cleanupExpired = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    for (const table of ["affiliateLinks", "affiliateSessions", "affiliateRateLimits"] as const) {
      const expired = await ctx.db.query(table).withIndex("by_expiresAt", (q) => q.lte("expiresAt", Date.now())).take(1_000);
      for (const item of expired) await ctx.db.delete(item._id);
    }
    return null;
  },
});
