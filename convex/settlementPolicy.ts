import { commissionInCents } from "./billingPolicy";

type ChargePortion = { stripeChargeId?: string; chargeAmount?: number };
type Refund = ChargePortion & { refundedAmount: number };
type Dispute = ChargePortion & { amount: number; status: string };

const releasedStatuses = new Set(["won", "warning_closed", "prevented"]);

export function disputeState(status: string): "held" | "lost" | "released" {
  if (status === "lost") return "lost";
  return releasedStatuses.has(status) ? "released" : "held";
}

export function invoiceCommission(
  invoice: { amountPaid: number; eligibleAmount: number },
  refunds: Refund[],
  disputes: Dispute[],
) {
  const charges = new Map<string | undefined, { cap: number; actual: number; pending: number }>();
  function charge(row: ChargePortion) {
    let portion = charges.get(row.stripeChargeId);
    if (!portion) {
      portion = { cap: invoice.amountPaid, actual: 0, pending: 0 };
      charges.set(row.stripeChargeId, portion);
    }
    if (row.chargeAmount !== undefined) portion.cap = Math.min(portion.cap, row.chargeAmount);
    return portion;
  }

  for (const refund of refunds) charge(refund).actual += refund.refundedAmount;
  for (const dispute of disputes) {
    const state = disputeState(dispute.status);
    if (state === "released") continue;
    const portion = charge(dispute);
    if (state === "lost") portion.actual += dispute.amount;
    else portion.pending += dispute.amount;
  }

  let actual = 0;
  let pending = 0;
  for (const portion of charges.values()) {
    const reversed = Math.min(portion.cap, portion.actual);
    actual += reversed;
    pending += Math.min(portion.cap - reversed, portion.pending);
  }

  const { amountPaid, eligibleAmount } = invoice;
  const commissionAfter = (amount: number) =>
    commissionInCents(eligibleAmount, amountPaid > 0
      ? Math.round(eligibleAmount * Math.min(amountPaid, amount) / amountPaid)
      : eligibleAmount);
  const earned = commissionAfter(actual);
  return {
    earned,
    held: earned - commissionAfter(actual + pending),
    reversed: commissionInCents(eligibleAmount, 0) - earned,
  };
}
