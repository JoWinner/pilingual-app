import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { deviceSession, resultValidator } from "./accounts";
import { failure, success } from "./responses";
import { voiceModel } from "./schema";
import {
  DRAMA_PROMOTION_END, MAX_SPEECH_BYTES, MONTHLY_REALTIME_PREVIEW_BYTES, MONTHLY_VOICE_BYTES,
  realtimeCycle, voiceCycle, voiceModelAt,
} from "./voicePolicy";

export const reserve = internalMutation({
  args: {
    tokenHash: v.string(), requestId: v.string(), callId: v.string(), byteCount: v.number(),
    voiceId: v.string(), standardVoiceId: v.union(v.string(), v.null()), preview: v.optional(v.boolean()),
  },
  returns: resultValidator({ model: voiceModel, providerId: v.string() }, "device_revoked", "license_expired",
    "voice_inactive", "voice_not_found", "voice_unavailable", "request_duplicate", "voice_limit_reached", "invalid_request"),
  handler: async (ctx, args) => {
    const session = await deviceSession(ctx, args.tokenHash);
    if (!session) return failure("device_revoked");
    const { device, company } = session;
    const now = Date.now();
    if (company.licenseExpiresAt <= now) return failure("license_expired");
    const realtime = company.realtimeStartsAt !== undefined;
    const cycle = realtime ? args.preview && realtimeCycle(company, now) : voiceCycle(company, now);
    if (!cycle) return failure("voice_inactive");
    if (!Number.isInteger(args.byteCount) || args.byteCount <= 0 || args.byteCount > MAX_SPEECH_BYTES) {
      return failure("invalid_request");
    }

    const replay = await ctx.db.query("voiceRequests").withIndex("by_companyId_and_requestId", (q) =>
      q.eq("companyId", company._id).eq("requestId", args.requestId)).unique();
    if (replay) return failure("request_duplicate");

    let providerId = args.standardVoiceId;
    if (args.voiceId !== "standard") {
      const id = ctx.db.normalizeId("voiceClones", args.voiceId);
      const clone = id ? await ctx.db.get(id) : null;
      if (clone?.deviceId !== device._id || clone.status !== "ready" || clone.deleting || !clone.providerId) {
        return failure("voice_not_found");
      }
      providerId = clone.providerId;
    }
    if (!providerId) return failure("voice_unavailable");

    const usage = await ctx.db.query("voiceUsage").withIndex("by_companyId_and_cycleStartsAt", (q) =>
      q.eq("companyId", company._id).eq("cycleStartsAt", cycle.startsAt)).unique();
    const usedBytes = (usage?.usedBytes ?? 0) + args.byteCount;
    if (usedBytes > (realtime ? MONTHLY_REALTIME_PREVIEW_BYTES : MONTHLY_VOICE_BYTES)) return failure("voice_limit_reached");

    const call = await ctx.db.query("voiceCalls").withIndex("by_deviceId_and_callId", (q) =>
      q.eq("deviceId", device._id).eq("callId", args.callId)).unique();
    // A reused call ID cannot extend the introductory rate past the provider's cutoff.
    const model = realtime || now >= DRAMA_PROMOTION_END ? "s2.1-pro" : call?.model ?? voiceModelAt(now);
    if (!call) await ctx.db.insert("voiceCalls", { deviceId: device._id, callId: args.callId, model });
    if (usage) await ctx.db.patch(usage._id, { usedBytes });
    else await ctx.db.insert("voiceUsage", { companyId: company._id, cycleStartsAt: cycle.startsAt, usedBytes });
    await ctx.db.insert("voiceRequests", {
      companyId: company._id, requestId: args.requestId, cycleStartsAt: cycle.startsAt, byteCount: args.byteCount,
    });
    return success({ model, providerId });
  },
});

export const recordProviderFailure = internalMutation({
  args: { tokenHash: v.string() },
  returns: v.null(),
  handler: async (ctx, { tokenHash }) => {
    const session = await deviceSession(ctx, tokenHash);
    if (!session) return null;
    const companyId = session.company._id;
    const day = Math.floor(Date.now() / 86_400_000);
    const row = await ctx.db.query("voiceFailureDays").withIndex("by_company_day", (q) =>
      q.eq("companyId", companyId).eq("day", day)).unique();
    if (row) await ctx.db.patch(row._id, { count: row.count + 1 });
    else await ctx.db.insert("voiceFailureDays", { companyId, day, count: 1 });
    return null;
  },
});
