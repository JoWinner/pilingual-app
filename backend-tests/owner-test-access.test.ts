import assert from "node:assert/strict";
import { test } from "node:test";
import { convexTest } from "convex-test";
import { api, internal } from "../convex/_generated/api";
import schema from "../convex/schema";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/ownerTestAccess.ts": () => import("../convex/ownerTestAccess"),
  "../convex/desktop.ts": () => import("../convex/desktop"),
};
const commit = internal.ownerTestAccess.commit;
const status = api.desktop.status;

test("a complimentary owner pass is idempotent, scoped and usable through desktop sign-in", async () => {
  process.env.ADMIN_OWNER_SUBJECT = "user_test_owner";
  process.env.CLERK_JWT_ISSUER_DOMAIN = "https://clerk.example";
  process.env.PORTAL_ORIGIN = "https://portal.example";
  const t = convexTest(schema, modules);
  await assert.rejects(t.mutation(commit, { subject: "user_other", email: "other@example.com" }),
    /owner_access_required/);
  const first = await t.mutation(commit, { subject: "user_test_owner", email: "owner@example.com" });
  const again = await t.mutation(commit, { subject: "user_test_owner", email: "owner@example.com" });
  assert.equal(first.created, true);
  assert.equal(again.created, false);
  assert.equal(first.companyId, again.companyId);
  assert.equal(first.expiresAt, again.expiresAt);
  const requestId = await t.run(async (ctx) => {
    const company = await ctx.db.get(first.companyId);
    assert.equal(company?.stripeCustomerId, undefined);
    assert.equal(company?.voiceExpiresAt, first.expiresAt);
    assert.equal(company?.deviceLimit, 3);
    assert.equal((await ctx.db.query("adminAudit").collect()).length, 1);
    assert.equal((await ctx.db.query("billingInvoices").collect()).length, 0);
    assert.equal((await ctx.db.query("billingCheckouts").collect()).length, 0);
    return ctx.db.insert("desktopRequests", {
      claimHash: "test-claim", installationHash: "test-installation", deviceName: "Owner test PC",
      agreementVersion: "pilingual-user-2026-11-17", expiresAt: Date.now() + 60_000,
    });
  });
  const person = (subject: string) => t.withIdentity({
    issuer: process.env.CLERK_JWT_ISSUER_DOMAIN, azp: process.env.PORTAL_ORIGIN,
    sid: "sess_test", subject,
  });
  const available = await person("user_test_owner").query(status, { requestId });
  assert.equal(available.companies.length, 1);
  assert.equal(available.companies[0].active, true);
  assert.equal((await person("user_other").query(status, { requestId })).companies.length, 0);
  const checkoutId = await t.run(async (ctx) => {
    const id = await ctx.db.insert("billingCheckouts", {
      claimHash: "checkout-claim", companyName: "Unfinished test", email: "owner@example.com",
      deviceName: "Owner test PC", agreementVersion: "pilingual-user-2026-11-17",
      agreementAcceptedAt: Date.now(), deviceLimit: 3, clerkSubject: "user_test_owner",
      desktopRequestId: requestId,
    });
    await ctx.db.patch(requestId, { subject: "user_other", checkoutId: id });
    return id;
  });
  await assert.rejects(t.mutation(internal.ownerTestAccess.expirePendingSignIn, { requestId }),
    /owner_access_required/);
  await t.run((ctx) => ctx.db.patch(requestId, { subject: "user_test_owner" }));
  await assert.rejects(t.mutation(internal.ownerTestAccess.expirePendingSignIn, { requestId }),
    /checkout_not_expired/);
  await t.run((ctx) => ctx.db.patch(checkoutId, { failure: "expired" }));
  await t.mutation(internal.ownerTestAccess.expirePendingSignIn, { requestId });
  await assert.rejects(person("user_test_owner").query(status, { requestId }), /desktop_request_expired/);
});
