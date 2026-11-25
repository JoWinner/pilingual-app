import assert from "node:assert/strict";
import { test } from "node:test";
import { convexTest } from "convex-test";
import Stripe from "stripe";
import { api, internal } from "./convex/_generated/api.js";
import schema from "./convex/schema.ts";
import { addCalendarMonth, commissionInCents, paidInvoiceCoverage } from "./convex/billingPolicy.ts";

const modules = {
  "./convex/_generated/api.js": () => import("./convex/_generated/api.js"),
  "./convex/http.ts": () => import("./convex/http.ts"),
  "./convex/desktop.ts": () => import("./convex/desktop.ts"),
  "./convex/accounts.ts": () => import("./convex/accounts.ts"),
  "./convex/billingState.ts": () => import("./convex/billingState.ts"),
  "./convex/affiliateState.ts": () => import("./convex/affiliateState.ts"),
  "./convex/affiliateAuth.ts": () => import("./convex/affiliateAuth.ts"),
  "./convex/settlement.ts": () => import("./convex/settlement.ts"),
};

test("the included month clamps to the last day of shorter months", () => {
  assert.equal(addCalendarMonth(Date.UTC(2027, 0, 31, 10)), Date.UTC(2027, 1, 28, 10));
  assert.equal(addCalendarMonth(Date.UTC(2028, 0, 31, 10)), Date.UTC(2028, 1, 29, 10));
  assert.equal(addCalendarMonth(Date.UTC(2027, 11, 16, 21)), Date.UTC(2028, 0, 16, 21));
});

test("affiliate commission is ten percent of eligible net payments", () => {
  assert.equal(commissionInCents(40_500, 0), 4_050);
  assert.equal(commissionInCents(45_000, 0), 4_500);
  assert.equal(commissionInCents(3_900, 0), 390);
  assert.equal(commissionInCents(3_900, 1_100), 280);
  assert.equal(commissionInCents(3_900, 3_900), 0);
});

function makeInvoice(id, subscription, price, reason, start, end, amount, discount = 0) {
  return {
    id, billing_reason: reason, status: "paid", currency: "usd", amount_paid: amount - discount,
    customer: "cus_1", parent: { subscription_details: { subscription } },
    status_transitions: { paid_at: start / 1000 },
    lines: { data: [{
      amount, discount_amounts: discount ? [{ amount: discount }] : [],
      period: { start: start / 1000, end: end / 1000 },
      parent: { subscription_item_details: { proration: false } },
      pricing: { price_details: { price } },
    }] },
  };
}

test("only a paid invoice with the expected recurring price advances coverage", () => {
  const start = Date.UTC(2027, 0, 31, 11);
  const end = Date.UTC(2028, 0, 31, 11);
  const invoice = makeInvoice("in_initial", "sub_annual", "price_annual", "subscription_create", start, end, 45_000, 4_500);
  assert.deepEqual(paidInvoiceCoverage(invoice, "price_annual"), { start, end, eligibleAmount: 40_500 });
  assert.equal(paidInvoiceCoverage({ ...invoice, status: "open" }, "price_annual"), null);
  assert.equal(paidInvoiceCoverage({ ...invoice, amount_paid: 0 }, "price_annual"), null);
  assert.equal(paidInvoiceCoverage(invoice, "price_voice"), null);
});

