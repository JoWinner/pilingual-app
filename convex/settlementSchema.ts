import { defineTable } from "convex/server";
import { v } from "convex/values";
import { billingOffering } from "./billingSchema";

export const allocationFields = {
  invoiceId: v.id("billingInvoices"),
  stripeInvoiceId: v.string(),
  offering: billingOffering,
  amount: v.number(),
};

const draftStatus = v.union(v.literal("prepared"), v.literal("recorded"), v.literal("cancelled"));

export const settlementTables = {
  affiliateCommissionPositions: defineTable({
    invoiceId: v.id("billingInvoices"),
    stripeInvoiceId: v.string(),
    code: v.string(),
    offering: billingOffering,
    date: v.number(),
    earned: v.number(),
    held: v.number(),
    reversed: v.number(),
    settled: v.number(),
    due: v.number(),
    debt: v.number(),
  }).index("by_invoiceId", ["invoiceId"])
    .index("by_code_and_date", ["code", "date"])
    .index("by_code_and_due", ["code", "due"])
    .index("by_code_and_debt", ["code", "debt"]),

  affiliateBalances: defineTable({
    code: v.string(),
    earned: v.number(),
    held: v.number(),
    paid: v.number(),
    debt: v.number(),
    revision: v.number(),
  }).index("by_code", ["code"]),

  affiliatePayoutDrafts: defineTable({
    code: v.string(),
    createdAt: v.number(),
    status: draftStatus,
    revision: v.number(),
    amount: v.number(),
    lines: v.array(v.object(allocationFields)),
    payoutId: v.optional(v.id("affiliatePayouts")),
  }).index("by_code_and_status", ["code", "status"]),

  affiliatePayouts: defineTable({
    code: v.string(),
    reference: v.string(),
    referenceKey: v.string(),
    amount: v.number(),
    date: v.number(),
  }).index("by_code", ["code"])
    .index("by_referenceKey", ["referenceKey"]),

  affiliatePayoutAllocations: defineTable({
    payoutId: v.id("affiliatePayouts"),
    ...allocationFields,
  }).index("by_payoutId", ["payoutId"])
    .index("by_invoiceId", ["invoiceId"]),

  settlementMigration: defineTable({
    key: v.literal("affiliate-commission-v1"),
    cursor: v.union(v.string(), v.null()),
    ready: v.boolean(),
  }).index("by_key", ["key"]),
};
