import { defineTable } from "convex/server";
import { v } from "convex/values";

export const billingOffering = v.union(v.literal("annual"), v.literal("voice"));
export const checkoutFailure = v.union(v.literal("expired"), v.literal("payment_failed"));

export const billingTables = {
  affiliatePartners: defineTable({
    code: v.string(),
    enabled: v.boolean(),
  }).index("by_code", ["code"]),

  billingCheckouts: defineTable({
    claimHash: v.string(),
    companyName: v.string(),
    email: v.string(),
    deviceName: v.string(),
    agreementVersion: v.string(),
    agreementAcceptedAt: v.number(),
    deviceLimit: v.number(),
    partnerCode: v.optional(v.string()),
    stripeSessionId: v.optional(v.string()),
    stripeCustomerId: v.optional(v.string()),
    annualSubscriptionId: v.optional(v.string()),
    voiceSubscriptionId: v.optional(v.string()),
    initialInvoiceId: v.optional(v.string()),
    activeAnnualInvoiceId: v.optional(v.string()),
    activeVoiceInvoiceId: v.optional(v.string()),
    companyId: v.optional(v.id("companies")),
    claimedDeviceId: v.optional(v.id("devices")),
    failure: v.optional(checkoutFailure),
  })
    .index("by_claimHash", ["claimHash"])
    .index("by_stripeCustomerId", ["stripeCustomerId"]),

  billingInvoices: defineTable({
    stripeInvoiceId: v.string(),
    stripeSubscriptionId: v.string(),
    stripeCustomerId: v.string(),
    companyId: v.id("companies"),
    offering: billingOffering,
    periodStart: v.number(),
    periodEnd: v.number(),
    amountPaid: v.number(),
    eligibleAmount: v.number(),
    refundedAmount: v.number(),
    disputedAmount: v.number(),
    commissionAmount: v.number(),
    partnerCode: v.optional(v.string()),
  })
    .index("by_stripeInvoiceId", ["stripeInvoiceId"])
    .index("by_partnerCode", ["partnerCode"]),

  billingRefunds: defineTable({
    stripeInvoiceId: v.string(),
    stripeChargeId: v.string(),
    refundedAmount: v.number(),
  }).index("by_stripeInvoiceId_and_stripeChargeId", ["stripeInvoiceId", "stripeChargeId"]),

  billingDisputes: defineTable({
    stripeInvoiceId: v.string(),
    stripeDisputeId: v.string(),
    amount: v.number(),
    status: v.string(),
    lastEventAt: v.number(),
  }).index("by_stripeInvoiceId_and_stripeDisputeId", ["stripeInvoiceId", "stripeDisputeId"]),

  billingActivity: defineTable({
    stripeEventId: v.string(),
    stripeCustomerId: v.string(),
    stripeResourceId: v.string(),
    type: v.string(),
    detail: v.optional(v.string()),
    occurredAt: v.number(),
  }).index("by_stripeEventId", ["stripeEventId"])
    .index("by_stripeCustomerId", ["stripeCustomerId"]),
};
