import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalAction, internalMutation, type MutationCtx } from "./_generated/server";
import { verifiedClerkEmail } from "./clerkEmail";
import { DEMO_REALTIME_MS, realtimeRelaySecret, realtimeRelayUrl } from "./voicePolicy";

const grantAction = "company.owner_test_access";
const demoAction = "company.owner_realtime_demo";
const demoAvailabilityMs = 7 * 86_400_000;
const grantResult = v.object({
  companyId: v.id("companies"),
  expiresAt: v.number(),
  created: v.boolean(),
});
const demoResult = v.object({
  companyId: v.id("companies"), startsAt: v.number(), expiresAt: v.number(), created: v.boolean(),
});
type DemoGrant = {
  companyId: Id<"companies">; startsAt: number; expiresAt: number; created: boolean;
};

async function existingOwnerTestCompany(ctx: MutationCtx, subject: string) {
  const [grant, duplicate] = await ctx.db.query("adminAudit").withIndex("by_action", (q) =>
    q.eq("action", grantAction)).take(2);
  if (!grant) return null;
  if (duplicate || grant.actor !== subject || !grant.companyId) throw new ConvexError("owner_test_grant_conflict");
  const companyId = grant.companyId;
  const [company, member] = await Promise.all([
    ctx.db.get(companyId),
    ctx.db.query("companyMembers").withIndex("by_subject_company", (q) =>
      q.eq("subject", subject).eq("companyId", companyId)).unique(),
  ]);
  if (!company || company.stripeCustomerId || member?.role !== "admin") {
    throw new ConvexError("owner_test_grant_conflict");
  }
  return company;
}

// Deployment-operator maintenance only. There is no public grant endpoint.
export const grant = internalAction({
  args: {},
  returns: grantResult,
  handler: async (ctx): Promise<{ companyId: Id<"companies">; expiresAt: number; created: boolean }> => {
    const subject = process.env.ADMIN_OWNER_SUBJECT?.trim();
    if (!subject) throw new ConvexError("owner_not_configured");
    const email = await verifiedClerkEmail(subject);
    return ctx.runMutation(internal.ownerTestAccess.commit, { subject, email });
  },
});

export const commit = internalMutation({
  args: { subject: v.string(), email: v.string() },
  returns: grantResult,
  handler: async (ctx, { subject, email }) => {
    if (!process.env.ADMIN_OWNER_SUBJECT || subject !== process.env.ADMIN_OWNER_SUBJECT) {
      throw new ConvexError("owner_access_required");
    }
    const company = await existingOwnerTestCompany(ctx, subject);
    if (company) return { companyId: company._id, expiresAt: company.licenseExpiresAt, created: false };
    const now = Date.now();
    const expiresAt = now + 30 * 86_400_000;
    const companyId = await ctx.db.insert("companies", {
      name: "Pilingual Owner Test", contactEmail: email, clerkManaged: true,
      deviceLimit: 3, licenseExpiresAt: expiresAt, voiceStartsAt: now, voiceExpiresAt: expiresAt,
    });
    await ctx.db.insert("companyMembers", { companyId, subject, role: "admin", joinedAt: now });
    await ctx.db.insert("adminAudit", {
      actor: subject, action: grantAction, companyId, occurredAt: now,
      reason: "Owner requested a complimentary 30-day installer test pass, with standard voice allowance and three PCs.",
    });
    return { companyId, expiresAt, created: true };
  },
});

export const grantRealtimeDemo = internalAction({
  args: {},
  returns: demoResult,
  handler: async (ctx): Promise<DemoGrant> => {
    const subject = process.env.ADMIN_OWNER_SUBJECT?.trim();
    if (!subject) throw new ConvexError("owner_not_configured");
    await verifiedClerkEmail(subject);
    return ctx.runMutation(internal.ownerTestAccess.commitRealtimeDemo, { subject });
  },
});

