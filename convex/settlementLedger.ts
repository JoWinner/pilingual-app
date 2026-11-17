import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { disputeState, invoiceCommission } from "./settlementPolicy";

type LedgerInvoice = Pick<Doc<"billingInvoices">, "stripeInvoiceId" | "amountPaid" | "eligibleAmount">;

export async function invoiceReversals(ctx: MutationCtx, invoice: LedgerInvoice) {
  const [refunds, disputes] = await Promise.all([
    ctx.db.query("billingRefunds").withIndex("by_stripeInvoiceId_and_stripeChargeId",
      (q) => q.eq("stripeInvoiceId", invoice.stripeInvoiceId)).take(101),
    ctx.db.query("billingDisputes").withIndex("by_stripeInvoiceId_and_stripeDisputeId",
      (q) => q.eq("stripeInvoiceId", invoice.stripeInvoiceId)).take(101),
  ]);
  if (refunds.length > 100 || disputes.length > 100) throw new Error("Invoice reversal limit exceeded");
  return {
    refundedAmount: refunds.reduce((sum, refund) => sum + refund.refundedAmount, 0),
    disputedAmount: disputes.reduce((sum, dispute) =>
      sum + (disputeState(dispute.status) === "released" ? 0 : dispute.amount), 0),
    commission: invoiceCommission(invoice, refunds, disputes),
  };
}

export const migrationKey = "affiliate-commission-v1";

export function settlementMigration(ctx: QueryCtx) {
  return ctx.db.query("settlementMigration").withIndex("by_key", (q) => q.eq("key", migrationKey)).unique();
}

export async function settlementReady(ctx: QueryCtx) {
  return (await settlementMigration(ctx))?.ready ?? false;
}

export const emptyBalance = { earned: 0, held: 0, paid: 0, debt: 0, revision: 0 };

export function balanceRow(ctx: QueryCtx, code: string) {
  return ctx.db.query("affiliateBalances").withIndex("by_code", (q) => q.eq("code", code)).unique();
}

export function balanceAmounts({ earned, held, paid, debt }: typeof emptyBalance) {
  return { earned, held, paid, adjustments: debt, available: Math.max(0, earned - held - paid) };
}

export async function settlementBalance(ctx: QueryCtx, code: string) {
  return balanceAmounts(await balanceRow(ctx, code) ?? emptyBalance);
}

async function updateBalance(
  ctx: MutationCtx,
  code: string,
  delta: Omit<typeof emptyBalance, "revision">,
) {
  const row = await balanceRow(ctx, code);
  const prior = row ?? emptyBalance;
  const updated = {
    earned: prior.earned + delta.earned,
    held: prior.held + delta.held,
    paid: prior.paid + delta.paid,
    debt: prior.debt + delta.debt,
    revision: prior.revision + 1,
  };
  if (row) await ctx.db.patch(row._id, updated);
  else await ctx.db.insert("affiliateBalances", { code, ...updated });
}

function positionAmounts(earned: number, held: number, settled: number) {
  return { due: Math.max(0, earned - held - settled), debt: Math.min(0, earned - settled) };
}

export function commissionPosition(ctx: QueryCtx, invoiceId: Id<"billingInvoices">) {
  return ctx.db.query("affiliateCommissionPositions")
    .withIndex("by_invoiceId", (q) => q.eq("invoiceId", invoiceId)).unique();
}

export async function syncCommission(
  ctx: MutationCtx,
  invoice: Doc<"billingInvoices">,
  commission: ReturnType<typeof invoiceCommission>,
) {
  if (!invoice.partnerCode) return;
  const prior = await commissionPosition(ctx, invoice._id);
  if (prior && prior.earned === commission.earned && prior.held === commission.held &&
    prior.reversed === commission.reversed) return;

  const settled = prior?.settled ?? 0;
  const amounts = positionAmounts(commission.earned, commission.held, settled);
  if (prior) await ctx.db.patch(prior._id, { ...commission, ...amounts });
  else await ctx.db.insert("affiliateCommissionPositions", {
    invoiceId: invoice._id,
    stripeInvoiceId: invoice.stripeInvoiceId,
    code: invoice.partnerCode,
    offering: invoice.offering,
    date: invoice.paidAt ?? invoice._creationTime,
    ...commission,
    ...amounts,
    settled,
  });

  await updateBalance(ctx, invoice.partnerCode, {
    earned: commission.earned - (prior?.earned ?? 0),
    held: commission.held - (prior?.held ?? 0),
    paid: 0,
    debt: amounts.debt - (prior?.debt ?? 0),
  });
}

export async function settlePositions(
  ctx: MutationCtx,
  code: string,
  amount: number,
  lines: { invoiceId: Id<"billingInvoices">; amount: number }[],
) {
  let debtDelta = 0;
  for (const line of lines) {
    const position = await commissionPosition(ctx, line.invoiceId);
    if (!position || position.code !== code) throw new Error("Payout allocation no longer matches affiliate");
    const settled = position.settled + line.amount;
    const amounts = positionAmounts(position.earned, position.held, settled);
    debtDelta += amounts.debt - position.debt;
    await ctx.db.patch(position._id, { settled, ...amounts });
  }
  await updateBalance(ctx, code, { earned: 0, held: 0, paid: amount, debt: debtDelta });
}
