import assert from "node:assert/strict";
import { test } from "node:test";
import { convexTest } from "convex-test";
import { internal } from "../convex/_generated/api";
import schema from "../convex/schema";

test("renewal leaves time for a cold HTTP connection and refunds prepaid time", async (context) => {
  let now = Date.UTC(2026, 10, 26);
  context.mock.method(Date, "now", () => now);
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/realtime.ts": () => import("../convex/realtime"),
    "../convex/accounts.ts": () => import("../convex/accounts"),
  });
  await t.run(async (ctx) => {
    const companyId = await ctx.db.insert("companies", {
      name: "Latency test", deviceLimit: 1, licenseExpiresAt: now + 86400000,
      realtimeStartsAt: now, realtimeExpiresAt: now + 86400000,
    });
    await ctx.db.insert("devices", { companyId, tokenHash: "latency", name: "test",
      role: "operator", agreementVersion: "test", agreementAcceptedAt: now });
  });
  const args = { tokenHash: "latency", callId: "latency", sequence: 0,
    localLanguage: "en", callerLanguage: "pt", voiceId: "standard" };
  const first = await t.mutation(internal.realtime.lease, args);
  assert.ok(first.ok);
  assert.deepEqual(await t.mutation(internal.realtime.lease, { ...args, sequence: 1 }),
    { ok: false, code: "invalid_request" });
  now += 4001;
  const renewed = await t.mutation(internal.realtime.lease, { ...args, sequence: 1 });
  assert.ok(renewed.ok);
  assert.equal(renewed.value.expiresAt, first.value.expiresAt + 10000);
  assert.equal(await t.mutation(internal.realtime.release, { tokenHash: "latency", callId: "latency" }), true);
  const usage = await t.run((ctx) => ctx.db.query("realtimeUsage").first());
  assert.equal(usage?.reservedMs, 4001);
});
