import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { billingTables } from "./billingSchema";
import { affiliateTables } from "./affiliateSchema";
import { settlementTables } from "./settlementSchema";
import { adminTables } from "./adminSchema";
import { desktopTables } from "./desktopSchema";

export const deviceRole = v.union(v.literal("admin"), v.literal("operator"));
export const cloneStatus = v.union(v.literal("ready"), v.literal("processing"), v.literal("failed"));
export const voiceModel = v.union(v.literal("drama-3"), v.literal("s2.1-pro"));

export default defineSchema({
  ...billingTables,
  ...adminTables,
  ...desktopTables,
  ...affiliateTables,
  ...settlementTables,
  companies: defineTable({
    name: v.string(),
    contactEmail: v.optional(v.string()),
    agreementVersion: v.optional(v.string()),
    agreementAcceptedAt: v.optional(v.number()),
    stripeCustomerId: v.optional(v.string()),
    clerkManaged: v.optional(v.boolean()),
    deviceLimit: v.number(),
    licenseExpiresAt: v.number(),
    voiceStartsAt: v.optional(v.number()),
    voiceExpiresAt: v.optional(v.number()),
    realtimeStartsAt: v.optional(v.number()),
    realtimeExpiresAt: v.optional(v.number()),
    realtimeDemo: v.optional(v.object({ startsAt: v.number(), expiresAt: v.number() })),
  })
    .index("by_stripeCustomerId", ["stripeCustomerId"])
    .index("by_contactEmail", ["contactEmail"])
    .index("by_licenseExpiresAt", ["licenseExpiresAt"])
    .searchIndex("search_name", { searchField: "name" }),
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
    installationHash: v.optional(v.string()),
    memberId: v.optional(v.id("companyMembers")),
    name: v.string(),
    role: deviceRole,
    agreementVersion: v.string(),
    agreementAcceptedAt: v.number(),
    revokedAt: v.optional(v.number()),
  })
    .index("by_tokenHash", ["tokenHash"])
    .index("by_company_installation", ["companyId", "installationHash"])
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
  })
    .index("by_companyId_and_cycleStartsAt", ["companyId", "cycleStartsAt"])
    .index("by_usedBytes", ["usedBytes"]),
  voiceRequests: defineTable({
    companyId: v.id("companies"),
    requestId: v.string(),
    cycleStartsAt: v.number(),
    byteCount: v.number(),
  }).index("by_companyId_and_requestId", ["companyId", "requestId"]),
  realtimeUsage: defineTable({
    companyId: v.id("companies"),
    periodStart: v.number(),
    reservedMs: v.number(),
  }).index("by_companyId_and_periodStart", ["companyId", "periodStart"]),
  realtimeLeases: defineTable({
    companyId: v.id("companies"),
    deviceId: v.id("devices"),
    callId: v.string(),
    periodStart: v.number(),
    localLanguage: v.string(),
    callerLanguage: v.string(),
    voiceId: v.string(),
    sequence: v.number(),
    demo: v.optional(v.literal(true)),
    expiresAt: v.number(),
    remainingMs: v.number(),
    closedAt: v.optional(v.number()),
  }).index("by_companyId_and_callId", ["companyId", "callId"]),
});
