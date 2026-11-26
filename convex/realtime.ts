import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { deviceSession } from "./accounts";
import { realtimeCycle } from "./voicePolicy";
const LEASE_MS = 10_000;
const targets = new Set(["en", "zh", "de", "ja", "pt", "ru"]);

const errors = v.union(v.literal("device_revoked"), v.literal("realtime_inactive"),
  v.literal("invalid_request"), v.literal("voice_not_found"), v.literal("forbidden"),
  v.literal("lease_expired"), v.literal("live_limit_reached"));

export const lease = internalMutation({
  args: {
    tokenHash: v.string(),
    callId: v.string(),
    sequence: v.number(),
    localLanguage: v.string(),
    callerLanguage: v.string(),
    voiceId: v.string(),
    demo: v.optional(v.literal(true)),
  },
  returns: v.union(
    v.object({ ok: v.literal(true), value: v.object({
      expiresAt: v.number(), remainingMs: v.number(), referenceId: v.union(v.string(), v.null()),
    }) }),
    v.object({ ok: v.literal(false), code: errors }),
  ),
  handler: async (ctx, args) => {
    const { callId, sequence, localLanguage, callerLanguage, voiceId, demo } = args;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(callId) || !Number.isSafeInteger(sequence) || sequence < 0 ||
        !targets.has(localLanguage) || !targets.has(callerLanguage) || localLanguage === callerLanguage) {
      return { ok: false as const, code: "invalid_request" as const };
    }
    const session = await deviceSession(ctx, args.tokenHash);
    if (!session) return { ok: false as const, code: "device_revoked" as const };
    const { company, device } = session;
    const now = Date.now();
    const cycle = realtimeCycle(company, now);
    if (!cycle || cycle.demo !== Boolean(demo)) return { ok: false as const, code: "realtime_inactive" as const };
    const { startsAt: periodStart, expiresAt: periodEnd, allowanceMs } = cycle;
    const active = await ctx.db.query("realtimeLeases").withIndex("by_companyId_and_callId", (q) =>
      q.eq("companyId", company._id).eq("callId", callId)).unique();
    if (active && (active.deviceId !== device._id || active.localLanguage !== localLanguage ||
        active.callerLanguage !== callerLanguage || active.voiceId !== voiceId || active.demo !== demo)) {
      return { ok: false as const, code: "forbidden" as const };
    }
    if (active && (active.closedAt !== undefined || active.periodStart !== periodStart || active.expiresAt <= now)) {
      return { ok: false as const, code: "lease_expired" as const };
    }
    let referenceId: string | null = null;
    if (voiceId !== "standard") {
      const cloneId = ctx.db.normalizeId("voiceClones", voiceId);
      const clone = cloneId ? await ctx.db.get(cloneId) : null;
      if (clone?.deviceId !== device._id || clone.status !== "ready" || clone.deleting || !clone.providerId) {
        return { ok: false as const, code: "voice_not_found" as const };
      }
      referenceId = clone.providerId;
    }
    if (active && sequence === active.sequence) {
      return { ok: true as const, value: { expiresAt: active.expiresAt, remainingMs: active.remainingMs, referenceId } };
    }
    if (sequence !== (active ? active.sequence + 1 : 0) || (active && active.expiresAt - now > 6000)) {
      return { ok: false as const, code: "invalid_request" as const };
    }
    const usage = await ctx.db.query("realtimeUsage").withIndex("by_companyId_and_periodStart", (q) =>
      q.eq("companyId", company._id).eq("periodStart", periodStart)).unique();
    const reservedMs = usage?.reservedMs ?? 0;
    const from = active?.expiresAt ?? now;
    const grantMs = Math.min(allowanceMs - reservedMs, periodEnd - from, LEASE_MS);
    if (grantMs <= 0) return { ok: false as const, code: "live_limit_reached" as const };
    const expiresAt = from + grantMs;
    const remainingMs = allowanceMs - reservedMs - grantMs;
    if (usage) await ctx.db.patch(usage._id, { reservedMs: reservedMs + grantMs });
    else await ctx.db.insert("realtimeUsage", { companyId: company._id, periodStart, reservedMs: grantMs });

    if (active) await ctx.db.patch(active._id, { expiresAt, sequence, remainingMs });
    else await ctx.db.insert("realtimeLeases", { companyId: company._id, deviceId: device._id,
      callId, periodStart, localLanguage, callerLanguage, voiceId, sequence, demo, expiresAt, remainingMs });

    return { ok: true as const, value: { expiresAt, remainingMs, referenceId } };
  },
});

export const release = internalMutation({
  args: { tokenHash: v.string(), callId: v.string(), demo: v.optional(v.literal(true)) },
  returns: v.boolean(),
  handler: async (ctx, { tokenHash, callId, demo }) => {
    const session = await deviceSession(ctx, tokenHash);
    if (!session) return false;
    const { company, device } = session;
    const active = await ctx.db.query("realtimeLeases").withIndex("by_companyId_and_callId", (q) =>
      q.eq("companyId", company._id).eq("callId", callId)).unique();
    if (!active || active.deviceId !== device._id || active.demo !== demo) return false;
    if (active.closedAt !== undefined) return true;
    const now = Date.now();
    const unused = Math.max(0, active.expiresAt - now);
    const usage = await ctx.db.query("realtimeUsage").withIndex("by_companyId_and_periodStart", (q) =>
      q.eq("companyId", company._id).eq("periodStart", active.periodStart)).unique();
    if (unused && usage) await ctx.db.patch(usage._id, { reservedMs: Math.max(0, usage.reservedMs - unused) });
    await ctx.db.patch(active._id, { closedAt: now });
    return true;
  },
});
