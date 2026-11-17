import { paginationOptsValidator, type PaginationOptions } from "convex/server";
import { ConvexError, v, type Infer } from "convex/values";
import { internalMutation, mutation, query, type QueryCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { billingOffering } from "./billingSchema";
import { requireOwner } from "./ownerAuth";
import { allocationFields } from "./settlementSchema";
import {
  balanceAmounts, balanceRow, emptyBalance, invoiceReversals, migrationKey,
  settlementBalance, settlementMigration, settlementReady, settlePositions, syncCommission,
} from "./settlementLedger";

export { settlementBalance, settlementReady } from "./settlementLedger";

const pageLimit = 50;
const lineLimit = 64;
const codeValidator = v.string();

const summaryValidator = v.object({
  earned: v.number(),
  available: v.number(),
  held: v.number(),
  paid: v.number(),
  adjustments: v.number(),
});

const earningsFields = {
  date: v.number(),
  offering: billingOffering,
  earned: v.number(),
  held: v.number(),
  paid: v.number(),
  reversed: v.number(),
  adjustment: v.number(),
};

const pageFields = {
  continueCursor: v.string(),
  isDone: v.boolean(),
};
const ledgerFields = {
  ...pageFields,
  ready: v.boolean(),
  summary: summaryValidator,
};
const payoutFields = {
  date: v.number(),
  amount: v.number(),
};
const ownerPayoutValidator = v.object({
  ...payoutFields,
  id: v.id("affiliatePayouts"),
  reference: v.string(),
});

export const affiliateEarningsValidator = v.object({
  ...ledgerFields,
  entries: v.array(v.object(earningsFields)),
  payouts: v.array(v.object(payoutFields)),
});

const ownerEarningsValidator = v.object({
  ...ledgerFields,
  entries: v.array(v.object({
    ...earningsFields,
    invoiceId: v.id("billingInvoices"),
    stripeInvoiceId: v.string(),
  })),
  payouts: v.array(ownerPayoutValidator),
});

const planValidator = v.object({
  amount: v.number(),
  invoiceCount: v.number(),
  revision: v.number(),
  draftId: v.union(v.id("affiliatePayoutDrafts"), v.null()),
  reviewChanged: v.boolean(),
});

const lineValidator = v.object(allocationFields);
type Line = Infer<typeof lineValidator>;

function codeKey(code: string) {
  const key = code.trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9_-]{0,62}$/.test(key)) throw new ConvexError("Enter a valid affiliate code.");
  return key;
}

function payoutHistory(ctx: QueryCtx, code: string) {
  return ctx.db.query("affiliatePayouts").withIndex("by_code", (q) => q.eq("code", code)).order("desc");
}

function boundedPage({ cursor, numItems }: PaginationOptions): PaginationOptions {
  if (!Number.isInteger(numItems) || numItems < 1 || (cursor?.length ?? 0) > 4096) {
    throw new ConvexError("Invalid pagination.");
  }
  return { cursor, numItems: Math.min(pageLimit, numItems) };
}

async function earningsPage(ctx: QueryCtx, code: string, paginationOpts: PaginationOptions) {
  const [ready, summary, { page, continueCursor, isDone }, payouts] = await Promise.all([
    settlementReady(ctx),
    settlementBalance(ctx, code),
    ctx.db.query("affiliateCommissionPositions")
      .withIndex("by_code_and_date", (q) => q.eq("code", code)).order("desc").paginate(boundedPage(paginationOpts)),
    payoutHistory(ctx, code).take(20),
  ]);
  return { ready, summary, page, payouts, continueCursor, isDone };
}

function earningsEntry(row: Doc<"affiliateCommissionPositions">) {
  const { date, offering, earned, held, settled, reversed, debt } = row;
  return { date, offering, earned, held, paid: settled, reversed, adjustment: debt };
}

function ownerPayout(row: Doc<"affiliatePayouts">) {
  return { id: row._id, date: row.date, amount: row.amount, reference: row.reference };
}

export async function affiliateEarnings(ctx: QueryCtx, code: string, paginationOpts: PaginationOptions) {
  const { page, payouts, ...rest } = await earningsPage(ctx, code, paginationOpts);
  return {
    ...rest,
    entries: page.map(earningsEntry),
    payouts: payouts.map(({ date, amount }) => ({ date, amount })),
  };
}

export const ownerEarnings = query({
  args: { code: codeValidator, paginationOpts: paginationOptsValidator },
  returns: ownerEarningsValidator,
  handler: async (ctx, { code, paginationOpts }) => {
    await requireOwner(ctx);
    const { page, payouts, ...rest } = await earningsPage(ctx, codeKey(code), paginationOpts);
    return {
      ...rest,
      entries: page.map((row) => ({
        ...earningsEntry(row), invoiceId: row.invoiceId, stripeInvoiceId: row.stripeInvoiceId,
      })),
      payouts: payouts.map(ownerPayout),
    };
  },
});