export const commitRealtimeDemo = internalMutation({
  args: { subject: v.string() },
  returns: demoResult,
  handler: async (ctx, { subject }): Promise<DemoGrant> => {
    if (subject !== process.env.ADMIN_OWNER_SUBJECT?.trim()) throw new ConvexError("owner_access_required");
    const company = await existingOwnerTestCompany(ctx, subject);
    if (!company) throw new ConvexError("owner_test_grant_required");
    if (company.realtimeDemo) return { companyId: company._id, ...company.realtimeDemo, created: false };
    if (company.realtimeStartsAt !== undefined || company.realtimeExpiresAt !== undefined) {
      throw new ConvexError("owner_test_grant_conflict");
    }
    const startsAt = Date.now();
    if (company.licenseExpiresAt <= startsAt) throw new ConvexError("owner_test_access_expired");
    const demoSecret = realtimeRelaySecret(true);
    if (!realtimeRelayUrl(true) || !demoSecret || demoSecret === realtimeRelaySecret()) {
      throw new ConvexError("demo_relay_not_configured");
    }
    const expiresAt = Math.min(company.licenseExpiresAt, startsAt + demoAvailabilityMs);
    await ctx.db.patch(company._id, { realtimeDemo: { startsAt, expiresAt } });
    await ctx.db.insert("adminAudit", {
      actor: subject, action: demoAction, companyId: company._id, occurredAt: startsAt,
      reason: "Granted a complimentary five-minute shared live translation demo to the owner test company.",
    });
    return { companyId: company._id, startsAt, expiresAt, created: true };
  },
});

// One operator-only handoff restores time spent verifying this release, once.
export const finalizeRealtimeDemo = internalMutation({
  args: {},
  returns: v.object({ restoredMs: v.number(), remainingMs: v.number() }),
  handler: async (ctx) => {
    const subject = process.env.ADMIN_OWNER_SUBJECT?.trim();
    if (!subject) throw new ConvexError("owner_not_configured");
    const company = await existingOwnerTestCompany(ctx, subject);
    const now = Date.now();
    if (!company?.realtimeDemo || company.realtimeDemo.expiresAt <= now) {
      throw new ConvexError("demo_inactive");
    }
    const usage = await ctx.db.query("realtimeUsage").withIndex("by_companyId_and_periodStart", (q) =>
      q.eq("companyId", company._id).eq("periodStart", company.realtimeDemo!.startsAt)).unique();
    const action = demoAction + ".handoff";
    const receipt = await ctx.db.query("adminAudit").withIndex("by_action", (q) => q.eq("action", action)).unique();
    if (receipt) return { restoredMs: 0, remainingMs: Math.max(0, DEMO_REALTIME_MS - (usage?.reservedMs ?? 0)) };
    const leases = await ctx.db.query("realtimeLeases").withIndex("by_companyId_and_callId", (q) =>
      q.eq("companyId", company._id)).take(101);
    if (leases.length > 100 || leases.some((lease) => lease.closedAt === undefined && lease.expiresAt > now)) {
      throw new ConvexError("demo_call_active");
    }
    const restoredMs = usage?.reservedMs ?? 0;
    if (usage) await ctx.db.patch(usage._id, { reservedMs: 0 });
    await ctx.db.insert("adminAudit", { actor: subject, action, companyId: company._id, occurredAt: now,
      reason: `Restored ${restoredMs} ms consumed by release verification before handing over the five-minute owner demo.` });
    return { restoredMs, remainingMs: DEMO_REALTIME_MS };
  },
});

export const expirePendingSignIn = internalMutation({
  args: { requestId: v.id("desktopRequests") },
  returns: v.null(),
  handler: async (ctx, { requestId }) => {
    const row = await ctx.db.get(requestId);
    const subject = process.env.ADMIN_OWNER_SUBJECT;
    if (!subject || row?.subject !== subject) throw new ConvexError("owner_access_required");
    const checkout = row.checkoutId ? await ctx.db.get(row.checkoutId) : null;
    if (row.companyId || row.deviceId || checkout?.companyId ||
        (row.checkoutId && checkout?.failure !== "expired")) {
      throw new ConvexError("checkout_not_expired");
    }
    const now = Date.now();
    if (row.expiresAt <= now) return null;
    await ctx.db.patch(row._id, { expiresAt: now });
    await ctx.db.insert("adminAudit", {
      actor: subject, action: "desktop.owner_test_restart", occurredAt: now,
      reason: "Owner requested a complimentary test pass. Restart sign-in after the unpaid checkout expired.",
    });
    return null;
  },
});
