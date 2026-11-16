import { v, ConvexError, type Infer } from "convex/values";
import { internalMutation, internalQuery, type MutationCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { accountSnapshot, accountValidator, createDevice } from "./accounts";
import { billingOffering, checkoutFailure } from "./billingSchema";
import { commissionInCents } from "./billingPolicy";

const orderFields = {
  claimHash: v.string(),
  companyName: v.string(),
  email: v.string(),
  deviceName: v.string(),
  agreementVersion: v.string(),
  deviceLimit: v.number(),
  partnerCode: v.optional(v.string()),
};

const invoiceFields = {
  stripeInvoiceId: v.string(),
  stripeCustomerId: v.string(),
  stripeSubscriptionId: v.string(),
  periodStart: v.number(),
  periodEnd: v.number(),
  amountPaid: v.number(),
  eligibleAmount: v.number(),
};

const orderRef = v.object({
  id: v.id("billingCheckouts"),
  createdAt: v.number(),
  deviceLimit: v.number(),
  stripeSessionId: v.optional(v.string()),
  companyId: v.optional(v.id("companies")),
  failure: v.optional(checkoutFailure),
  partnerCode: v.optional(v.string()),
});

function orderReference(order: Doc<"billingCheckouts">): Infer<typeof orderRef> {
  return {
    id: order._id,
    createdAt: order.agreementAcceptedAt,
    deviceLimit: order.deviceLimit,
    stripeSessionId: order.stripeSessionId,
    companyId: order.companyId,
    failure: order.failure,
    partnerCode: order.partnerCode,
  };
}

export const partnerEnabled = internalQuery({
  args: { code: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { code }) => {
    const partner = await ctx.db.query("affiliatePartners")
      .withIndex("by_code", (q) => q.eq("code", code)).unique();
    return partner?.enabled ?? false;
  },
});

export const setPartner = internalMutation({
  args: { code: v.string(), enabled: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { code: raw, enabled }) => {
    const code = raw.trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9_-]{0,62}$/.test(code)) throw new Error("Invalid partner code");
    const partner = await ctx.db.query("affiliatePartners")
      .withIndex("by_code", (q) => q.eq("code", code)).unique();
    if (partner) await ctx.db.patch(partner._id, { enabled });
    else await ctx.db.insert("affiliatePartners", { code, enabled });
    return null;
  },
});

export const reserveCheckout = internalMutation({
  args: orderFields,
  returns: orderRef,
  handler: async (ctx, args): Promise<Infer<typeof orderRef>> => {
    const order = await ctx.db.query("billingCheckouts")
      .withIndex("by_claimHash", (q) => q.eq("claimHash", args.claimHash)).unique();
    if (order) {
      if (order.companyName !== args.companyName || order.email !== args.email
        || order.deviceName !== args.deviceName || order.agreementVersion !== args.agreementVersion
        || order.partnerCode !== args.partnerCode) {
        throw new ConvexError("checkout_conflict");
      }
      return orderReference(order);
    }
    const { partnerCode } = args;
    if (partnerCode) {
      const partner = await ctx.db.query("affiliatePartners")
        .withIndex("by_code", (q) => q.eq("code", partnerCode)).unique();
      if (!partner?.enabled) throw new ConvexError("invalid_partner_code");
    }
    const createdAt = Date.now();
    const id = await ctx.db.insert("billingCheckouts", {
      ...args,
      agreementAcceptedAt: createdAt,
    });
    return { id, createdAt, deviceLimit: args.deviceLimit, partnerCode: args.partnerCode };
  },
});

export const getOrder = internalQuery({
  args: { checkoutId: v.string() },
  returns: v.union(v.null(), orderRef),
  handler: async (ctx, { checkoutId }) => {
    const id = ctx.db.normalizeId("billingCheckouts", checkoutId);
    const order = id ? await ctx.db.get(id) : null;
    return order ? orderReference(order) : null;
  },
});

