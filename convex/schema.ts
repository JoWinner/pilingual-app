import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { billingTables } from "./billingSchema";

export const deviceRole = v.union(v.literal("admin"), v.literal("operator"));
export const cloneStatus = v.union(v.literal("ready"), v.literal("processing"), v.literal("failed"));
export const voiceModel = v.union(v.literal("drama-3"), v.literal("s2.1-pro"));

export default defineSchema({
  ...billingTables,
  companies: defineTable({
    name: v.string(),
    contactEmail: v.optional(v.string()),
    agreementVersion: v.optional(v.string()),
    agreementAcceptedAt: v.optional(v.number()),
    stripeCustomerId: v.optional(v.string()),
    deviceLimit: v.number(),
    licenseExpiresAt: v.number(),
    voiceStartsAt: v.optional(v.number()),
    voiceExpiresAt: v.optional(v.number()),
  }).index("by_stripeCustomerId", ["stripeCustomerId"]),
  activationCodes: defineTable({
    companyId: v.id("companies"),
    codeHash: v.string(),
    role: deviceRole,
    usedAt: v.optional(v.number()),
    expiresAt: v.optional(v.number()),
    revokedAt: v.optional(v.number()),
  })
    .index("by_codeHash", ["codeHash"])
    .index("by_companyId_and_role_and_revokedAt", ["companyId", "role", "revokedAt"]),
  devices: defineTable({
    companyId: v.id("companies"),
    tokenHash: v.string(),
    name: v.string(),
    role: deviceRole,
    agreementVersion: v.string(),
    agreementAcceptedAt: v.number(),
    revokedAt: v.optional(v.number()),
  })
    .index("by_tokenHash", ["tokenHash"])
    .index("by_companyId_and_revokedAt", ["companyId", "revokedAt"]),
  voiceClones: defineTable({
    deviceId: v.id("devices"),
    name: v.string(),
    status: cloneStatus,
    consentAt: v.number(),
    providerId: v.optional(v.string()),
    creating: v.optional(v.boolean()),
    deleting: v.optional(v.boolean()),
  }).index("by_deviceId", ["deviceId"]),
  voiceCalls: defineTable({
    deviceId: v.id("devices"),
    callId: v.string(),
    model: voiceModel,
  }).index("by_deviceId_and_callId", ["deviceId", "callId"]),
  voiceUsage: defineTable({
    companyId: v.id("companies"),
    cycleStartsAt: v.number(),
    usedBytes: v.number(),
  }).index("by_companyId_and_cycleStartsAt", ["companyId", "cycleStartsAt"]),
  voiceRequests: defineTable({
    companyId: v.id("companies"),
    requestId: v.string(),
    cycleStartsAt: v.number(),
    byteCount: v.number(),
  }).index("by_companyId_and_requestId", ["companyId", "requestId"]),
});