test("signed realtime checkout charges $170 and fulfills without a second subscription", async (context) => {
  const now = Date.UTC(2027, 0, 10);
  const next = Date.UTC(2027, 1, 10);
  context.mock.timers.enable({ apis: ["Date"], now });
  const env = { CONVEX_SITE_URL: "https://pilingual.example", STRIPE_SECRET_KEY: "fixture",
    STRIPE_WEBHOOK_SECRET: "fixture-signing-secret", STRIPE_REALTIME_PRICE_ID: "price_realtime",
    PILINGUAL_REALTIME_CHECKOUT: "enabled", CLERK_JWT_ISSUER_DOMAIN: "https://clerk.example",
    CLERK_SECRET_KEY: "sk_test_fixture", PILINGUAL_DEFAULT_DEVICE_LIMIT: "4",
    PILINGUAL_REALTIME_RELAY_URL: "wss://relay.example.com/v1/media", PILINGUAL_REALTIME_RELAY_SECRET: "s".repeat(43),
    PORTAL_ORIGIN: "https://sandbox.example.com" };
  const prior = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const t = convexTest(schema, modules);
  const buyer = t.withIdentity({ issuer: env.CLERK_JWT_ISSUER_DOMAIN, azp: env.PORTAL_ORIGIN,
    sid: "sess_fixture", subject: "realtime_buyer" });
  const started = await t.fetch("/v1/desktop/start", { method: "POST", body: JSON.stringify({
    deviceName: "Pilot PC", claimSecret: "a".repeat(43), installationId: "i".repeat(43),
    agreementVersion: "pilingual-user-2026-11-17", supportsRealtime: true,
  }) });
  assert.equal(started.status, 200);
  const { requestId } = await started.json();
  const termsVersion = "pilingual-realtime-billing-2026-11-25";
  const checkoutArgs = { requestId, companyName: "Realtime Pilot", checkoutOffering: "realtime" };
  const invoice = makeInvoice("in_realtime", "sub_realtime", "price_realtime", "subscription_create", now, next, 17_000);
  const stripeSession = { id: "cs_realtime", mode: "subscription", currency: "usd", amount_total: 17_000,
    payment_status: "unpaid", status: "open", customer: "cus_1", subscription: "sub_realtime",
    url: "https://checkout.stripe.com/c/pay/cs_realtime" };
  let writes = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "api.clerk.com") return Response.json({
      id: "realtime_buyer", primary_email_address_id: "addr",
      email_addresses: [{ id: "addr", email_address: "realtime@example.test", verification: { status: "verified" } }],
    });
    assert.equal(url.hostname, "api.stripe.com");
    switch (url.pathname) {
      case "/v1/prices/price_realtime":
        return Response.json({ active: true, currency: "usd", unit_amount: 17_000,
          recurring: { interval: "month", interval_count: 1, usage_type: "licensed" } });
      case "/v1/checkout/sessions": {
        const params = new URLSearchParams(String(init.body));
        assert.equal(params.get("line_items[0][price]"), "price_realtime");
        assert.equal(params.get("line_items[1][price]"), null);
        assert.match(params.get("custom_text[submit][message]"), /420 live call minutes/);
        stripeSession.client_reference_id = params.get("client_reference_id");
        stripeSession.integration_identifier = params.get("integration_identifier");
        writes++;
        return Response.json(stripeSession);
      }
      case "/v1/checkout/sessions/cs_realtime":
        return Response.json(stripeSession);
      case "/v1/invoices":
        return Response.json({ object: "list", data: [invoice], has_more: false });
      case "/v1/invoice_payments":
        return Response.json({ object: "list", data: [], has_more: false });
      default:
        assert.fail(`Unexpected Stripe request ${url.pathname}`);
    }
  };
  const acceptedCheckout = { ...checkoutArgs, billingTermsVersion: termsVersion };
  const oldClient = await t.fetch("/v1/desktop/start", { method: "POST", body: JSON.stringify({
    deviceName: "Earlier Windows build", claimSecret: "b".repeat(43), installationId: "j".repeat(43),
    agreementVersion: "pilingual-user-2026-11-17",
  }) });
  assert.equal(oldClient.status, 200);
  const { requestId: oldRequestId } = await oldClient.json();
  const update = await buyer.query(api.desktop.status, { requestId: oldRequestId });
  assert.equal(update.realtimeUpdateRequired, true);
  assert.equal(update.realtimeOffer, null);
  await assert.rejects(buyer.action(api.desktop.checkout, { ...acceptedCheckout, requestId: oldRequestId }),
    /realtime_update_required/);
  await assert.rejects(buyer.action(api.desktop.checkout, { requestId, companyName: "Wrong plan" }),
    /realtime_checkout_required/);
  assert.deepEqual((await buyer.query(api.desktop.status, { requestId })).realtimeOffer, {
    monthlyAmount: 17_000, minutes: 420, deviceLimit: 4, termsVersion,
  });
  delete process.env.PILINGUAL_REALTIME_CHECKOUT;
  const legacy = await buyer.query(api.desktop.status, { requestId });
  assert.equal(legacy.realtimeOffer, null);
  assert.equal(legacy.checkoutAvailable, true);
  await assert.rejects(buyer.action(api.desktop.checkout, acceptedCheckout), /realtime_checkout_unavailable/);
  process.env.PILINGUAL_REALTIME_CHECKOUT = "enabled";
  process.env.PILINGUAL_REALTIME_RELAY_URL = "ws://relay.example.com/v1/media";
  const notReady = await buyer.query(api.desktop.status, { requestId });
  assert.equal(notReady.realtimeOffer, null);
  assert.equal(notReady.checkoutAvailable, false);
  await assert.rejects(buyer.action(api.desktop.checkout, acceptedCheckout), /realtime_checkout_unavailable/);
  process.env.PILINGUAL_REALTIME_RELAY_URL = env.PILINGUAL_REALTIME_RELAY_URL;
  await assert.rejects(buyer.action(api.desktop.checkout, checkoutArgs), /billing_terms_required/);
  await assert.rejects(buyer.action(api.desktop.checkout, { ...acceptedCheckout, partnerCode: "LEGACY" }),
    /invalid_partner_code/);
  assert.equal(await t.run((ctx) => ctx.db.query("billingCheckouts").first()), null);
  assert.equal(await buyer.action(api.desktop.checkout, acceptedCheckout), stripeSession.url);
  assert.equal(await buyer.action(api.desktop.checkout, acceptedCheckout), stripeSession.url);
  assert.equal(writes, 1);
  stripeSession.payment_status = "paid";
  stripeSession.status = "complete";
  const payload = JSON.stringify({ type: "checkout.session.completed", id: "evt_realtime", livemode: false,
    created: Date.now() / 1000, data: { object: { id: stripeSession.id } } });
  const signature = new Stripe(env.STRIPE_SECRET_KEY).webhooks.generateTestHeaderString({
    payload, secret: env.STRIPE_WEBHOOK_SECRET, timestamp: Math.floor(Date.now() / 1000),
  });
  assert.equal((await t.fetch("/v1/stripe/webhook", { method: "POST",
    headers: { "stripe-signature": signature }, body: payload })).status, 204);
  const result = await t.run(async (ctx) => ({
    company: await ctx.db.query("companies").first(),
    order: await ctx.db.query("billingCheckouts").first(),
  }));
  assert.equal(result.company?.realtimeExpiresAt, next);
  assert.equal(result.company?.voiceExpiresAt, undefined);
  assert.equal(result.order?.realtimeSubscriptionId, "sub_realtime");
  assert.equal(result.order?.voiceSubscriptionId, undefined);
  assert.equal(result.order?.billingTermsVersion, termsVersion);
  const legacyPc = await buyer.query(api.desktop.status, { requestId: oldRequestId });
  assert.equal(legacyPc.companies[0].active, true);
  await buyer.mutation(api.desktop.approve, { requestId: oldRequestId, companyId: legacyPc.companies[0].id });
  assert.equal((await buyer.query(api.desktop.status, { requestId: oldRequestId })).approved, true);

  const claim = await t.fetch("/v1/desktop/claim", { method: "POST", body: JSON.stringify({
    requestId, claimSecret: "a".repeat(43),
  }) });
  assert.equal(claim.status, 200);
  const { token, account } = await claim.json();
  assert.equal(account.initialAmountCents, 17_000);
  assert.deepEqual(account.realtime, {
    relayUrl: env.PILINGUAL_REALTIME_RELAY_URL, remainingMs: 420 * 60_000, resetAt: new Date(next).toISOString(),
  });

  await t.mutation(internal.billingState.recordRefund, {
    stripeInvoiceId: invoice.id, stripeChargeId: "ch_realtime", chargeAmount: 17_000, refundedAmount: 17_000,
  });
  const refundedCompany = await t.run((ctx) => ctx.db.get(result.company._id));
  assert.ok(refundedCompany?.realtimeExpiresAt >= now && refundedCompany.realtimeExpiresAt < next);
  assert.equal(refundedCompany?.licenseExpiresAt, refundedCompany.realtimeExpiresAt);
  context.mock.timers.tick(1000);
  const refunded = await t.fetch("/v1/account", { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(refunded.status, 200);
  const expired = await refunded.json();
  assert.equal(expired.licenseStatus, "expired");
  assert.equal(expired.realtime, undefined);
});

