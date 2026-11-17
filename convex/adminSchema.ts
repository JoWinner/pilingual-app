import { defineTable } from "convex/server";
import { v } from "convex/values";

export const adminTables = {
  ownerMfaSessions: defineTable({
    subject: v.string(),
    sessionId: v.string(),
    keyHash: v.string(),
    expiresAt: v.number(),
  }).index("by_subject_session", ["subject", "sessionId"]).index("by_expiresAt", ["expiresAt"]),
  ownerMfaAttempts: defineTable({
    subject: v.string(),
    keyHash: v.string(),
    windowStartedAt: v.number(),
    attempts: v.number(),
    lastAcceptedStep: v.number(),
  }).index("by_subject", ["subject"]),
  adminAudit: defineTable({
    actor: v.string(),
    action: v.string(),
    reason: v.string(),
    occurredAt: v.number(),
    companyId: v.optional(v.id("companies")),
    partnerCode: v.optional(v.string()),
  })
    .index("by_actor", ["actor"])
    .index("by_action", ["action"])
    .index("by_company", ["companyId"])
    .index("by_partner", ["partnerCode"]),
  voiceFailureDays: defineTable({
    companyId: v.id("companies"),
    day: v.number(),
    count: v.number(),
  }).index("by_company_day", ["companyId", "day"]),
};