export const ownerPayoutHistory = query({
  args: { code: codeValidator, paginationOpts: paginationOptsValidator },
  returns: v.object({ ...pageFields, page: v.array(ownerPayoutValidator) }),
  handler: async (ctx, { code, paginationOpts }) => {
    await requireOwner(ctx);
    const { page, continueCursor, isDone } = await payoutHistory(ctx, codeKey(code)).paginate(boundedPage(paginationOpts));
    return { continueCursor, isDone, page: page.map(ownerPayout) };
  },
});

function preparedDraft(ctx: QueryCtx, code: string) {
  return ctx.db.query("affiliatePayoutDrafts")
    .withIndex("by_code_and_status", (q) => q.eq("code", code).eq("status", "prepared")).unique();
}

function line(row: Doc<"affiliateCommissionPositions">, amount: number): Line {
  return { invoiceId: row.invoiceId, stripeInvoiceId: row.stripeInvoiceId, offering: row.offering, amount };
}

async function planPayout(ctx: QueryCtx, code: string) {
  const balance = await balanceRow(ctx, code) ?? emptyBalance;
  const { available } = balanceAmounts(balance);
  const { revision } = balance;
  if (available === 0 || !(await settlementReady(ctx))) return { amount: 0, revision, lines: [] };

  const [credits, adjustments] = await Promise.all([
    ctx.db.query("affiliateCommissionPositions").withIndex("by_code_and_due",
      (q) => q.eq("code", code).gt("due", 0)).order("desc").take(lineLimit),
    ctx.db.query("affiliateCommissionPositions").withIndex("by_code_and_debt",
      (q) => q.eq("code", code).lt("debt", 0)).take(lineLimit),
  ]);
  const creditsTotal = credits.reduce((sum, row) => sum + row.due, 0);
  const amount = Math.min(available, creditsTotal);
  const lines: Line[] = [];
  // Apply realized debt up to the room in this batch. The global available
  // balance reserves the rest, including open disputes on paid invoices.
  let debtCapacity = creditsTotal - amount;
  let gross = amount;
  for (const row of adjustments) {
    if (debtCapacity === 0) break;
    const adjustment = Math.min(-row.debt, debtCapacity);
    lines.push(line(row, -adjustment));
    gross += adjustment;
    debtCapacity -= adjustment;
  }
  for (const row of credits) {
    if (gross === 0) break;
    const plus = Math.min(row.due, gross);
    lines.push(line(row, plus));
    gross -= plus;
  }
  return { amount, revision, lines };
}

export const payoutPreview = query({
  args: { code: codeValidator },
  returns: planValidator,
  handler: async (ctx, { code: raw }) => {
    await requireOwner(ctx);
    const code = codeKey(raw);
    const draft = await preparedDraft(ctx, code);
    if (draft) {
      const balance = await balanceRow(ctx, code);
      return {
        amount: draft.amount, invoiceCount: draft.lines.length, revision: draft.revision, draftId: draft._id,
        reviewChanged: balance?.revision !== draft.revision,
      };
    }
    const { amount, revision, lines } = await planPayout(ctx, code);
    return { amount, invoiceCount: lines.length, revision, draftId: null, reviewChanged: false };
  },
});

export const preparePayout = mutation({
  args: { code: codeValidator, amount: v.number(), revision: v.number() },
  returns: v.id("affiliatePayoutDrafts"),
  handler: async (ctx, args) => {
    const actor = await requireOwner(ctx);
    const code = codeKey(args.code);
    if (!(await ctx.db.query("affiliatePartners").withIndex("by_code", (q) => q.eq("code", code)).unique())) {
      throw new ConvexError("Affiliate code not found.");
    }
    const existing = await preparedDraft(ctx, code);
    if (existing) {
      if (existing.amount === args.amount && existing.revision === args.revision) return existing._id;
      throw new ConvexError("This affiliate already has a prepared payout.");
    }
    const { amount, revision, lines } = await planPayout(ctx, code);
    if (amount <= 0) throw new ConvexError("No commission is available to pay.");
    if (args.amount !== amount || args.revision !== revision) {
      throw new ConvexError("The balance changed. Refresh the payout preview.");
    }
    const occurredAt = Date.now();
    const id = await ctx.db.insert("affiliatePayoutDrafts", {
      code, amount, revision, lines, createdAt: occurredAt, status: "prepared",
    });
    await ctx.db.insert("adminAudit", {
      actor, action: "affiliate.payout_prepared", reason: "Prepared payout allocations",
      occurredAt, partnerCode: code,
    });
    return id;
  },
});