export const rememberSession = internalMutation({
  args: {
    checkoutId: v.id("billingCheckouts"),
    stripeSessionId: v.string(),
    failure: v.optional(checkoutFailure),
  },
  returns: v.null(),
  handler: async (ctx, { checkoutId, stripeSessionId, failure }) => {
    const order = await ctx.db.get(checkoutId);
    if (!order) throw new Error("Checkout does not exist");
    if (order.stripeSessionId && order.stripeSessionId !== stripeSessionId) {
      throw new Error("Stripe session does not match checkout");
    }
    await ctx.db.patch(checkoutId, {
      stripeSessionId,
      failure: order.companyId ? undefined : failure ?? order.failure,
    });
    return null;
  },
});

type Invoice = { [Field in keyof typeof invoiceFields]: (typeof invoiceFields)[Field]["type"] };

async function reversals(ctx: MutationCtx, stripeInvoiceId: string) {
  const [refunds, disputes] = await Promise.all([
    ctx.db.query("billingRefunds")
      .withIndex("by_stripeInvoiceId_and_stripeChargeId", (q) => q.eq("stripeInvoiceId", stripeInvoiceId))
      .take(100),
    ctx.db.query("billingDisputes")
      .withIndex("by_stripeInvoiceId_and_stripeDisputeId", (q) => q.eq("stripeInvoiceId", stripeInvoiceId))
      .take(100),
  ]);
  return {
    refundedAmount: refunds.reduce((total, refund) => total + refund.refundedAmount, 0),
    disputedAmount: disputes.reduce((total, dispute) => {
      const hold = !["won", "warning_closed", "prevented"].includes(dispute.status);
      return total + (hold ? dispute.amount : 0);
    }, 0),
  };
}

function ledgerAmounts(
  invoice: Pick<Invoice, "eligibleAmount" | "amountPaid">,
  totals: { refundedAmount: number; disputedAmount: number },
  partnerCode?: string,
) {
  const reversedAmount = Math.min(invoice.amountPaid, totals.refundedAmount + totals.disputedAmount);
  const eligibleReversed = Math.round(invoice.eligibleAmount * reversedAmount / invoice.amountPaid);
  return {
    ...totals,
    commissionAmount: partnerCode ? commissionInCents(invoice.eligibleAmount, eligibleReversed) : 0,
  };
}

export const finishCheckout = internalMutation({
  args: {
    checkoutId: v.id("billingCheckouts"),
    stripeSessionId: v.string(),
    voiceSubscriptionId: v.optional(v.string()),
    voiceStartsAt: v.number(),
    voiceExpiresAt: v.number(),
    invoice: v.object(invoiceFields),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const order = await ctx.db.get(args.checkoutId);
    if (!order || (order.stripeSessionId && order.stripeSessionId !== args.stripeSessionId)) {
      throw new Error("Stripe session does not match checkout");
    }
    if (order.companyId) return null;
    const invoice = args.invoice;
    const totals = await reversals(ctx, invoice.stripeInvoiceId);
    if (totals.refundedAmount >= invoice.amountPaid) {
      await ctx.db.patch(order._id, { stripeSessionId: args.stripeSessionId, failure: "payment_failed" });
      return null;
    }
    if (!args.voiceSubscriptionId) throw new Error("Voice subscription is missing");
    const companyId = await ctx.db.insert("companies", {
      name: order.companyName,
      contactEmail: order.email,
      agreementVersion: order.agreementVersion,
      agreementAcceptedAt: order.agreementAcceptedAt,
      stripeCustomerId: invoice.stripeCustomerId,
      deviceLimit: order.deviceLimit,
      licenseExpiresAt: invoice.periodEnd,
      voiceStartsAt: args.voiceStartsAt,
      voiceExpiresAt: args.voiceExpiresAt,
    });
    await ctx.db.patch(order._id, {
      stripeSessionId: args.stripeSessionId,
      stripeCustomerId: invoice.stripeCustomerId,
      annualSubscriptionId: invoice.stripeSubscriptionId,
      voiceSubscriptionId: args.voiceSubscriptionId,
      initialInvoiceId: invoice.stripeInvoiceId,
      activeAnnualInvoiceId: invoice.stripeInvoiceId,
      activeVoiceInvoiceId: invoice.stripeInvoiceId,
      companyId,
      failure: undefined,
    });
    await ctx.db.insert("billingInvoices", {
      ...invoice,
      companyId,
      offering: "annual",
      partnerCode: order.partnerCode,
      ...ledgerAmounts(invoice, totals, order.partnerCode),
    });
    return null;
  },
});

