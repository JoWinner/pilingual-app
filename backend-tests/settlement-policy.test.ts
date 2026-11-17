import assert from "node:assert/strict";
import { test } from "node:test";
import { invoiceCommission } from "../convex/settlementPolicy";

const invoice = { amountPaid: 40_500, eligibleAmount: 40_500 };

test("an open dispute places the affected commission on hold until the outcome is known", () => {
  const refund = { stripeChargeId: "a", chargeAmount: 40_500, refundedAmount: 500 };
  const dispute = { stripeChargeId: "a", chargeAmount: 40_500, amount: 3_000, status: "needs_response" };
  assert.deepEqual(invoiceCommission(invoice, [refund], [dispute]), { earned: 4_000, held: 300, reversed: 50 });
  assert.deepEqual(invoiceCommission(invoice, [refund], [{ ...dispute, status: "won" }]), {
    earned: 4_000, held: 0, reversed: 50,
  });
  assert.deepEqual(invoiceCommission(invoice, [refund], [{ ...dispute, status: "lost" }]), {
    earned: 3_700, held: 0, reversed: 350,
  });
});

test("the same charge cannot reverse commission on a second payment toward the invoice", () => {
  const refund = { stripeChargeId: "a", chargeAmount: 5_000, refundedAmount: 2_000 };
  const lost = { stripeChargeId: "a", chargeAmount: 5_000, amount: 5_000, status: "lost" };
  const otherRefund = { stripeChargeId: "b", chargeAmount: 35_500, refundedAmount: 1_000 };
  assert.deepEqual(invoiceCommission(invoice, [refund, otherRefund], [lost]), {
    earned: 3_450, held: 0, reversed: 600,
  });
});

test("an older dispute without charge attribution still respects the invoice paid cap", () => {
  const refund = { stripeChargeId: "a", refundedAmount: 10_500 };
  const open = { amount: 40_500, status: "under_review" };
  assert.deepEqual(invoiceCommission(invoice, [refund], [open]), { earned: 3_000, held: 3_000, reversed: 1_050 });
});

test("reversal commission uses the eligible portion of Stripe payments", () => {
  assert.deepEqual(invoiceCommission({ amountPaid: 500, eligibleAmount: 410 },
    [{ stripeChargeId: "a", refundedAmount: 120 }], []), { earned: 31, held: 0, reversed: 10 });
});
