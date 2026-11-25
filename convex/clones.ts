import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import { deviceSession, resultValidator } from "./accounts";
import { failure, success } from "./responses";
import { cloneStatus } from "./schema";
import { MAX_CLONES_PER_DEVICE, realtimeCycle, voiceCycle } from "./voicePolicy";

async function ownedClone(ctx: MutationCtx | QueryCtx, device: Doc<"devices">, voiceId: string) {
  const id = ctx.db.normalizeId("voiceClones", voiceId);
  const clone = id ? await ctx.db.get(id) : null;
  return clone?.deviceId === device._id ? clone : null;
}

export const beginCreate = internalMutation({
  args: { tokenHash: v.string(), name: v.string(), consent: v.literal(true) },
  returns: resultValidator({ id: v.id("voiceClones") }, "device_revoked", "license_expired", "voice_inactive", "clone_limit"),
  handler: async (ctx, { tokenHash, name }) => {
    const session = await deviceSession(ctx, tokenHash);
    if (!session) return failure("device_revoked");
    const now = Date.now();
    if (session.company.licenseExpiresAt <= now) return failure("license_expired");
    if (!voiceCycle(session.company, now) && !realtimeCycle(session.company, now)) return failure("voice_inactive");
    const deviceId = session.device._id;
    const existing = await ctx.db.query("voiceClones").withIndex("by_deviceId", (q) =>
      q.eq("deviceId", deviceId)).take(MAX_CLONES_PER_DEVICE);
    if (existing.length >= MAX_CLONES_PER_DEVICE) return failure("clone_limit");
    return success({ id: await ctx.db.insert("voiceClones", {
      deviceId, name, status: "processing", consentAt: now, creating: true,
    }) });
  },
});

export const finishCreate = internalMutation({
  args: { id: v.id("voiceClones"), providerId: v.optional(v.string()), status: cloneStatus },
  returns: v.null(),
  handler: async (ctx, { id, providerId, status }) => {
    const clone = await ctx.db.get(id);
    if (clone?.creating) await ctx.db.patch(id, { providerId, status, creating: undefined });
    return null;
  },
});

export const getForRefresh = internalQuery({
  args: { tokenHash: v.string(), voiceId: v.string() },
  returns: resultValidator({ id: v.id("voiceClones"), providerId: v.union(v.string(), v.null()) },
    "device_revoked", "voice_not_found"),
  handler: async (ctx, { tokenHash, voiceId }) => {
    const session = await deviceSession(ctx, tokenHash);
    if (!session) return failure("device_revoked");
    const clone = await ownedClone(ctx, session.device, voiceId);
    if (!clone) return failure("voice_not_found");
    return success({ id: clone._id, providerId: clone.deleting ? null : clone.providerId ?? null });
  },
});

export const updateStatus = internalMutation({
  args: { id: v.id("voiceClones"), status: cloneStatus },
  returns: v.null(),
  handler: async (ctx, { id, status }) => {
    const clone = await ctx.db.get(id);
    if (clone?.providerId && !clone.deleting) await ctx.db.patch(id, { status });
    return null;
  },
});

export const beginDelete = internalMutation({
  args: { tokenHash: v.string(), voiceId: v.string() },
  returns: resultValidator({ id: v.union(v.id("voiceClones"), v.null()), providerId: v.union(v.string(), v.null()) },
    "device_revoked", "voice_pending"),
  handler: async (ctx, { tokenHash, voiceId }) => {
    const session = await deviceSession(ctx, tokenHash);
    if (!session) return failure("device_revoked");
    const clone = await ownedClone(ctx, session.device, voiceId);
    if (!clone) return success({ id: null, providerId: null });
    if (clone.creating) return failure("voice_pending");
    if (!clone.providerId) {
      await ctx.db.delete(clone._id);
      return success({ id: null, providerId: null });
    }
    await ctx.db.patch(clone._id, { deleting: true, status: "processing" });
    return success({ id: clone._id, providerId: clone.providerId });
  },
});

export const finishDelete = internalMutation({
  args: { id: v.id("voiceClones") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const clone = await ctx.db.get(id);
    if (clone?.deleting) await ctx.db.delete(id);
    return null;
  },
});
