import Stripe from "stripe";
import type { ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import {
  ANNUAL_AMOUNT, CHECKOUT_INTEGRATION, PARTNER_INITIAL_AMOUNT, REALTIME_MONTHLY_AMOUNT, VOICE_MONTHLY_AMOUNT,
  addCalendarMonth, paidInvoiceCoverage,
} from "./billingPolicy";

export function billingEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing billing configuration: ${name}`);
  return value;
}

export async function validateRealtimePrice(stripe: Stripe, id: string) {
  const price = await stripe.prices.retrieve(id);
  if (!price.active || price.currency !== "usd" || price.unit_amount !== REALTIME_MONTHLY_AMOUNT ||
      price.recurring?.interval !== "month" || price.recurring.interval_count !== 1 ||
      price.recurring.usage_type !== "licensed") {
    throw new Error("Invalid Stripe realtime monthly price configuration");
  }
}

export function stripeClient(): Stripe {
  return new Stripe(billingEnv("STRIPE_SECRET_KEY"), {
    httpClient: Stripe.createFetchHttpClient(),
    maxNetworkRetries: 1,
  });
}

function objectId(value: string | { id: string } | null | undefined) {
  return typeof value === "string" ? value : value?.id;
}

function subscriptionId(invoice: Stripe.Invoice) {
  return objectId(invoice.parent?.subscription_details?.subscription);
}

function chargePaymentId(charge: Stripe.Charge) {
  return objectId(charge.payment_intent);
}

export async function validateCheckoutPrices(stripe: Stripe, annualPriceId: string, partnerCode?: string) {
  const monthlyPriceId = billingEnv("STRIPE_VOICE_MONTHLY_PRICE_ID");
  const couponId = partnerCode ? billingEnv("STRIPE_PARTNER_INITIAL_COUPON_ID") : undefined;
  const [annual, monthly, coupon] = await Promise.all([
    stripe.prices.retrieve(annualPriceId),
    stripe.prices.retrieve(monthlyPriceId),
    couponId ? stripe.coupons.retrieve(couponId, { expand: ["applies_to"] }) : undefined,
  ]);
  for (const [price, amount, interval] of [
    [annual, ANNUAL_AMOUNT, "year"],
    [monthly, VOICE_MONTHLY_AMOUNT, "month"],
  ] as const) {
    if (!price.active || price.currency !== "usd" || price.unit_amount !== amount ||
      price.recurring?.interval !== interval || price.recurring.interval_count !== 1 ||
      price.recurring.usage_type !== "licensed") {
      throw new Error(`Invalid Stripe ${interval} price configuration`);
    }
  }
  if (coupon) {
    if (!coupon.valid || coupon.duration !== "once"
      || (coupon.percent_off !== 10 && !(coupon.amount_off === 4_500 && coupon.currency === "usd"))
      || (coupon.applies_to && !coupon.applies_to.products.includes(objectId(annual.product) ?? ""))) {
      throw new Error("Invalid Stripe partner coupon configuration");
    }
  }
  return couponId;
}

async function orderForSession(ctx: ActionCtx, session: Stripe.Checkout.Session) {
  if (!session.client_reference_id || session.integration_identifier !== CHECKOUT_INTEGRATION) return null;
  const order = await ctx.runQuery(internal.billingState.getOrder, { checkoutId: session.client_reference_id });
  return order && (!order.stripeSessionId || order.stripeSessionId === session.id) ? order : null;
}

async function invoicePayments(stripe: Stripe, invoiceId: string) {
  return stripe.invoicePayments.list({ invoice: invoiceId, status: "paid", limit: 20 })
    .autoPagingToArray({ limit: 100 });
}

async function settledRefundAmount(stripe: Stripe, chargeId: string) {
  const refunds = await stripe.refunds.list({ charge: chargeId, limit: 20 })
    .autoPagingToArray({ limit: 100 });
  return refunds.reduce((total, refund) => total + (refund.status === "succeeded" ? refund.amount : 0), 0);
}

async function assessInvoicePayments(ctx: ActionCtx, stripe: Stripe, invoice: Stripe.Invoice) {
  const payments = await invoicePayments(stripe, invoice.id);
  let refundTotal = 0;
  let defaultPaymentMethod: string | undefined;
  for (const { payment, amount_paid } of payments) {
    const paymentIntentId = objectId(payment.payment_intent);
    const intent = paymentIntentId ? await stripe.paymentIntents.retrieve(paymentIntentId) : null;
    defaultPaymentMethod ??= objectId(intent?.payment_method);
    const chargeId = objectId(intent?.latest_charge) ?? objectId(payment.charge);
    if (!chargeId) continue;
    const charge = await stripe.charges.retrieve(chargeId);
    if (charge.amount_refunded <= 0) continue;
    const refunded = await settledRefundAmount(stripe, chargeId);
    const portion = refundPortion(refunded, amount_paid ?? 0, charge.amount);
    refundTotal += portion;
    await ctx.runMutation(internal.billingState.recordRefund, {
      stripeInvoiceId: invoice.id,
      stripeChargeId: charge.id,
      refundedAmount: portion,
      chargeAmount: amount_paid ?? 0,
    });
  }
  return { refundTotal, defaultPaymentMethod };
}

async function ensureVoiceSubscription(
  stripe: Stripe,
  stripeCustomerId: string,
  annual: Stripe.Subscription,
  sourceMethodId: string | undefined,
  trialEnd: number,
) {
  // Recover the Stripe subscription even after Stripe's idempotency key retention window.
  const list = await stripe.subscriptions.list({ customer: stripeCustomerId, status: "all", limit: 10 });
  const existing = list.data.find((item) => item.metadata.pilingual_annual_subscription === annual.id);
  if (existing) return existing.id;

  const paymentMethod = objectId(annual.default_payment_method) ?? sourceMethodId;
  if (!paymentMethod) throw new Error("No recurring payment method for checkout");
  await stripe.customers.update(stripeCustomerId, {
    invoice_settings: { default_payment_method: paymentMethod },
  }, { idempotencyKey: `pilingual-customer-payment-${annual.id}` });
  // A customer-level default lets the portal apply subsequent updates to both subscriptions.
  if (annual.default_payment_method) {
    await stripe.subscriptions.update(annual.id, {
      default_payment_method: "",
      payment_settings: { save_default_payment_method: "off" },
    }, { idempotencyKey: `pilingual-annual-payment-${annual.id}` });
  }

  const voice = await stripe.subscriptions.create({
    customer: stripeCustomerId,
    items: [{ price: billingEnv("STRIPE_VOICE_MONTHLY_PRICE_ID"), quantity: 1 }],
    trial_end: Math.floor(trialEnd / 1000),
    trial_settings: { end_behavior: { missing_payment_method: "pause" } },
    collection_method: "charge_automatically",
    payment_settings: { save_default_payment_method: "off" },
    metadata: { pilingual_annual_subscription: annual.id },
  }, { idempotencyKey: `pilingual-monthly-voice-${annual.id}` });
  return voice.id;
}

async function fulfillCheckout(ctx: ActionCtx, stripe: Stripe, session: Stripe.Checkout.Session) {
  if (session.mode !== "subscription" || session.payment_status !== "paid") return;
  const order = await orderForSession(ctx, session);
  if (!order || order.companyId) return;
  const checkoutSubscriptionId = objectId(session.subscription);
  const customerId = objectId(session.customer);
  if (!checkoutSubscriptionId || !customerId) throw new Error("Paid checkout is missing billing resources");
  const realtime = order.checkoutOffering === "realtime";
  const priceId = billingEnv(realtime ? "STRIPE_REALTIME_PRICE_ID" : "STRIPE_ANNUAL_PRICE_ID");
  const [annual, invoices] = await Promise.all([
    realtime ? null : stripe.subscriptions.retrieve(checkoutSubscriptionId),
    stripe.invoices.list({ subscription: checkoutSubscriptionId, customer: customerId, status: "paid", limit: 10 }),
  ]);
  const firstInvoice = invoices.data.find((invoice) => invoice.billing_reason === "subscription_create");
  if (!firstInvoice?.status_transitions.paid_at) throw new Error("Initial paid checkout invoice is missing");
  const coverage = paidInvoiceCoverage(firstInvoice, priceId);
  const expected = realtime ? REALTIME_MONTHLY_AMOUNT : order.partnerCode ? PARTNER_INITIAL_AMOUNT : ANNUAL_AMOUNT;
  if (!coverage || coverage.eligibleAmount !== expected || session.currency !== "usd"
    || session.amount_total !== expected || firstInvoice.amount_paid !== expected) {
    throw new Error("Unexpected initial payment amount");
  }
  const paidAt = firstInvoice.status_transitions.paid_at * 1000;
  const voiceExpiresAt = annual ? addCalendarMonth(paidAt) : undefined;
  const assessment = await assessInvoicePayments(ctx, stripe, firstInvoice);
  const voiceSubscriptionId = annual && voiceExpiresAt !== undefined && assessment.refundTotal < firstInvoice.amount_paid
    ? await ensureVoiceSubscription(stripe, customerId, annual, assessment.defaultPaymentMethod, voiceExpiresAt)
    : undefined;
  await ctx.runMutation(internal.billingState.finishCheckout, {
    checkoutId: order.id,
    stripeSessionId: session.id,
    voiceStartsAt: annual ? paidAt : undefined,
    voiceExpiresAt,
    voiceSubscriptionId,
    invoice: {
      stripeInvoiceId: firstInvoice.id,
      stripeCustomerId: customerId,
      stripeSubscriptionId: checkoutSubscriptionId,
      periodStart: coverage.start,
      periodEnd: coverage.end,
      amountPaid: firstInvoice.amount_paid,
      paidAt,
      eligibleAmount: coverage.eligibleAmount,
    },
  });
}

async function applyInvoice(ctx: ActionCtx, stripe: Stripe, stripeInvoiceId: string) {
  const invoice = await stripe.invoices.retrieve(stripeInvoiceId);
  const customer = objectId(invoice.customer);
  const subscription = subscriptionId(invoice);
  if (!customer || !subscription || invoice.billing_reason === "subscription_create") return;
  const annual = paidInvoiceCoverage(invoice, process.env.STRIPE_ANNUAL_PRICE_ID?.trim() ?? "");
  const realtime = paidInvoiceCoverage(invoice, process.env.STRIPE_REALTIME_PRICE_ID?.trim() ?? "");
  const coverage = realtime ?? annual ?? paidInvoiceCoverage(invoice, process.env.STRIPE_VOICE_MONTHLY_PRICE_ID?.trim() ?? "");
  if (!coverage) return;
  await assessInvoicePayments(ctx, stripe, invoice);
  await ctx.runMutation(internal.billingState.recordPaidInvoice, {
    offering: realtime ? "realtime" : annual ? "annual" : "voice",
    invoice: {
      stripeInvoiceId: invoice.id,
      stripeCustomerId: customer,
      stripeSubscriptionId: subscription,
      periodStart: coverage.start,
      periodEnd: coverage.end,
      amountPaid: invoice.amount_paid,
      paidAt: invoice.status_transitions.paid_at ? invoice.status_transitions.paid_at * 1000 : undefined,
      eligibleAmount: coverage.eligibleAmount,
    },
  });
}

async function invoicesForCharge(stripe: Stripe, charge: Stripe.Charge) {
  const paymentIntent = chargePaymentId(charge);
  if (!paymentIntent) return [];
  const payments = await stripe.invoicePayments.list({
    payment: { type: "payment_intent", payment_intent: paymentIntent },
    status: "paid",
    limit: 20,
  }).autoPagingToArray({ limit: 100 });
  return payments.flatMap((payment) => {
    const id = objectId(payment.invoice);
    return id ? [{ id, amount: payment.amount_paid ?? 0 }] : [];
  });
}

async function activity(ctx: ActionCtx, event: Stripe.Event, value: {
  id: string; customer?: string | { id: string } | null;
}, detail?: string) {
  const customerId = objectId(value.customer);
  if (!customerId) return;
  await ctx.runMutation(internal.billingState.recordActivity, {
    stripeEventId: event.id,
    stripeCustomerId: customerId,
    stripeResourceId: value.id,
    type: event.type,
    occurredAt: event.created * 1000,
    detail,
  });
}

async function applyRefund(ctx: ActionCtx, stripe: Stripe, charge: Stripe.Charge) {
  const refunded = await settledRefundAmount(stripe, charge.id);
  if (!refunded) return;
  for (const invoice of await invoicesForCharge(stripe, charge)) {
    await ctx.runMutation(internal.billingState.recordRefund, {
      stripeInvoiceId: invoice.id,
      stripeChargeId: charge.id,
      refundedAmount: refundPortion(refunded, invoice.amount, charge.amount),
      chargeAmount: invoice.amount,
    });
  }
}

function refundPortion(refunded: number, invoiceAmount: number, chargeAmount: number) {
  return Math.min(invoiceAmount, Math.round(refunded * invoiceAmount / Math.max(chargeAmount, 1)));
}

export async function processStripeEvent(ctx: ActionCtx, stripe: Stripe, event: Stripe.Event) {
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      return fulfillCheckout(ctx, stripe, await stripe.checkout.sessions.retrieve(event.data.object.id));
    case "checkout.session.expired":
    case "checkout.session.async_payment_failed": {
      const session = await stripe.checkout.sessions.retrieve(event.data.object.id);
      if (session.payment_status === "paid") return fulfillCheckout(ctx, stripe, session);
      const order = await orderForSession(ctx, session);
      if (order && !order.companyId) {
        await ctx.runMutation(internal.billingState.rememberSession, {
          checkoutId: order.id,
          stripeSessionId: session.id,
          failure: event.type === "checkout.session.expired" ? "expired" : "payment_failed",
        });
      }
      return;
    }
    case "invoice.paid":
      return applyInvoice(ctx, stripe, event.data.object.id);
    case "invoice.payment_failed":
    case "invoice.payment_action_required":
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.paused":
    case "customer.subscription.resumed":
      return activity(ctx, event, event.data.object, event.data.object.status ?? undefined);
    case "charge.refunded":
      return applyRefund(ctx, stripe, event.data.object);
    case "refund.created":
    case "refund.updated": {
      const chargeId = objectId(event.data.object.charge);
      if (chargeId) return applyRefund(ctx, stripe, await stripe.charges.retrieve(chargeId));
      return;
    }
    case "charge.dispute.created":
    case "charge.dispute.updated":
    case "charge.dispute.closed": {
      const dispute = await stripe.disputes.retrieve(event.data.object.id);
      const charge = await stripe.charges.retrieve(objectId(dispute.charge)!);
      for (const invoice of await invoicesForCharge(stripe, charge)) {
        await ctx.runMutation(internal.billingState.recordDispute, {
          stripeInvoiceId: invoice.id,
          stripeDisputeId: dispute.id,
          stripeChargeId: charge.id,
          chargeAmount: invoice.amount,
          status: dispute.status,
          amount: Math.round(dispute.amount * invoice.amount / Math.max(charge.amount, 1)),
          lastEventAt: event.created * 1000,
        });
      }
      return activity(ctx, event, { id: dispute.id, customer: charge.customer }, dispute.status);
    }
    case "radar.early_fraud_warning.created": {
      const warning = event.data.object;
      const charge = await stripe.charges.retrieve(objectId(warning.charge)!);
      return activity(ctx, event, { id: warning.id, customer: charge.customer }, warning.fraud_type);
    }
    case "customer.updated": {
      const customer = await stripe.customers.retrieve(event.data.object.id);
      if (!customer.deleted && customer.email) {
        await ctx.runMutation(internal.billingState.updateBillingEmail, {
          stripeCustomerId: customer.id,
          email: customer.email,
        });
      }
    }
  }
}