test("verified affiliate sees the same signed Stripe checkout, renewals, and refunds as the owner", async (context) => {
  const { mock } = context;
  const now = Date.UTC(2027, 0, 31, 11);
  mock.timers.enable({ apis: ["Date"], now });
  const env = {
    CONVEX_SITE_URL: "https://pilingual.example",
    STRIPE_SECRET_KEY: "fixture",
    STRIPE_WEBHOOK_SECRET: "fixture-signing-secret",
    STRIPE_ANNUAL_PRICE_ID: "price_annual",
    STRIPE_VOICE_MONTHLY_PRICE_ID: "price_voice",
    STRIPE_PARTNER_INITIAL_COUPON_ID: "coupon_once",
    PILINGUAL_DEFAULT_DEVICE_LIMIT: "4",
    PORTAL_ORIGIN: "https://sandbox.example.com",
    CLERK_SECRET_KEY: "sk_test_fixture",
    CLERK_JWT_ISSUER_DOMAIN: "https://clerk.example",
    ADMIN_OWNER_SUBJECT: "user_owner",
  };
  const prior = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  context.after(() => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const t = convexTest(schema, modules);
  await t.mutation(internal.settlement.backfill, {});
  const person = (subject, extra = {}) => t.withIdentity({
    issuer: env.CLERK_JWT_ISSUER_DOMAIN, azp: env.PORTAL_ORIGIN, sid: "sess_fixture", subject, ...extra,
  });
  const owner = person(env.ADMIN_OWNER_SUBJECT, { pilingual_role: "owner", fva: [0, 0] });
  const buyer = person("user_buyer");
  const partner = person("user_partner");
  const post = (route, data, headers = {}) => t.fetch(route, { method: "POST", headers, body: JSON.stringify(data) });
  const quote = async (partnerCode) => (await post("/v1/checkout/quote", { partnerCode })).json();
  assert.equal((await post("/v1/checkout/quote", { partnerCode: "wrong" })).status, 400);
  assert.equal((await quote()).initialAmount, 45_000);

  const annualEnd = Date.UTC(2028, 0, 31, 11);
  const voiceStart = Date.UTC(2027, 1, 28, 11);
  const voiceEnd = Date.UTC(2027, 2, 28, 11);
  const annualInvoice = makeInvoice("in_initial", "sub_annual", "price_annual", "subscription_create", now, annualEnd, 45_000, 4_500);
  const voiceInvoice = makeInvoice("in_voice", "sub_voice", "price_voice", "subscription_cycle", voiceStart, voiceEnd, 3_900);
  const annualRenewal = makeInvoice("in_annual", "sub_annual", "price_annual", "subscription_cycle", annualEnd, Date.UTC(2029, 0, 31, 11), 45_000);
  const annualSubscription = { id: "sub_annual", default_payment_method: "pm_1", metadata: {} };
  const list = (data) => ({ object: "list", data, has_more: false });
  const session = {
    id: "cs_initial", mode: "subscription", currency: "usd", amount_total: 40_500,
    payment_status: "unpaid", status: "open", customer: "cus_1", subscription: "sub_annual",
    url: "https://checkout.stripe.com/c/pay/cs_initial",
  };
  const checkoutWrites = [];
  const voiceWrites = [];
  const refunds = [];
  const originalFetch = globalThis.fetch;
  context.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "api.clerk.com") {
      const id = url.pathname.split("/").at(-1);
      assert.ok(["user_buyer", "user_partner"].includes(id));
      const email_address = id === "user_buyer" ? "buyer@example.com" : "ear@example.com";
      return Response.json({ id, primary_email_address_id: "addr", email_addresses: [
        { id: "addr", email_address, verification: { status: "verified" } },
      ] });
    }
    assert.equal(url.hostname, "api.stripe.com");
    const params = new URLSearchParams(String(init.body ?? ""));
    const reply = (data) => Response.json(data);
    switch (url.pathname) {
      case "/v1/prices/price_annual":
        return reply({ active: true, currency: "usd", unit_amount: 45_000,
          recurring: { interval: "year", interval_count: 1, usage_type: "licensed" } });
      case "/v1/prices/price_voice":
        return reply({ active: true, currency: "usd", unit_amount: 3_900,
          recurring: { interval: "month", interval_count: 1, usage_type: "licensed" } });
      case "/v1/coupons/coupon_once":
        return reply({ id: "coupon_once", valid: true, percent_off: 10, duration: "once" });
      case "/v1/checkout/sessions":
        assert.equal(params.get("managed_payments[enabled]"), "false");
        checkoutWrites.push(params);
        session.client_reference_id = params.get("client_reference_id");
        session.integration_identifier = params.get("integration_identifier");
        return reply(session);
      case "/v1/checkout/sessions/cs_initial":
        return reply(session);
      case "/v1/subscriptions/sub_annual":
        return reply(annualSubscription);
      case "/v1/invoices":
        return reply(list([annualInvoice]));
      case "/v1/invoices/in_voice":
        return reply(voiceInvoice);
      case "/v1/invoices/in_annual":
        return reply(annualRenewal);
      case "/v1/invoice_payments":
        return reply(list(url.searchParams.has("invoice") ? [] : [{ invoice: "in_voice", amount_paid: 3_900 }]));
      case "/v1/refunds":
        return reply(list(refunds));
      case "/v1/customers/cus_1":
        assert.equal(params.get("invoice_settings[default_payment_method]"), "pm_1");
        return reply({ id: "cus_1" });
      case "/v1/subscriptions":
        if (init.method === "GET") return reply(list([annualSubscription]));
        voiceWrites.push(params);
        return reply({ id: "sub_voice" });
      case "/v1/billing_portal/sessions":
        assert.equal(params.get("customer"), "cus_1");
        return reply({ url: "https://billing.stripe.com/p/session/bps_fixture" });
      default:
        assert.fail(`Unexpected Stripe request ${url.pathname}`);
    }
  };

  const code = await partner.action(api.affiliateAuth.register, {
    name: "Ear Partner", code: "ear", agreementVersion: "pilingual-affiliate-2026-11-17",
  });
  assert.equal(code, "EAR");
  assert.equal((await quote(" ear ")).initialAmount, 40_500);
  async function assertCommission(amount, entries) {
    const affiliate = await partner.query(api.affiliateState.earnings, { code, paginationOpts: { numItems: 20, cursor: null } });
    const admin = await owner.query(api.settlement.ownerEarnings, { code, paginationOpts: { numItems: 20, cursor: null } });
    assert.equal(affiliate.ready, true);
    assert.equal(admin.ready, true);
    assert.equal(affiliate.summary.available, amount);
    assert.deepEqual(affiliate.summary, admin.summary);
    assert.deepEqual(affiliate.entries.map((entry) => entry.earned).sort((a, b) => b - a), entries);
    assert.deepEqual(affiliate.entries, admin.entries.map(({ invoiceId, stripeInvoiceId, ...publicEntry }) => publicEntry));
    assert.doesNotMatch(JSON.stringify(affiliate), /customer|invoiceId|buyer@example.com|cus_1/);
  }
  await assertCommission(0, []);

  const secret = "a".repeat(43);
  const details = {
    deviceName: "Owner PC", claimSecret: secret, installationId: "i".repeat(43),
    agreementVersion: "pilingual-user-2026-11-17",
  };
  const started = await post("/v1/desktop/start", details);
  assert.equal(started.status, 200, await started.clone().text());
  const { requestId } = await started.json();
  const order = { requestId, companyName: "Example", partnerCode: code };
  await assert.rejects(t.action(api.desktop.checkout, order), /sign_in_required/);
  const url = await buyer.action(api.desktop.checkout, order);
  assert.equal(url, session.url);
  assert.equal(checkoutWrites[0].get("line_items[0][price]"), "price_annual");
  assert.equal(checkoutWrites[0].get("discounts[0][coupon]"), "coupon_once");
  assert.match(checkoutWrites[0].get("custom_text[submit][message]"), /4 registered Windows PCs/);
  assert.equal(await buyer.action(api.desktop.checkout, order), url);
  assert.equal(checkoutWrites.length, 1);
  await assert.rejects(buyer.action(api.desktop.checkout, { ...order, companyName: "Changed" }), /checkout_conflict/);
  await assert.rejects(partner.query(api.desktop.status, { requestId }), /desktop_request_unavailable/);
  const claim = (claimSecret = secret) => post("/v1/desktop/claim", { requestId, claimSecret });
  assert.equal((await claim("b".repeat(43))).status, 404);
  assert.equal(await (await claim()).json(), null);

  const stripe = new Stripe(env.STRIPE_SECRET_KEY);
  const event = (type, object, id = "evt_1") => ({ type, id, livemode: false, created: Date.now() / 1000, data: { object } });
  const sendEvent = (data) => post("/v1/stripe/webhook", data, {
    "stripe-signature": stripe.webhooks.generateTestHeaderString({
      payload: JSON.stringify(data), secret: env.STRIPE_WEBHOOK_SECRET, timestamp: Math.floor(Date.now() / 1000),
    }),
  });
  const checkoutEvent = event("checkout.session.completed", { id: session.id });
  assert.equal((await post("/v1/stripe/webhook", checkoutEvent)).status, 400);
  assert.equal((await sendEvent(checkoutEvent)).status, 204);
  assert.equal(voiceWrites.length, 0);
  assert.equal(await (await claim()).json(), null);
  session.payment_status = "paid";
  session.status = "complete";
  assert.equal((await sendEvent(event("checkout.session.async_payment_succeeded", { id: session.id }))).status, 204);
  assert.equal((await sendEvent(checkoutEvent)).status, 204);
  assert.equal(voiceWrites.length, 1);
  await assertCommission(4_050, [4_050]);
  assert.equal(voiceWrites[0].get("trial_end"), String(voiceStart / 1000));
  assert.equal(voiceWrites[0].get("items[0][price]"), "price_voice");
  const activated = await (await claim()).json();
  assert.deepEqual(await (await claim()).json(), activated);
  assert.equal(activated.account.isAdmin, true);
  assert.equal(activated.account.deviceLimit, 4);
  assert.equal(activated.account.resetAt, new Date(voiceStart).toISOString());
  assert.equal(activated.account.licenseExpiresAt, new Date(annualEnd).toISOString());
  assert.equal((await post("/v1/billing", {})).status, 401);
  assert.equal((await post("/v1/billing", {}, { Authorization: `Bearer ${activated.token}` })).status, 200);

  const account = async () => ({
    account: await (await t.fetch("/v1/account", { headers: { Authorization: `Bearer ${activated.token}` } })).json(),
  });
  mock.timers.setTime(voiceStart + 1000);
  assert.equal((await sendEvent(event("invoice.payment_failed", voiceInvoice, "evt_failed"))).status, 204);
  assert.equal((await account()).account.voiceActive, false);
  const voiceEvent = event("invoice.paid", voiceInvoice, "evt_paid_voice");
  assert.equal((await sendEvent(voiceEvent)).status, 204);
  assert.equal((await sendEvent(voiceEvent)).status, 204);
  assert.equal((await account()).account.resetAt, new Date(voiceEnd).toISOString());
  assert.equal((await sendEvent(event("invoice.paid", voiceInvoice, "evt_paid_voice_duplicate"))).status, 204);
  await assertCommission(4_440, [4_050, 390]);
  assert.equal((await sendEvent(event("invoice.paid", annualRenewal, "evt_paid_annual"))).status, 204);
  const commission = async () => (await t.run((ctx) => ctx.db.query("billingInvoices").collect()))
    .map(({ commissionAmount }) => commissionAmount);
  assert.deepEqual(await commission(), [4_050, 390, 4_500]);

  const charge = { id: "ch_voice", payment_intent: "pi_voice", amount: 3_900 };
  refunds.push({ status: "pending", amount: 1_100 });
  assert.equal((await sendEvent(event("charge.refunded", charge, "evt_pending_refund"))).status, 204);
  assert.deepEqual(await commission(), [4_050, 390, 4_500]);
  refunds[0].status = "succeeded";
  assert.equal((await sendEvent(event("charge.refunded", charge, "evt_partial_refund"))).status, 204);
  assert.deepEqual(await commission(), [4_050, 280, 4_500]);
  await assertCommission(8_830, [4_500, 4_050, 280]);
  refunds.push({ status: "succeeded", amount: 2_800 });
  assert.equal((await sendEvent(event("charge.refunded", charge, "evt_full_refund"))).status, 204);
  assert.equal((await sendEvent(event("charge.refunded", charge, "evt_stale_refund"))).status, 204);
  assert.deepEqual(await commission(), [4_050, 0, 4_500]);
  await assertCommission(8_550, [4_500, 4_050, 0]);
  mock.timers.setTime(voiceStart + 2000);
  const refunded = await account();
  assert.equal(refunded.account.voiceActive, false);
  assert.equal(refunded.account.licenseStatus, "active");
  assert.equal(refunded.account.devices.length, 1);
});
