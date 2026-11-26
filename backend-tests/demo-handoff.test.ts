import assert from "node:assert/strict";
import { test } from "node:test";
import { convexTest } from "convex-test";
import { internal } from "../convex/_generated/api";
import schema from "../convex/schema";

test("release verification allowance is restored once, after active calls finish", async (context) => {
  let now = Date.UTC(2026, 10, 26);
  context.mock.method(Date, "now", () => now);
  const previous = process.env.ADMIN_OWNER_SUBJECT;
  process.env.ADMIN_OWNER_SUBJECT = "handoff-owner";
  context.after(() => { if (previous === undefined) delete process.env.ADMIN_OWNER_SUBJECT; else process.env.ADMIN_OWNER_SUBJECT = previous; });
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/ownerTestAccess.ts": () => import("../convex/ownerTestAccess"),
  });
  const pass = await t.mutation(internal.ownerTestAccess.commit, { subject: "handoff-owner", email: "test@example.com" });
  const usageId = await t.run(async (ctx) => {
    await ctx.db.patch(pass.companyId, { realtimeDemo: { startsAt: now, expiresAt: now + 86400000 } });
    const deviceId = await ctx.db.insert("devices", { companyId: pass.companyId, tokenHash: "handoff", name: "test", role: "admin", agreementVersion: "test", agreementAcceptedAt: now });
    await ctx.db.insert("realtimeLeases", { companyId: pass.companyId, deviceId, callId: "test", periodStart: now, localLanguage: "en", callerLanguage: "pt", voiceId: "standard", sequence: 0, demo: true, expiresAt: now + 10000, remainingMs: 202000 });
    return ctx.db.insert("realtimeUsage", { companyId: pass.companyId, periodStart: now, reservedMs: 98000 });
  });
  const handoff = internal.ownerTestAccess.finalizeRealtimeDemo;
  await assert.rejects(t.mutation(handoff, {}), /demo_call_active/);
  now += 10001;
  assert.deepEqual(await t.mutation(handoff, {}), { restoredMs: 98000, remainingMs: 300000 });
  await t.run((ctx) => ctx.db.patch(usageId, { reservedMs: 10000 }));
  assert.deepEqual(await t.mutation(handoff, {}), { restoredMs: 0, remainingMs: 290000 });
});
