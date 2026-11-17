import { defineTable } from "convex/server";
import { v } from "convex/values";

export const affiliateLinkPurpose = v.union(v.literal("signup"), v.literal("invite"), v.literal("recover"));

export const affiliateTables = {
  affiliateLinks: defineTable({
    tokenHash: v.string(),
    purpose: affiliateLinkPurpose,
    code: v.string(),
    email: v.string(),
    name: v.optional(v.string()),
    agreementVersion: v.optional(v.string()),
    agreementAcceptedAt: v.optional(v.number()),
    expiresAt: v.number(),
  })
    .index("by_tokenHash", ["tokenHash"])
    .index("by_code_and_purpose", ["code", "purpose"])
    .index("by_purpose_and_expiresAt", ["purpose", "expiresAt"])
    .index("by_expiresAt", ["expiresAt"]),

  affiliateSessions: defineTable({
    tokenHash: v.string(),
    partnerId: v.id("affiliatePartners"),
    pinVersion: v.number(),
    expiresAt: v.number(),
  })
    .index("by_tokenHash", ["tokenHash"])
    .index("by_expiresAt", ["expiresAt"]),

  affiliateRateLimits: defineTable({
    key: v.string(),
    count: v.number(),
    expiresAt: v.number(),
  })
    .index("by_key", ["key"])
    .index("by_expiresAt", ["expiresAt"]),
};
