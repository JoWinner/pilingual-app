import assert from "node:assert/strict";
import { test } from "node:test";
import { convexTest } from "convex-test";
import { internal } from "../convex/_generated/api";
import schema from "../convex/schema";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/billingState.ts": () => import("../convex/billingState"),
  "../convex/realtime.ts": () => import("../convex/realtime"),
  "../convex/accounts.ts": () => import("../convex/accounts"),
  "../convex/clones.ts": () => import("../convex/clones"),
  "../convex/speech.ts": () => import("../convex/speech"),
};
const start = Date.UTC(2026, 10, 19);
const end = Date.UTC(2026, 11, 19);
const today = start + 3000;

test("a paid realtime checkout grants a single monthly term and renews it once", async ({ mock }) => {
  mock.timers.enable({ apis: ["Date"], now: today });
  const t = convexTest(schema, modules);
  const order = await t.mutation(internal.billingState.reserveCheckout, {
    companyName: "Live Translation Test",
    email: "billing@example.test",
    deviceName: "Windows",
    agreementVersion: "test-realtime",
    deviceLimit: 3,
    claimHash: "fixture-order",
    checkoutOffering: "realtime",
  });
  const invoice = { stripeInvoiceId: "in_first", stripeCustomerId: "cus_live",
    stripeSubscriptionId: "sub_live", periodStart: start, periodEnd: end,
    amountPaid: 17_000, eligibleAmount: 17_000 };
  await t.mutation(internal.billingState.finishCheckout, {
    checkoutId: order.id, stripeSessionId: "cs_live",
    voiceStartsAt: start, voiceExpiresAt: end, invoice,
  });
  const state = await t.run(async (ctx) => ({
    checkout: await ctx.db.get(order.id),
    company: await ctx.db.query("companies").first(),
    invoice: await ctx.db.query("billingInvoices").first(),
  }));
  assert.equal(state.checkout?.realtimeSubscriptionId, "sub_live");
  assert.equal(state.checkout?.annualSubscriptionId, undefined);
  assert.equal(state.checkout?.voiceSubscriptionId, undefined);
  assert.equal(state.company?.realtimeStartsAt, start);
  assert.equal(state.company?.licenseExpiresAt, end);
  assert.equal(state.invoice?.offering, "realtime");

  const renewal = { ...invoice, stripeInvoiceId: "in_renewal", periodStart: end,
    periodEnd: Date.UTC(2027, 0, 19) };
  for (let replay = 0; replay < 2; replay++) {
    await t.mutation(internal.billingState.recordPaidInvoice, { offering: "realtime", invoice: renewal });
  }
  const renewed = await t.run(async (ctx) => ({
    company: await ctx.db.query("companies").first(),
    invoices: await ctx.db.query("billingInvoices").collect(),
  }));
  assert.equal(renewed.company?.realtimeStartsAt, end);
  assert.equal(renewed.company?.realtimeExpiresAt, renewal.periodEnd);
  assert.equal(renewed.invoices.length, 2);
});

test("two PCs share the monthly lease budget with idempotent blocks and device ownership", async ({ mock }) => {
  mock.timers.enable({ apis: ["Date"], now: today });
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    const companyId = await ctx.db.insert("companies", {
      name: "Live Calls", deviceLimit: 3, licenseExpiresAt: end, realtimeStartsAt: start,
      realtimeExpiresAt: end, voiceStartsAt: start, voiceExpiresAt: end,
    });
    for (const tokenHash of ["a", "b"]) {
      await ctx.db.insert("devices", { companyId, tokenHash, name: tokenHash, role: "operator",
        agreementVersion: "test", agreementAcceptedAt: start });
    }
    await ctx.db.insert("realtimeUsage", { companyId, periodStart: start, reservedMs: 25_185_000 });
  });
  const args = { tokenHash: "a", callId: "first", sequence: 0, localLanguage: "en",
                 callerLanguage: "pt", voiceId: "standard" };
  assert.deepEqual(await t.mutation(internal.speech.reserve, {
    tokenHash: "a", requestId: "try-legacy-voice", callId: "first", voiceId: "standard",
    byteCount: 10, standardVoiceId: "legacy-reference",
  }), { ok: false, code: "voice_inactive" });
  const account = await t.query(internal.accounts.getAccount, { tokenHash: "a", now: today });
  assert.equal(account?.realtime?.remainingMs, 15000);
  const created = await t.mutation(internal.clones.beginCreate, { tokenHash: "a", name: "Test clone", consent: true });
  assert.ok(created.ok);
  await t.mutation(internal.clones.finishCreate, { id: created.value.id, providerId: "test-reference", status: "ready" });
  const preview = await t.mutation(internal.speech.reserve, {
    tokenHash: "a", requestId: "preview", callId: "preview", voiceId: created.value.id,
    byteCount: 100, standardVoiceId: null, preview: true,
  });
  assert.deepEqual(preview, { ok: true, value: { model: "s2.1-pro", providerId: "test-reference" } });
  const first = await t.mutation(internal.realtime.lease, args);
  assert.ok(first.ok);
  assert.equal(first.value.remainingMs, 5_000);
  assert.equal(first.value.referenceId, null);
  assert.ok(Math.abs(first.value.expiresAt - (today + 10_000)) < 10);
  assert.deepEqual(await t.mutation(internal.realtime.lease, args), first);
  assert.deepEqual(await t.mutation(internal.realtime.lease, { ...args, tokenHash: "b" }),
                   { ok: false, code: "forbidden" });
  const second = await t.mutation(internal.realtime.lease, { ...args, tokenHash: "b", callId: "second" });
  assert.ok(second.ok);
  assert.equal(second.value.remainingMs, 0);
  assert.equal(second.value.referenceId, null);
  assert.ok(Math.abs(second.value.expiresAt - (today + 5_000)) < 10);
  assert.deepEqual(await t.mutation(internal.realtime.lease, { ...args, callId: "third" }),
                   { ok: false, code: "live_limit_reached" });
  mock.timers.setTime(today + 2_000);
  assert.equal(await t.mutation(internal.realtime.release, { tokenHash: "b", callId: "first" }), false);
  assert.equal(await t.mutation(internal.realtime.release, { tokenHash: "a", callId: "first" }), true);
  assert.equal(await t.mutation(internal.realtime.release, { tokenHash: "a", callId: "first" }), true);
  assert.deepEqual(await t.mutation(internal.realtime.lease, args), { ok: false, code: "lease_expired" });
  const reclaimed = await t.mutation(internal.realtime.lease, { ...args, callId: "third" });
  assert.ok(reclaimed.ok);
  assert.equal(reclaimed.value.remainingMs, 0);
  assert.ok(Math.abs(reclaimed.value.expiresAt - (today + 10_000)) < 15);
});
