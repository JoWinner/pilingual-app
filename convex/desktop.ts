import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { action, internalMutation, internalQuery, mutation, query, type QueryCtx } from "./_generated/server";
import { accountSnapshot, accountValidator, createDevice, deviceSession } from "./accounts";
import { createBillingCheckout, realtimeCheckoutEnabled, realtimeCheckoutOffer } from "./billingHttp";
import { stripeClient } from "./billingStripe";
import { verifiedClerkEmail } from "./clerkEmail";
import { hashCredential } from "./credentials";
import { companyMemberRole } from "./desktopSchema";
import { requirePerson } from "./ownerAuth";

const requestLifetime = 2 * 60 * 60 * 1000;
const inviteLifetime = 24 * 60 * 60 * 1000;
const idArgs = { requestId: v.id("desktopRequests") };

function findMember(ctx: QueryCtx, subject: string, companyId: Id<"companies">) {
  return ctx.db.query("companyMembers").withIndex("by_subject_company", (q) =>
    q.eq("subject", subject).eq("companyId", companyId)).unique();
}

async function validRequest(ctx: QueryCtx, requestId: Id<"desktopRequests">, subject: string) {
  const row = await ctx.db.get(requestId);
  if (!row || row.expiresAt <= Date.now()) throw new ConvexError("desktop_request_expired");
  if (row.subject && row.subject !== subject) throw new ConvexError("desktop_request_unavailable");
  return row;
}

export const start = internalMutation({
  args: {
    claimHash: v.string(), installationHash: v.string(), deviceName: v.string(), agreementVersion: v.string(),
    supportsRealtime: v.optional(v.literal(true)),
  },
  returns: v.union(v.null(), v.object({ requestId: v.id("desktopRequests"), expiresAt: v.number() })),
  handler: async (ctx, args) => {
    const previous = await ctx.db.query("desktopRequests").withIndex("by_claimHash", (q) =>
      q.eq("claimHash", args.claimHash)).unique();
    if (previous) {
      if (previous.installationHash !== args.installationHash || previous.supportsRealtime !== args.supportsRealtime) {
        throw new ConvexError("invalid_request");
      }
      return { requestId: previous._id, expiresAt: previous.expiresAt };
    }
    const now = Date.now();
    const windowStartsAt = Math.floor(now / 60_000) * 60_000;
    const rate = await ctx.db.query("desktopStartLimit").first();
    const count = rate?.windowStartsAt === windowStartsAt ? rate.count + 1 : 1;
    if (count > 300) return null;
    if (rate) await ctx.db.patch(rate._id, { windowStartsAt, count });
    else await ctx.db.insert("desktopStartLimit", { windowStartsAt, count });
    const expiresAt = now + requestLifetime;
    const requestId = await ctx.db.insert("desktopRequests", { ...args, expiresAt });
    return { requestId, expiresAt };
  },
});

export const status = query({
  args: idArgs,
  returns: v.object({
    deviceName: v.string(), checkoutPending: v.boolean(), checkoutFailed: v.boolean(),
    approved: v.boolean(), checkoutAvailable: v.boolean(), realtimeUpdateRequired: v.boolean(),
    realtimeOffer: v.union(v.null(), v.object({
      monthlyAmount: v.number(), minutes: v.number(), deviceLimit: v.number(), termsVersion: v.string(),
    })),
    companies: v.array(v.object({
      id: v.id("companies"), name: v.string(), role: companyMemberRole, active: v.boolean(),
    })),
  }),
  handler: async (ctx, { requestId }) => {
    const { subject } = await requirePerson(ctx);
    const row = await validRequest(ctx, requestId, subject);
    const checkout = row.checkoutId ? await ctx.db.get(row.checkoutId) : null;
    const memberships = await ctx.db.query("companyMembers").withIndex("by_subject_company", (q) =>
      q.eq("subject", subject)).take(100);
    const now = Date.now();
    const companies = await Promise.all(memberships.map(async (membership) => {
      const company = await ctx.db.get(membership.companyId);
      return company ? {
        id: company._id, name: company.name, role: membership.role, active: company.licenseExpiresAt > now,
      } : null;
    }));
    const realtimeEnabled = realtimeCheckoutEnabled();
    const realtimeOffer = row.supportsRealtime ? realtimeCheckoutOffer() : null;
    return {
      deviceName: row.deviceName,
      checkoutPending: Boolean(checkout?.stripeSessionId && !checkout.companyId && !checkout.failure),
      checkoutFailed: Boolean(checkout?.failure),
      approved: Boolean(row.companyId ?? checkout?.companyId),
      checkoutAvailable: !realtimeEnabled || realtimeOffer !== null,
      realtimeUpdateRequired: realtimeEnabled && !row.supportsRealtime,
      realtimeOffer,
      companies: companies.filter((company) => company !== null),
    };
  },
});

