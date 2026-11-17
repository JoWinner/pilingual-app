import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { internal } from "../convex/_generated/api";
import { hashCredential } from "../convex/credentials";
import schema from "../convex/schema";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/http.ts": () => import("../convex/http"),
  "../convex/affiliateState.ts": () => import("../convex/affiliateState"),
  "../convex/affiliateAuth.ts": () => import("../convex/affiliateAuth"),
  "../convex/settlement.ts": () => import("../convex/settlement"),
};
const origin = "https://sandbox.example.com";
const issuer = "https://clerk.example.com";
const agreementVersion = "pilingual-affiliate-clerk-2026-11-16";
const register = makeFunctionReference<"action">("affiliateAuth:register");
const linkExisting = makeFunctionReference<"action">("affiliateAuth:linkExisting");
const acceptInvitation = makeFunctionReference<"action">("affiliateAuth:acceptInvitation");
const profile = makeFunctionReference<"query">("affiliateState:profile");
const earnings = makeFunctionReference<"query">("affiliateState:earnings");
const page = { cursor: null, numItems: 20 };

function setup(context: TestContext) {
  const settings = { PORTAL_ORIGIN: origin, CLERK_SECRET_KEY: "test_fixture", CLERK_JWT_ISSUER_DOMAIN: issuer };
  const original = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
  Object.assign(process.env, settings);
  context.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  context.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer test_fixture");
    assert.match(input, /^https:\/\/api\.clerk\.com\/v1\/users\/user_/);
    const id = input.split("/").at(-1);
    const name = id?.slice(5);
    return Response.json({
      id, primary_email_address_id: "primary", email_addresses: [{
        id: "primary", email_address: name + "@example.com",
        verification: { status: name === "unverified" ? "unverified" : "verified" },
      }],
    });
  });
  const t = convexTest(schema, modules);
  const as = (name: string) => t.withIdentity({
    issuer, azp: origin, subject: "user_" + name, sid: "sess_fixture", sts: "active", fva: [0, -1],
  });
  return { t, as };
}

test("Clerk affiliate registration requires a verified email and reserves a unique code", async (context) => {
  const { t, as } = setup(context);
  await t.run((ctx) => ctx.db.insert("affiliatePartners", { code: "LEGACY", enabled: false }));
  const args = { name: "New Partner", code: " newcode ", agreementVersion };

  await assert.rejects(t.action(register, args), /sign_in_required/);
  await assert.rejects(as("unverified").action(register, args), /verified_email_required/);
  await assert.rejects(as("first").action(register, { ...args, code: "legacy" }), /code_unavailable/);
  assert.equal(await as("first").action(register, args), "NEWCODE");
  assert.equal(await as("first").action(register, args), "NEWCODE");
  await assert.rejects(as("second").action(register, args), /code_unavailable/);
  assert.deepEqual(await as("first").query(profile, {}), { accounts: [{ code: "NEWCODE", enabled: true }] });
  const row = await t.run((ctx) => ctx.db.query("affiliatePartners")
    .withIndex("by_code", (q) => q.eq("code", "NEWCODE")).unique());
  assert.equal(row?.email, "first@example.com");
  assert.equal(row?.pinHash, undefined);
  assert.equal((await t.fetch("/v1/affiliates/signin", { method: "POST" })).status, 404);
});

test("a legacy invitation is bound to the verified email and can only be redeemed once", async (context) => {
  const { t, as } = setup(context);
  await t.run((ctx) => ctx.db.insert("affiliatePartners", { code: "LEGACY", enabled: false }));
  const token = "b".repeat(64);
  await t.mutation(internal.affiliateState.prepareInvite, {
    tokenHash: await hashCredential(token), code: "LEGACY", email: "first@example.com", actor: "owner", reason: "Existing code",
  });
  const args = { token, agreementVersion };
  await assert.rejects(as("second").action(acceptInvitation, args), /invalid_link/);
  assert.equal(await as("first").action(acceptInvitation, args), "LEGACY");
  await assert.rejects(as("first").action(acceptInvitation, args), /invalid_link/);
  assert.deepEqual(await as("first").query(profile, {}), { accounts: [{ code: "LEGACY", enabled: false }] });
});

test("previous partners link using verified addresses, and only owners of codes can read redacted earnings", async (context) => {
  const { t, as } = setup(context);
  await t.run(async (ctx) => {
    await ctx.db.insert("affiliatePartners", {
      code: "PREVIOUS", enabled: true, verifiedAt: Date.now(), email: "first@example.com",
      pinVersion: 1, pinSalt: "old", pinHash: "oldHash",
    });
    const companyId = await ctx.db.insert("companies", { name: "Private Customer", deviceLimit: 2, licenseExpiresAt: Date.now() });
    const invoiceId = await ctx.db.insert("billingInvoices", {
      stripeInvoiceId: "in_hidden", stripeCustomerId: "cus_hidden", stripeSubscriptionId: "sub_hidden", companyId,
      offering: "annual", periodStart: Date.now(), periodEnd: Date.now() + 365 * 86_400_000, amountPaid: 40500,
      eligibleAmount: 40500, refundedAmount: 0, disputedAmount: 0, commissionAmount: 4050, partnerCode: "PREVIOUS",
    });
    await ctx.db.insert("affiliateCommissionPositions", {
      invoiceId, stripeInvoiceId: "in_hidden", code: "PREVIOUS", offering: "annual", date: Date.now(),
      earned: 4050, held: 0, reversed: 0, settled: 0, due: 4050, debt: 0,
    });
  });
  await assert.rejects(as("second").action(linkExisting, { code: "PREVIOUS" }), /affiliate_link_unavailable/);
  assert.equal(await as("first").action(linkExisting, { code: "previous" }), "PREVIOUS");
  await assert.rejects(as("second").query(earnings, { code: "PREVIOUS", paginationOpts: page }), /affiliate_access_required/);
  const owned = await as("first").query(earnings, { code: "PREVIOUS", paginationOpts: page });
  assert.equal(owned.entries[0].earned, 4050);
  assert.doesNotMatch(JSON.stringify(owned), /Private Customer|in_hidden|cus_hidden|invoiceId/);
  const row = await t.run((ctx) => ctx.db.query("affiliatePartners")
    .withIndex("by_code", (q) => q.eq("code", "PREVIOUS")).unique());
  assert.equal(row?.pinHash, undefined);
});
