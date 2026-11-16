import assert from "node:assert/strict";
import { test } from "node:test";
import { convexTest } from "convex-test";
import Stripe from "stripe";
import { internal } from "./convex/_generated/api.js";
import schema from "./convex/schema.ts";
import { addCalendarMonth, commissionInCents, paidInvoiceCoverage } from "./convex/billingPolicy.ts";

const modules = {
  "./convex/_generated/api.js": () => import("./convex/_generated/api.js"),
  "./convex/http.ts": () => import("./convex/http.ts"),
  "./convex/accounts.ts": () => import("./convex/accounts.ts"),
  "./convex/billingState.ts": () => import("./convex/billingState.ts"),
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

test("signed Stripe checkout, renewals, and refunds update access and commission once", async (context) => {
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
  await t.mutation(internal.billingState.setPartner, { code: "EAR", enabled: true });
  const post = (route, data, headers = {}) => t.fetch(route, { method: "POST", headers, body: JSON.stringify(data) });
  const quote = async (partnerCode) => (await post("/v1/checkout/quote", { partnerCode })).json();
  assert.equal((await post("/v1/checkout/quote", { partnerCode: "wrong" })).status, 400);
  assert.equal((await quote()).initialAmount, 45_000);
  assert.equal((await quote(" ear ")).initialAmount, 40_500);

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

  const secret = "a".repeat(43);
  const details = {
    companyName: "Example", email: "buyer@example.com", deviceName: "Owner PC", claimSecret: secret,
    agreementVersion: "pilingual-user-2026-11-16", partnerCode: "EAR",
  };
  const started = await post("/v1/checkout", details);
  assert.equal(started.status, 200, await started.clone().text());
  const { checkoutId, url } = await started.json();
  assert.equal(url, session.url);
  assert.equal(checkoutWrites[0].get("line_items[0][price]"), "price_annual");
  assert.equal(checkoutWrites[0].get("discounts[0][coupon]"), "coupon_once");
  assert.match(checkoutWrites[0].get("custom_text[submit][message]"), /4 registered Windows PCs/);
  assert.deepEqual(await (await post("/v1/checkout", details)).json(), { checkoutId, url });
  assert.equal(checkoutWrites.length, 1);
  assert.equal((await post("/v1/checkout", { ...details, companyName: "Changed" })).status, 409);
  const claim = (claimSecret = secret) => post("/v1/checkout/claim", { checkoutId, claimSecret });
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

  mock.timers.setTime(voiceStart + 1000);
  assert.equal((await sendEvent(event("invoice.payment_failed", voiceInvoice, "evt_failed"))).status, 204);
  assert.equal((await (await claim()).json()).account.voiceActive, false);
  assert.equal((await sendEvent(event("invoice.paid", voiceInvoice, "evt_paid_voice"))).status, 204);
  assert.equal((await (await claim()).json()).account.resetAt, new Date(voiceEnd).toISOString());
  assert.equal((await sendEvent(event("invoice.paid", voiceInvoice, "evt_paid_voice_duplicate"))).status, 204);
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
  refunds.push({ status: "succeeded", amount: 2_800 });
  assert.equal((await sendEvent(event("charge.refunded", charge, "evt_full_refund"))).status, 204);
  assert.equal((await sendEvent(event("charge.refunded", charge, "evt_stale_refund"))).status, 204);
  assert.deepEqual(await commission(), [4_050, 0, 4_500]);
  const refunded = await (await claim()).json();
  assert.equal(refunded.account.voiceActive, false);
  assert.equal(refunded.account.licenseStatus, "active");
  assert.equal(refunded.account.devices.length, 1);
});