export const approve = mutation({
  args: { ...idArgs, companyId: v.id("companies") },
  returns: v.null(),
  handler: async (ctx, { requestId, companyId }) => {
    const { subject } = await requirePerson(ctx);
    const row = await validRequest(ctx, requestId, subject);
    if (row.checkoutId || (row.companyId && row.companyId !== companyId)) {
      throw new ConvexError("desktop_request_unavailable");
    }
    const [member, company] = await Promise.all([findMember(ctx, subject, companyId), ctx.db.get(companyId)]);
    if (!member || !company) throw new ConvexError("company_access_required");
    if (company.licenseExpiresAt <= Date.now()) throw new ConvexError("license_expired");
    await ctx.db.patch(row._id, { subject, companyId });
    return null;
  },
});

export const checkoutRequest = internalQuery({
  args: idArgs,
  returns: v.object({ deviceName: v.string(), agreementVersion: v.string(), supportsRealtime: v.optional(v.literal(true)) }),
  handler: async (ctx, { requestId }) => {
    const { subject } = await requirePerson(ctx);
    const request = await validRequest(ctx, requestId, subject);
    if (request.companyId) throw new ConvexError("desktop_request_unavailable");
    return { deviceName: request.deviceName, agreementVersion: request.agreementVersion, supportsRealtime: request.supportsRealtime };
  },
});

export const checkout = action({
  args: { ...idArgs, companyName: v.string(), partnerCode: v.optional(v.string()),
    checkoutOffering: v.optional(v.literal("realtime")), billingTermsVersion: v.optional(v.string()) },
  returns: v.string(),
  handler: async (ctx, args): Promise<string> => {
    const { subject } = await requirePerson(ctx);
    const companyName = args.companyName.trim();
    const partnerCode = args.partnerCode?.trim().toUpperCase() || undefined;
    if (!companyName || companyName.length > 160 || /[\x00-\x1f\x7f]/.test(companyName) ||
        (partnerCode && !/^[A-Z0-9][A-Z0-9_-]{0,62}$/.test(partnerCode))) throw new ConvexError("invalid_request");
    const { supportsRealtime, ...request } = await ctx.runQuery(internal.desktop.checkoutRequest, { requestId: args.requestId });
    if (realtimeCheckoutEnabled()) {
      if (!supportsRealtime) throw new ConvexError("realtime_update_required");
      if (args.checkoutOffering !== "realtime") throw new ConvexError("realtime_checkout_required");
    }
    const email = await verifiedClerkEmail(subject);
    const result = await createBillingCheckout(ctx, {
      ...request, companyName, email, partnerCode, clerkSubject: subject, desktopRequestId: args.requestId,
      checkoutOffering: args.checkoutOffering,
      billingTermsVersion: args.billingTermsVersion,
      claimHash: await hashCredential("pilingual-clerk-checkout:" + args.requestId),
    });
    return result.url;
  },
});

export const pendingSession = internalQuery({
  args: idArgs,
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { requestId }) => {
    const { subject } = await requirePerson(ctx);
    const row = await validRequest(ctx, requestId, subject);
    const order = row.checkoutId ? await ctx.db.get(row.checkoutId) : null;
    return order?.clerkSubject === subject && !order.failure && !order.companyId ? order.stripeSessionId ?? null : null;
  },
});

export const resumeCheckout = action({
  args: idArgs,
  returns: v.string(),
  handler: async (ctx, { requestId }): Promise<string> => {
    const id: string | null = await ctx.runQuery(internal.desktop.pendingSession, { requestId });
    if (!id) throw new ConvexError("checkout_unavailable");
    const session = await stripeClient().checkout.sessions.retrieve(id);
    if (!session.url || session.status !== "open") throw new ConvexError("checkout_unavailable");
    return session.url;
  },
});

const claimError = v.union(
  v.literal("desktop_request_expired"), v.literal("desktop_request_not_found"),
  v.literal("desktop_request_unavailable"), v.literal("activation_limit"),
  v.literal("license_expired"), v.literal("device_revoked"),
);

