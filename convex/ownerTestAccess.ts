import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalAction, internalMutation } from "./_generated/server";
import { verifiedClerkEmail } from "./clerkEmail";

const grantAction = "company.owner_test_access";
const grantResult = v.object({
  companyId: v.id("companies"),
  expiresAt: v.number(),
  created: v.boolean(),
});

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
    const previous = await ctx.db.query("adminAudit").withIndex("by_action", (q) =>
      q.eq("action", grantAction)).take(2);
    if (previous.length > 1) throw new ConvexError("owner_test_grant_conflict");
    const grant = previous[0];
    if (grant) {
      if (grant.actor !== subject || !grant.companyId) throw new ConvexError("owner_test_grant_conflict");
      const companyId = grant.companyId;
      const company = await ctx.db.get(companyId);
      const member = await ctx.db.query("companyMembers").withIndex("by_subject_company", (q) =>
        q.eq("subject", subject).eq("companyId", companyId)).unique();
      if (!company || company.stripeCustomerId || member?.role !== "admin") {
        throw new ConvexError("owner_test_grant_conflict");
      }
      return { companyId: company._id, expiresAt: company.licenseExpiresAt, created: false };
    }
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