function auditReason(reason: string) {
  const trimmed = reason.trim();
  if (!trimmed || trimmed.length > 400) throw new ConvexError("Enter a reason of up to 400 characters.");
  return trimmed;
}

export const recordPayout = mutation({
  args: { draftId: v.id("affiliatePayoutDrafts"), reference: v.string(), reason: v.string() },
  returns: v.id("affiliatePayouts"),
  handler: async (ctx, { draftId, reference: raw, reason }) => {
    const actor = await requireOwner(ctx);
    const reference = raw.trim().normalize("NFKC");
    if (!/^[\x20-\x7e]{1,120}$/.test(reference)) throw new ConvexError("Enter a valid transfer reference.");
    const referenceKey = reference.toUpperCase();
    const draft = await ctx.db.get(draftId);
    if (!draft || draft.status === "cancelled") throw new ConvexError("Prepared payout unavailable.");
    const previous = await ctx.db.query("affiliatePayouts")
      .withIndex("by_referenceKey", (q) => q.eq("referenceKey", referenceKey)).unique();
    if (previous) {
      if (previous._id === draft.payoutId) return previous._id;
      throw new ConvexError("Transfer reference has already been recorded.");
    }
    if (draft.status === "recorded") throw new ConvexError("This payout has already been recorded.");

    const date = Date.now();
    const payoutId = await ctx.db.insert("affiliatePayouts", {
      code: draft.code, reference, referenceKey, amount: draft.amount, date,
    });
    for (const allocation of draft.lines) {
      await ctx.db.insert("affiliatePayoutAllocations", { payoutId, ...allocation });
    }
    await settlePositions(ctx, draft.code, draft.amount, draft.lines);
    await ctx.db.patch(draftId, { status: "recorded", payoutId });
    await ctx.db.insert("adminAudit", {
      actor, action: "affiliate.payout_recorded", reason: auditReason(reason),
      occurredAt: date, partnerCode: draft.code,
    });
    return payoutId;
  },
});

export const cancelPayout = mutation({
  args: { draftId: v.id("affiliatePayoutDrafts"), reason: v.string() },
  returns: v.null(),
  handler: async (ctx, { draftId, reason }) => {
    const actor = await requireOwner(ctx);
    const draft = await ctx.db.get(draftId);
    if (!draft || draft.status !== "prepared") throw new ConvexError("Prepared payout unavailable.");
    await ctx.db.patch(draftId, { status: "cancelled" });
    await ctx.db.insert("adminAudit", {
      actor, action: "affiliate.payout_cancelled", reason: auditReason(reason),
      occurredAt: Date.now(), partnerCode: draft.code,
    });
    return null;
  },
});

export const payoutBreakdown = query({
  args: { id: v.id("affiliatePayouts") },
  returns: v.object({
    ...payoutFields,
    reference: v.string(),
    lines: v.array(v.object({ stripeInvoiceId: v.string(), offering: billingOffering, amount: v.number() })),
  }),
  handler: async (ctx, { id }) => {
    await requireOwner(ctx);
    const payout = await ctx.db.get(id);
    if (!payout) throw new ConvexError("Payout record not found.");
    const lines = await ctx.db.query("affiliatePayoutAllocations")
      .withIndex("by_payoutId", (q) => q.eq("payoutId", id)).take(lineLimit * 2);
    return {
      amount: payout.amount, date: payout.date, reference: payout.reference,
      lines: lines.map(({ stripeInvoiceId, offering, amount }) => ({ stripeInvoiceId, offering, amount })),
    };
  },
});

export const backfill = internalMutation({
  args: {},
  returns: v.object({ ready: v.boolean(), processed: v.number() }),
  handler: async (ctx) => {
    const state = await settlementMigration(ctx);
    if (state?.ready) return { ready: true, processed: 0 };
    const { page, continueCursor, isDone } = await ctx.db.query("billingInvoices")
      .withIndex("by_partnerCode", (q) => q.gt("partnerCode", undefined))
      .paginate({ cursor: state?.cursor ?? null, numItems: 30 });
    for (const invoice of page) {
      const { commission } = await invoiceReversals(ctx, invoice);
      const commissionAmount = commission.earned - commission.held;
      if (invoice.commissionAmount !== commissionAmount) {
        await ctx.db.patch(invoice._id, { commissionAmount });
      }
      await syncCommission(ctx, invoice, commission);
    }
    const progress = { cursor: isDone ? null : continueCursor, ready: isDone };
    if (state) await ctx.db.patch(state._id, progress);
    else await ctx.db.insert("settlementMigration", { key: migrationKey, ...progress });
    return { ready: isDone, processed: page.length };
  },
});