export const claim = internalMutation({
  args: { requestId: v.string(), claimHash: v.string(), tokenHash: v.string() },
  returns: v.union(v.null(), claimError, accountValidator),
  handler: async (ctx, { requestId, claimHash, tokenHash }) => {
    const id = ctx.db.normalizeId("desktopRequests", requestId);
    const row = id ? await ctx.db.get(id) : null;
    if (!row || row.claimHash !== claimHash) return "desktop_request_not_found";
    const now = Date.now();
    if (row.expiresAt <= now) return "desktop_request_expired";
    const checkout = row.checkoutId ? await ctx.db.get(row.checkoutId) : null;
    if (checkout?.failure) return "desktop_request_unavailable";
    const companyId = row.companyId ?? checkout?.companyId;
    if (!companyId || !row.subject) return null;
    const [member, company] = await Promise.all([findMember(ctx, row.subject, companyId), ctx.db.get(companyId)]);
    if (!member || !company) return "desktop_request_unavailable";
    if (company.licenseExpiresAt <= now) return "license_expired";
    let device: Doc<"devices"> | null;
    if (row.deviceId) {
      device = await ctx.db.get(row.deviceId);
      if (!device || device.revokedAt !== undefined || device.tokenHash !== tokenHash) return "device_revoked";
    } else {
      device = await ctx.db.query("devices").withIndex("by_company_installation", (q) =>
        q.eq("companyId", companyId).eq("installationHash", row.installationHash)).unique();
      if (device) {
        if (device.revokedAt !== undefined) return "device_revoked";
        if (device.memberId !== member._id) return "desktop_request_unavailable";
        await ctx.db.patch(device._id, { tokenHash, name: row.deviceName, role: member.role });
        device = { ...device, tokenHash, name: row.deviceName, role: member.role };
      } else {
        device = await createDevice(ctx, {
          company, name: row.deviceName, tokenHash, role: member.role,
          agreementVersion: row.agreementVersion, now, installationHash: row.installationHash, memberId: member._id,
        });
      }
      if (!device) return "activation_limit";
      await ctx.db.patch(row._id, { deviceId: device._id });
    }
    return accountSnapshot(ctx, company, device, now);
  },
});

export const issueInvite = internalMutation({
  args: { tokenHash: v.string(), inviteHash: v.string() },
  returns: v.union(v.literal("legacy"), v.literal("device_revoked"), v.literal("forbidden"), v.null()),
  handler: async (ctx, { tokenHash, inviteHash }) => {
    const session = await deviceSession(ctx, tokenHash);
    if (!session) return "device_revoked";
    const { device, company } = session;
    if (device.role !== "admin") return "forbidden";
    if (!company.clerkManaged) return "legacy";
    const previous = await ctx.db.query("companyInvites").withIndex("by_creatorDeviceId", (q) =>
      q.eq("creatorDeviceId", device._id)).unique();
    if (previous) await ctx.db.delete(previous._id);
    await ctx.db.insert("companyInvites", {
      tokenHash: inviteHash, companyId: company._id, creatorDeviceId: device._id,
      expiresAt: Date.now() + inviteLifetime,
    });
    return null;
  },
});

export const acceptInvite = mutation({
  args: { token: v.string() },
  returns: v.string(),
  handler: async (ctx, { token }) => {
    const { subject } = await requirePerson(ctx);
    if (!/^[a-f0-9]{48}$/.test(token)) throw new ConvexError("invalid_invitation");
    const tokenHash = await hashCredential(token);
    const invite = await ctx.db.query("companyInvites").withIndex("by_tokenHash", (q) =>
      q.eq("tokenHash", tokenHash)).unique();
    if (!invite || invite.expiresAt <= Date.now()) throw new ConvexError("invalid_invitation");
    const [creator, company] = await Promise.all([ctx.db.get(invite.creatorDeviceId), ctx.db.get(invite.companyId)]);
    if (!company || !creator || creator.revokedAt !== undefined || creator.role !== "admin" ||
        creator.companyId !== company._id || company.licenseExpiresAt <= Date.now()) throw new ConvexError("invalid_invitation");
    if (!(await findMember(ctx, subject, company._id))) {
      await ctx.db.insert("companyMembers", { companyId: company._id, subject, role: "operator", joinedAt: Date.now() });
      await ctx.db.delete(invite._id);
    }
    return company.name;
  },
});

export const cleanup = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const now = Date.now();
    const [requests, invites] = await Promise.all([
      ctx.db.query("desktopRequests").withIndex("by_expiresAt", (q) => q.lte("expiresAt", now)).take(100),
      ctx.db.query("companyInvites").withIndex("by_expiresAt", (q) => q.lte("expiresAt", now)).take(100),
    ]);
    for (const row of [...requests, ...invites]) await ctx.db.delete(row._id);
    return null;
  },
});
