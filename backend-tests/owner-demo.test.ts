import assert from "node:assert/strict";
import { test } from "node:test";
import { convexTest } from "convex-test";
import { api, internal } from "../convex/_generated/api";
import schema from "../convex/schema";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/ownerTestAccess.ts": () => import("../convex/ownerTestAccess"),
  "../convex/desktop.ts": () => import("../convex/desktop"),
  "../convex/accounts.ts": () => import("../convex/accounts"),
  "../convex/realtime.ts": () => import("../convex/realtime"),
};
const commit = internal.ownerTestAccess.commit;
const status = api.desktop.status;

test("the verified owner demo has one shared five-minute allowance and a fixed expiry", async (context) => {
  const now = Date.UTC(2026, 10, 25);
  let testNow = now;
  context.mock.method(Date, "now", () => testNow);
  const owner = "user_test_owner";
  const email = "owner@example.com";
  const relayUrl = "wss://demo.example.com/v1/media";
  const env = {
    ADMIN_OWNER_SUBJECT: owner, CLERK_SECRET_KEY: "fixture", PILINGUAL_REALTIME_RELAY_URL: relayUrl,
    PILINGUAL_REALTIME_RELAY_SECRET: "s".repeat(43),
    PILINGUAL_REALTIME_DEMO_RELAY_URL: relayUrl, PILINGUAL_REALTIME_DEMO_RELAY_SECRET: "d".repeat(43),
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  let verificationStatus = "unverified";
  context.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    assert.equal(new URL(String(input)).pathname, `/v1/users/${owner}`);
    return Response.json({ id: owner, primary_email_address_id: "primary", email_addresses: [
      { id: "primary", email_address: email, verification: { status: verificationStatus } },
    ] });
  });
  context.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const t = convexTest(schema, modules);
  const grant = internal.ownerTestAccess.grantRealtimeDemo;
  await assert.rejects(t.action(grant, {}), /verified_email_required/);
  verificationStatus = "verified";
  await assert.rejects(t.action(grant, {}), /owner_test_grant_required/);
  const pass = await t.mutation(commit, { subject: owner, email });
  const first = await t.action(grant, {});
  assert.equal(first.created, true);
  assert.equal(first.companyId, pass.companyId);
  assert.equal(first.expiresAt - first.startsAt, 7 * 86_400_000);
  await t.run(async (ctx) => {
    const member = await ctx.db.query("companyMembers").withIndex("by_subject_company", (q) =>
      q.eq("subject", owner).eq("companyId", pass.companyId)).unique();
    for (const tokenHash of ["demo-one", "demo-two"]) {
      await ctx.db.insert("devices", { companyId: pass.companyId, memberId: member?._id, tokenHash,
        name: tokenHash, role: "admin", agreementVersion: "test", agreementAcceptedAt: now });
    }
  });

  const account = (at: number) => t.query(internal.accounts.getAccount, { tokenHash: "demo-one", now: at });
  const initial = await account(first.startsAt);
  assert.equal(initial?.voiceActive, true);
  assert.equal(initial?.remainingBytes, 600_000);
  assert.equal(initial?.licenseExpiresAt, new Date(pass.expiresAt).toISOString());
  assert.deepEqual(initial?.realtime, {
    demo: true, relayUrl, remainingMs: 300_000, resetAt: new Date(first.expiresAt).toISOString(),
  });
  const lease = (tokenHash: string, callId: string) => t.mutation(internal.realtime.lease, {
    tokenHash, callId, sequence: 0, localLanguage: "en", callerLanguage: "pt", voiceId: "standard", demo: true,
  });
  assert.deepEqual(await lease("unknown", "unauthorized"), { ok: false, code: "device_revoked" });
  for (let block = 0; block < 30; block++) {
    const reserved = await lease(block % 2 === 0 ? "demo-one" : "demo-two", `demo-call-${block}`);
    assert.equal(reserved.ok && reserved.value.remainingMs, 300_000 - 10_000 * (block + 1));
  }
  assert.deepEqual(await lease("demo-two", "exhausted"), { ok: false, code: "live_limit_reached" });
  assert.deepEqual(await t.action(grant, {}), { ...first, created: false });
  assert.equal((await account(first.startsAt))?.realtime?.remainingMs, 0);

  testNow = first.expiresAt + 1000;
  assert.deepEqual(await lease("demo-one", "expired"), { ok: false, code: "realtime_inactive" });
  assert.equal((await account(first.expiresAt + 1000))?.realtime, undefined);
  assert.equal((await account(first.expiresAt + 1000))?.voiceActive, true);
  assert.deepEqual(await t.action(grant, {}), { ...first, created: false });
  await t.run(async (ctx) => {
    const audit = await ctx.db.query("adminAudit").withIndex("by_action", (q) =>
      q.eq("action", "company.owner_realtime_demo")).take(2);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].companyId, pass.companyId);
    assert.equal(await ctx.db.query("billingCheckouts").first(), null);
    assert.equal(await ctx.db.query("billingInvoices").first(), null);
  });
});
