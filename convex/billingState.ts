import { v, ConvexError, type Infer } from "convex/values";
import { internalMutation, internalQuery, type MutationCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { accountSnapshot, accountValidator, createDevice } from "./accounts";
import { billingOffering, checkoutFailure } from "./billingSchema";
import { invoiceReversals, syncCommission } from "./settlementLedger";
import { disputeState } from "./settlementPolicy";
import { REALTIME_MONTHLY_AMOUNT } from "./billingPolicy";

const orderFields = {
  clerkSubject: v.optional(v.string()),
  desktopRequestId: v.optional(v.id("desktopRequests")),
  claimHash: v.string(),
  companyName: v.string(),
  email: v.string(),
  deviceName: v.string(),
  agreementVersion: v.string(),
  deviceLimit: v.number(),
  partnerCode: v.optional(v.string()),
  checkoutOffering: v.optional(v.literal("realtime")),
  billingTermsVersion: v.optional(v.string()),
};

const invoiceFields = {
  stripeInvoiceId: v.string(),
  stripeCustomerId: v.string(),
  stripeSubscriptionId: v.string(),
  periodStart: v.number(),
  periodEnd: v.number(),
  amountPaid: v.number(),
  eligibleAmount: v.number(),
  paidAt: v.optional(v.number()),
};

const orderRef = v.object({
  id: v.id("billingCheckouts"),
  createdAt: v.number(),
  deviceLimit: v.number(),
  stripeSessionId: v.optional(v.string()),
  companyId: v.optional(v.id("companies")),
  failure: v.optional(checkoutFailure),
  partnerCode: v.optional(v.string()),
  checkoutOffering: v.optional(v.literal("realtime")),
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
    checkoutOffering: order.checkoutOffering,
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
    else {
      const pending = await ctx.db.query("affiliateLinks").withIndex("by_code_and_purpose", (q) =>
        q.eq("code", code).eq("purpose", "signup")).unique();
      if (pending && pending.expiresAt > Date.now()) throw new ConvexError("affiliate_code_reserved");
      await ctx.db.insert("affiliatePartners", { code, enabled });
    }
    return null;
  },
});