export const claimCheckout = internalMutation({
  args: { checkoutId: v.string(), claimHash: v.string(), tokenHash: v.string() },
  returns: v.union(
    v.literal("missing"),
    v.literal("unavailable"),
    v.null(),
    accountValidator,
  ),
  handler: async (ctx, { checkoutId, claimHash, tokenHash }) => {
    const id = ctx.db.normalizeId("billingCheckouts", checkoutId);
    const order = id ? await ctx.db.get(id) : null;
    if (!order || order.claimHash !== claimHash) return "missing";
    if (order.failure) return "unavailable";
    if (!order.companyId) return null;
    const company = await ctx.db.get(order.companyId);
    if (!company) return "unavailable";
    const now = Date.now();
    if (order.claimedDeviceId) {
      const device = await ctx.db.get(order.claimedDeviceId);
      if (!device || device.revokedAt !== undefined || device.tokenHash !== tokenHash) return "unavailable";
      return accountSnapshot(ctx, company, device, now);
    }
    if (company.licenseExpiresAt <= now) return "unavailable";
    const device = await createDevice(ctx, {
      company,
      name: order.deviceName,
      tokenHash,
      role: "admin",
      agreementVersion: order.agreementVersion,
      now,
    });
    if (!device) return "unavailable";
    await ctx.db.patch(order._id, { claimedDeviceId: device._id });
    return accountSnapshot(ctx, company, device, now);
  },
});

export const recordPaidInvoice = internalMutation({
  args: { invoice: v.object(invoiceFields), offering: billingOffering },
  returns: v.null(),
  handler: async (ctx, { invoice, offering }) => {
    const previous = await ctx.db.query("billingInvoices")
      .withIndex("by_stripeInvoiceId", (q) => q.eq("stripeInvoiceId", invoice.stripeInvoiceId)).unique();
    if (previous) return null;
    const order = await ctx.db.query("billingCheckouts")
      .withIndex("by_stripeCustomerId", (q) => q.eq("stripeCustomerId", invoice.stripeCustomerId)).unique();
    if (!order?.companyId) return null;
    const subscriptionId = offering === "annual" ? order.annualSubscriptionId : order.voiceSubscriptionId;
    if (subscriptionId !== invoice.stripeSubscriptionId) return null;
    const company = await ctx.db.get(order.companyId);
    if (!company) return null;
    const totals = await reversals(ctx, invoice.stripeInvoiceId);
    await ctx.db.insert("billingInvoices", {
      ...invoice,
      companyId: company._id,
      offering,
      partnerCode: order.partnerCode,
      ...ledgerAmounts(invoice, totals, order.partnerCode),
    });
    if (totals.refundedAmount >= invoice.amountPaid) return null;
    if (offering === "annual" && invoice.periodEnd > company.licenseExpiresAt) {
      await ctx.db.patch(company._id, { licenseExpiresAt: invoice.periodEnd });
      await ctx.db.patch(order._id, { activeAnnualInvoiceId: invoice.stripeInvoiceId });
    }
    if (offering === "voice" && invoice.periodEnd > (company.voiceExpiresAt ?? 0)) {
      await ctx.db.patch(company._id, { voiceStartsAt: invoice.periodStart, voiceExpiresAt: invoice.periodEnd });
      await ctx.db.patch(order._id, { activeVoiceInvoiceId: invoice.stripeInvoiceId });
    }
    return null;
  },
});

