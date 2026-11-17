import assert from "node:assert/strict";
import { test } from "node:test";
import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { internal } from "../convex/_generated/api";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/billingState.ts": () => import("../convex/billingState"),
  "../convex/settlement.ts": () => import("../convex/settlement"),
};

const paging = { numItems: 25, cursor: null };
const periodStart = Date.UTC(2027, 0, 20);
const periodEnd = Date.UTC(2028, 0, 20);

test("a migration preserves existing attribution and a completed payout survives later reversals", async (context) => {
  const issuer = "https://clerk.example";
  const subject = "user_owner";
  const originalIssuer = process.env.CLERK_JWT_ISSUER_DOMAIN;
  const originalSubject = process.env.ADMIN_OWNER_SUBJECT;
  process.env.CLERK_JWT_ISSUER_DOMAIN = issuer;
  process.env.ADMIN_OWNER_SUBJECT = subject;
  process.env.PORTAL_ORIGIN = "https://portal.example";
  context.after(() => {
    if (originalIssuer === undefined) delete process.env.CLERK_JWT_ISSUER_DOMAIN;
    else process.env.CLERK_JWT_ISSUER_DOMAIN = originalIssuer;
    if (originalSubject === undefined) delete process.env.ADMIN_OWNER_SUBJECT;
    else process.env.ADMIN_OWNER_SUBJECT = originalSubject;
  });

  const t = convexTest(schema, modules);
  const owner = t.withIdentity({
    issuer, subject, azp: "https://portal.example", sid: "sess_owner", fva: [0, 0], pilingual_role: "owner",
  });
  await t.run(async ({ db }) => {
    const companyId = await db.insert("companies", {
      name: "Private customer", contactEmail: "customer@example.com", deviceLimit: 3,
      licenseExpiresAt: periodEnd,
    });
    await db.insert("affiliatePartners", { code: "LEGACY", enabled: false });
    await db.insert("affiliatePartners", { code: "SECOND", enabled: true });
    for (const { code, id } of [{ code: "LEGACY", id: "in_legacy" }, { code: "SECOND", id: "in_second" }]) {
      await db.insert("billingInvoices", {
        stripeInvoiceId: id, stripeSubscriptionId: "sub_annual", stripeCustomerId: "cus_private",
        companyId, offering: "annual", periodStart, periodEnd, partnerCode: code,
        amountPaid: 40_500, eligibleAmount: 40_500, refundedAmount: 0, disputedAmount: 0, commissionAmount: 4_050,
      });
    }
    await db.insert("billingCheckouts", {
      companyId, companyName: "Private customer", email: "customer@example.com", partnerCode: "LEGACY",
      stripeCustomerId: "cus_private", voiceSubscriptionId: "sub_voice", claimHash: "private",
      deviceName: "Private device", deviceLimit: 3, agreementVersion: "test", agreementAcceptedAt: periodStart,
    });
  });

  const earnings = () => owner.query(anyApi.settlement.ownerEarnings, { code: "LEGACY", paginationOpts: paging });
  const preview = (code = "LEGACY") => owner.query(anyApi.settlement.payoutPreview, { code });
  async function prepare(code = "LEGACY") {
    const { amount, revision } = await preview(code);
    return owner.mutation(anyApi.settlement.preparePayout, { code, amount, revision });
  }

  await assert.rejects(t.query(anyApi.settlement.ownerEarnings, { code: "LEGACY", paginationOpts: paging }), /owner_access_required/);
  assert.equal((await earnings()).ready, false);
  assert.equal((await preview()).amount, 0);
  assert.deepEqual(await t.mutation(anyApi.settlement.backfill, {}), { ready: true, processed: 2 });
  assert.deepEqual(await t.mutation(anyApi.settlement.backfill, {}), { ready: true, processed: 0 });
  assert.deepEqual((await earnings()).summary, { earned: 4_050, available: 4_050, paid: 0, held: 0, adjustments: 0 });

  const [draftId, replayId] = await Promise.all([prepare(), prepare()]);
  assert.equal(draftId, replayId);
  const refund = { stripeInvoiceId: "in_legacy", stripeChargeId: "ch_legacy", chargeAmount: 40_500, refundedAmount: 1_000 };
  await t.mutation(internal.billingState.recordRefund, refund);
  await t.mutation(internal.billingState.recordRefund, refund);
  assert.equal((await preview()).reviewChanged, true);
  const args = { draftId, reference: "bank-1", reason: "Transfer completed" };
  const [first, replay] = await Promise.all([
    owner.mutation(anyApi.settlement.recordPayout, args),
    owner.mutation(anyApi.settlement.recordPayout, args),
  ]);
  assert.equal(first, replay);
  assert.deepEqual((await earnings()).summary, { earned: 3_950, available: 0, paid: 4_050, held: 0, adjustments: -100 });
  const history = await owner.query(anyApi.settlement.payoutBreakdown, { id: first });
  assert.deepEqual(history.lines, [{ stripeInvoiceId: "in_legacy", offering: "annual", amount: 4_050 }]);

  const secondDraft = await prepare("SECOND");
  await assert.rejects(owner.mutation(anyApi.settlement.recordPayout, { ...args, draftId: secondDraft, reference: " BANK-1 " }),
    /already been recorded/);

  const invoice = {
    stripeInvoiceId: "in_voice", stripeSubscriptionId: "sub_voice", stripeCustomerId: "cus_private",
    periodStart, periodEnd, amountPaid: 3_900, eligibleAmount: 3_900,
  };
  const dispute = {
    stripeInvoiceId: "in_voice", stripeChargeId: "ch_voice", stripeDisputeId: "dp_voice",
    chargeAmount: 3_900, amount: 1_500, lastEventAt: 1, status: "needs_response",
  };
  await t.mutation(internal.billingState.recordPaidInvoice, { invoice, offering: "voice" });
  await t.mutation(internal.billingState.recordPaidInvoice, { invoice, offering: "voice" });
  await t.mutation(internal.billingState.recordDispute, dispute);
  assert.deepEqual((await earnings()).summary, { earned: 4_340, available: 140, paid: 4_050, held: 150, adjustments: -100 });
  await t.mutation(internal.billingState.recordDispute, { ...dispute, status: "won", lastEventAt: 2 });
  await t.mutation(internal.billingState.recordDispute, dispute);
  assert.deepEqual((await earnings()).summary, { earned: 4_340, available: 290, paid: 4_050, held: 0, adjustments: -100 });
  const adjustedDraftId = await prepare();
  const adjustedPayout = await owner.mutation(anyApi.settlement.recordPayout, {
    draftId: adjustedDraftId, reference: "bank-2", reason: "Transfer completed",
  });
  const adjusted = await owner.query(anyApi.settlement.payoutBreakdown, { id: adjustedPayout });
  assert.equal(adjusted.amount, 290);
  assert.deepEqual(adjusted.lines, [
    { stripeInvoiceId: "in_legacy", offering: "annual", amount: -100 },
    { stripeInvoiceId: "in_voice", offering: "voice", amount: 390 },
  ]);
  assert.deepEqual((await earnings()).summary, { earned: 4_340, available: 0, paid: 4_340, held: 0, adjustments: 0 });
  assert.deepEqual(await owner.query(anyApi.settlement.payoutBreakdown, { id: first }), history);
});
