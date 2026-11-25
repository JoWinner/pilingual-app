import { defineTable } from "convex/server";
import { v } from "convex/values";

export const companyMemberRole = v.union(v.literal("admin"), v.literal("operator"));

export const desktopTables = {
  companyMembers: defineTable({
    companyId: v.id("companies"),
    subject: v.string(),
    role: companyMemberRole,
    joinedAt: v.number(),
  }).index("by_subject_company", ["subject", "companyId"]),
  desktopStartLimit: defineTable({ windowStartsAt: v.number(), count: v.number() }),
  desktopRequests: defineTable({
    claimHash: v.string(),
    installationHash: v.string(),
    deviceName: v.string(),
    agreementVersion: v.string(),
    supportsRealtime: v.optional(v.literal(true)),
    expiresAt: v.number(),
    subject: v.optional(v.string()),
    companyId: v.optional(v.id("companies")),
    checkoutId: v.optional(v.id("billingCheckouts")),
    deviceId: v.optional(v.id("devices")),
  }).index("by_claimHash", ["claimHash"]).index("by_expiresAt", ["expiresAt"]),
  companyInvites: defineTable({
    tokenHash: v.string(),
    companyId: v.id("companies"),
    creatorDeviceId: v.id("devices"),
    expiresAt: v.number(),
  }).index("by_tokenHash", ["tokenHash"]).index("by_expiresAt", ["expiresAt"])
    .index("by_creatorDeviceId", ["creatorDeviceId"]),
};