async function reconcileLedger(ctx: MutationCtx, stripeInvoiceId: string) {
  const invoice = await ctx.db.query("billingInvoices")
    .withIndex("by_stripeInvoiceId", (q) => q.eq("stripeInvoiceId", stripeInvoiceId)).unique();
  if (!invoice) return;
  const totals = await reversals(ctx, stripeInvoiceId);
  await ctx.db.patch(invoice._id, ledgerAmounts(invoice, totals, invoice.partnerCode));
  if (totals.refundedAmount < invoice.amountPaid) return;

  const order = await ctx.db.query("billingCheckouts")
    .withIndex("by_stripeCustomerId", (q) => q.eq("stripeCustomerId", invoice.stripeCustomerId)).unique();
  if (!order?.companyId) return;
  const company = await ctx.db.get(order.companyId);
  if (!company) return;
  const now = Date.now();
  if (order.activeAnnualInvoiceId === stripeInvoiceId && company.licenseExpiresAt > now) {
    await ctx.db.patch(company._id, { licenseExpiresAt: now });
  }
  if (order.activeVoiceInvoiceId === stripeInvoiceId && (company.voiceExpiresAt ?? 0) > now) {
    await ctx.db.patch(company._id, { voiceExpiresAt: now });
  }
}

export const recordRefund = internalMutation({
  args: { stripeInvoiceId: v.string(), stripeChargeId: v.string(), refundedAmount: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const previous = await ctx.db.query("billingRefunds")
      .withIndex("by_stripeInvoiceId_and_stripeChargeId", (q) => q
        .eq("stripeInvoiceId", args.stripeInvoiceId)
        .eq("stripeChargeId", args.stripeChargeId)).unique();
    if (previous && previous.refundedAmount >= args.refundedAmount) return null;
    if (previous) await ctx.db.patch(previous._id, { refundedAmount: args.refundedAmount });
    else await ctx.db.insert("billingRefunds", args);
    await reconcileLedger(ctx, args.stripeInvoiceId);
    return null;
  },
});

export const recordDispute = internalMutation({
  args: {
    stripeInvoiceId: v.string(),
    stripeDisputeId: v.string(),
    amount: v.number(),
    status: v.string(),
    lastEventAt: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const previous = await ctx.db.query("billingDisputes")
      .withIndex("by_stripeInvoiceId_and_stripeDisputeId", (q) => q
        .eq("stripeInvoiceId", args.stripeInvoiceId)
        .eq("stripeDisputeId", args.stripeDisputeId)).unique();
    if (previous && previous.lastEventAt > args.lastEventAt) return null;
    if (previous) await ctx.db.patch(previous._id, args);
    else await ctx.db.insert("billingDisputes", args);
    await reconcileLedger(ctx, args.stripeInvoiceId);
    return null;
  },
});

export const recordActivity = internalMutation({
  args: {
    stripeEventId: v.string(),
    stripeCustomerId: v.string(),
    stripeResourceId: v.string(),
    type: v.string(),
    detail: v.optional(v.string()),
    occurredAt: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const previous = await ctx.db.query("billingActivity")
      .withIndex("by_stripeEventId", (q) => q.eq("stripeEventId", args.stripeEventId)).unique();
    if (!previous) await ctx.db.insert("billingActivity", args);
    return null;
  },
});

export const updateBillingEmail = internalMutation({
  args: { stripeCustomerId: v.string(), email: v.string() },
  returns: v.null(),
  handler: async (ctx, { stripeCustomerId, email }) => {
    const company = await ctx.db.query("companies")
      .withIndex("by_stripeCustomerId", (q) => q.eq("stripeCustomerId", stripeCustomerId)).unique();
    if (company) await ctx.db.patch(company._id, { contactEmail: email });
    return null;
  },
});
