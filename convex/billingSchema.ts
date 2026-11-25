import { defineTable } from "convex/server";
import { v } from "convex/values";

export const billingOffering = v.union(v.literal("annual"), v.literal("voice"), v.literal("realtime"));
export const checkoutFailure = v.union(v.literal("expired"), v.literal("payment_failed"));

export const billingTables = {
  affiliatePartners: defineTable({
    code: v.string(),
    enabled: v.boolean(),
    name: v.optional(v.string()),
    email: v.optional(v.string()),
    verifiedAt: v.optional(v.number()),
    agreementVersion: v.optional(v.string()),
    agreementAcceptedAt: v.optional(v.number()),
    clerkIdentity: v.optional(v.string()),
    pinHash: v.optional(v.string()),
    pinSalt: v.optional(v.string()),
    pinVersion: v.optional(v.number()),
  })
    .index("by_code", ["code"])
    .index("by_clerkIdentity", ["clerkIdentity"])
    .index("by_enabled", ["enabled"])
    .index("by_verifiedAt", ["verifiedAt"]),

  billingCheckouts: defineTable({
    clerkSubject: v.optional(v.string()),
    desktopRequestId: v.optional(v.id("desktopRequests")),
    claimHash: v.string(),
    companyName: v.string(),
    email: v.string(),
    deviceName: v.string(),
    agreementVersion: v.string(),
    agreementAcceptedAt: v.number(),
    deviceLimit: v.number(),
    checkoutOffering: v.optional(v.literal("realtime")),
    billingTermsVersion: v.optional(v.string()),
    partnerCode: v.optional(v.string()),
    stripeSessionId: v.optional(v.string()),
    stripeCustomerId: v.optional(v.string()),
    annualSubscriptionId: v.optional(v.string()),
    voiceSubscriptionId: v.optional(v.string()),
    realtimeSubscriptionId: v.optional(v.string()),
    initialInvoiceId: v.optional(v.string()),
    activeAnnualInvoiceId: v.optional(v.string()),
    activeVoiceInvoiceId: v.optional(v.string()),
    companyId: v.optional(v.id("companies")),
    claimedDeviceId: v.optional(v.id("devices")),
    failure: v.optional(checkoutFailure),
  })
    .index("by_claimHash", ["claimHash"])
    .index("by_stripeCustomerId", ["stripeCustomerId"])
    .index("by_stripeSessionId", ["stripeSessionId"])
    .index("by_failure", ["failure"])
    .index("by_failure_and_companyId", ["failure", "companyId"])
    .index("by_partnerCode", ["partnerCode"]),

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
    paidAt: v.optional(v.number()),
    refundedAmount: v.number(),
    disputedAmount: v.number(),
    commissionAmount: v.number(),
    partnerCode: v.optional(v.string()),
  })
    .index("by_stripeInvoiceId", ["stripeInvoiceId"])
    .index("by_partnerCode", ["partnerCode"])
    .index("by_companyId", ["companyId"]),

  billingRefunds: defineTable({
    stripeInvoiceId: v.string(),
    stripeChargeId: v.string(),
    refundedAmount: v.number(),
    chargeAmount: v.optional(v.number()),
  })
    .index("by_stripeInvoiceId_and_stripeChargeId", ["stripeInvoiceId", "stripeChargeId"])
    .index("by_stripeChargeId", ["stripeChargeId"]),

  billingDisputes: defineTable({
    stripeInvoiceId: v.string(),
    stripeDisputeId: v.string(),
    stripeChargeId: v.optional(v.string()),
    amount: v.number(),
    chargeAmount: v.optional(v.number()),
    status: v.string(),
    lastEventAt: v.number(),
  })
    .index("by_stripeInvoiceId_and_stripeDisputeId", ["stripeInvoiceId", "stripeDisputeId"])
    .index("by_stripeDisputeId", ["stripeDisputeId"]),

  billingActivity: defineTable({
    stripeEventId: v.string(),
    stripeCustomerId: v.string(),
    stripeResourceId: v.string(),
    type: v.string(),
    detail: v.optional(v.string()),
    occurredAt: v.number(),
  }).index("by_stripeEventId", ["stripeEventId"])
    .index("by_stripeCustomerId", ["stripeCustomerId"])
    .index("by_type", ["type"])
    .index("by_stripeResourceId", ["stripeResourceId"]),
};