export const reserveCheckout = internalMutation({
  args: orderFields,
  returns: orderRef,
  handler: async (ctx, args): Promise<Infer<typeof orderRef>> => {
    const request = args.desktopRequestId ? await ctx.db.get(args.desktopRequestId) : null;
    if ((args.desktopRequestId || args.clerkSubject) &&
        (!request || !args.clerkSubject || request.expiresAt <= Date.now() || request.companyId ||
          (request.subject && request.subject !== args.clerkSubject))) {
      throw new ConvexError("desktop_request_unavailable");
    }
    const order = await ctx.db.query("billingCheckouts")
      .withIndex("by_claimHash", (q) => q.eq("claimHash", args.claimHash)).unique();
    if (order) {
      if (order.companyName !== args.companyName || order.email !== args.email
        || order.deviceName !== args.deviceName || order.agreementVersion !== args.agreementVersion
        || order.partnerCode !== args.partnerCode || order.clerkSubject !== args.clerkSubject
        || order.checkoutOffering !== args.checkoutOffering
        || order.billingTermsVersion !== args.billingTermsVersion
        || order.desktopRequestId !== args.desktopRequestId) {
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
    if (request) await ctx.db.patch(request._id, { subject: args.clerkSubject, checkoutId: id });
    return { id, createdAt, deviceLimit: args.deviceLimit, partnerCode: args.partnerCode,
      checkoutOffering: args.checkoutOffering };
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

function ledgerAmounts(
  { refundedAmount, disputedAmount, commission }: Awaited<ReturnType<typeof invoiceReversals>>,
  partnerCode?: string,
) {
  return {
    refundedAmount,
    disputedAmount,
    commissionAmount: partnerCode ? commission.earned - commission.held : 0,
  };
}

async function insertLedgerInvoice(
  ctx: MutationCtx,
  invoice: Omit<Doc<"billingInvoices">, "_id" | "_creationTime" | "refundedAmount" | "disputedAmount" | "commissionAmount">,
  totals: Awaited<ReturnType<typeof invoiceReversals>>,
) {
  const id = await ctx.db.insert("billingInvoices", { ...invoice, ...ledgerAmounts(totals, invoice.partnerCode) });
  if (invoice.partnerCode) {
    const row = await ctx.db.get(id);
    if (!row) throw new Error("Invoice entry was not recorded");
    await syncCommission(ctx, row, totals.commission);
  }
}

export const finishCheckout = internalMutation({
  args: {
    checkoutId: v.id("billingCheckouts"),
    stripeSessionId: v.string(),
    voiceSubscriptionId: v.optional(v.string()),
    voiceStartsAt: v.optional(v.number()),
    voiceExpiresAt: v.optional(v.number()),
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
    const realtime = order.checkoutOffering === "realtime";
    if (realtime && (invoice.eligibleAmount !== REALTIME_MONTHLY_AMOUNT
        || invoice.amountPaid !== REALTIME_MONTHLY_AMOUNT || args.voiceSubscriptionId)) {
      throw new Error("Unexpected initial realtime payment or subscription");
    }
    const totals = await invoiceReversals(ctx, invoice);
    if (totals.refundedAmount >= invoice.amountPaid) {
      await ctx.db.patch(order._id, { stripeSessionId: args.stripeSessionId, failure: "payment_failed" });
      return null;
    }
    if (!realtime && (!args.voiceSubscriptionId || args.voiceStartsAt === undefined || args.voiceExpiresAt === undefined)) {
      throw new Error("Voice subscription is missing");
    }
    const companyId = await ctx.db.insert("companies", {
      name: order.companyName,
      contactEmail: order.email,
      agreementVersion: order.agreementVersion,
      agreementAcceptedAt: order.agreementAcceptedAt,
      stripeCustomerId: invoice.stripeCustomerId,
      clerkManaged: order.clerkSubject ? true : undefined,
      deviceLimit: order.deviceLimit,
      licenseExpiresAt: invoice.periodEnd,
      voiceStartsAt: realtime ? undefined : args.voiceStartsAt,
      voiceExpiresAt: realtime ? undefined : args.voiceExpiresAt,
      realtimeStartsAt: realtime ? invoice.periodStart : undefined,
      realtimeExpiresAt: realtime ? invoice.periodEnd : undefined,
    });
    if (order.clerkSubject) {
      await ctx.db.insert("companyMembers", {
        companyId, subject: order.clerkSubject, role: "admin", joinedAt: Date.now(),
      });
    }
    await ctx.db.patch(order._id, {
      stripeSessionId: args.stripeSessionId,
      stripeCustomerId: invoice.stripeCustomerId,
      annualSubscriptionId: realtime ? undefined : invoice.stripeSubscriptionId,
      realtimeSubscriptionId: realtime ? invoice.stripeSubscriptionId : undefined,
      voiceSubscriptionId: args.voiceSubscriptionId,
      initialInvoiceId: invoice.stripeInvoiceId,
      activeAnnualInvoiceId: invoice.stripeInvoiceId,
      activeVoiceInvoiceId: realtime ? undefined : invoice.stripeInvoiceId,
      companyId,
      failure: undefined,
    });
    await insertLedgerInvoice(ctx, {
      ...invoice,
      companyId,
      offering: realtime ? "realtime" : "annual",
      partnerCode: order.partnerCode,
    }, totals);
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
    if (!order || order.clerkSubject || order.claimHash !== claimHash) return "missing";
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
    const subscriptionId = offering === "realtime" ? order.realtimeSubscriptionId
      : offering === "annual" ? order.annualSubscriptionId : order.voiceSubscriptionId;
    if (subscriptionId !== invoice.stripeSubscriptionId || (offering === "realtime"
        && (invoice.eligibleAmount !== REALTIME_MONTHLY_AMOUNT || invoice.amountPaid !== REALTIME_MONTHLY_AMOUNT))) {
      return null;
    }
    const company = await ctx.db.get(order.companyId);
    if (!company) return null;
    const totals = await invoiceReversals(ctx, invoice);
    await insertLedgerInvoice(ctx, {
      ...invoice,
      companyId: company._id,
      offering,
      partnerCode: order.partnerCode,
    }, totals);
    if (totals.refundedAmount >= invoice.amountPaid) return null;
    if (offering === "annual" && invoice.periodEnd > company.licenseExpiresAt) {
      await ctx.db.patch(company._id, { licenseExpiresAt: invoice.periodEnd });
      await ctx.db.patch(order._id, { activeAnnualInvoiceId: invoice.stripeInvoiceId });
    }
    if (offering === "voice" && invoice.periodEnd > (company.voiceExpiresAt ?? 0)) {
      await ctx.db.patch(company._id, { voiceStartsAt: invoice.periodStart, voiceExpiresAt: invoice.periodEnd });
      await ctx.db.patch(order._id, { activeVoiceInvoiceId: invoice.stripeInvoiceId });
    }
    if (offering === "realtime" && invoice.periodEnd > (company.realtimeExpiresAt ?? 0)) {
      await ctx.db.patch(company._id, {
        licenseExpiresAt: invoice.periodEnd, realtimeStartsAt: invoice.periodStart, realtimeExpiresAt: invoice.periodEnd,
        voiceStartsAt: undefined, voiceExpiresAt: undefined,
      });
      await ctx.db.patch(order._id, { activeAnnualInvoiceId: invoice.stripeInvoiceId,
        activeVoiceInvoiceId: undefined });
    }
    return null;
  },
});

async function reconcileLedger(ctx: MutationCtx, stripeInvoiceId: string) {
  const invoice = await ctx.db.query("billingInvoices")
    .withIndex("by_stripeInvoiceId", (q) => q.eq("stripeInvoiceId", stripeInvoiceId)).unique();
  if (!invoice) return;
  const totals = await invoiceReversals(ctx, invoice);
  await ctx.db.patch(invoice._id, ledgerAmounts(totals, invoice.partnerCode));
  await syncCommission(ctx, invoice, totals.commission);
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
  if (invoice.offering === "realtime" && order.activeAnnualInvoiceId === stripeInvoiceId && (company.realtimeExpiresAt ?? 0) > now) {
    await ctx.db.patch(company._id, { realtimeExpiresAt: now });
  }
  if (order.activeVoiceInvoiceId === stripeInvoiceId && (company.voiceExpiresAt ?? 0) > now) {
    await ctx.db.patch(company._id, { voiceExpiresAt: now });
  }
}

export const recordRefund = internalMutation({
  args: {
    stripeInvoiceId: v.string(), stripeChargeId: v.string(),
    refundedAmount: v.number(), chargeAmount: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const previous = await ctx.db.query("billingRefunds")
      .withIndex("by_stripeInvoiceId_and_stripeChargeId", (q) => q
        .eq("stripeInvoiceId", args.stripeInvoiceId)
        .eq("stripeChargeId", args.stripeChargeId)).unique();
    if (previous) {
      const chargeAmount = args.chargeAmount ?? previous.chargeAmount;
      const refundedAmount = Math.max(previous.refundedAmount, args.refundedAmount);
      if (previous.chargeAmount === chargeAmount && previous.refundedAmount === refundedAmount) return null;
      await ctx.db.patch(previous._id, { refundedAmount, chargeAmount });
    } else await ctx.db.insert("billingRefunds", args);
    await reconcileLedger(ctx, args.stripeInvoiceId);
    return null;
  },
});

export const recordDispute = internalMutation({
  args: {
    stripeInvoiceId: v.string(),
    stripeDisputeId: v.string(),
    stripeChargeId: v.optional(v.string()),
    chargeAmount: v.optional(v.number()),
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
    if (previous?.lastEventAt === args.lastEventAt &&
      disputeState(previous.status) !== "held" && disputeState(args.status) === "held") return null;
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
