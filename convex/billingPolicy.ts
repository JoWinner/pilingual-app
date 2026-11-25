import type Stripe from "stripe";

export const ANNUAL_AMOUNT = 45_000;
export const VOICE_MONTHLY_AMOUNT = 3_900;
export const REALTIME_MONTHLY_AMOUNT = 17_000;
export const REALTIME_INCLUDED_MINUTES = 420;
export const REALTIME_TERMS_VERSION = "pilingual-realtime-billing-2026-11-25";
export const PARTNER_INITIAL_AMOUNT = 40_500;
export const CHECKOUT_INTEGRATION = "pilingual-desktop-rfkctqmw";

export function addCalendarMonth(epochMs: number): number {
  const date = new Date(epochMs);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + 1);
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(lastDay, day));
  return date.getTime();
}

export function commissionInCents(eligibleAmount: number, reversedAmount: number): number {
  return Math.round(Math.max(0, eligibleAmount - reversedAmount) / 10);
}

export function paidInvoiceCoverage(invoice: Stripe.Invoice, expectedPrice: string) {
  if (invoice.status !== "paid" || invoice.currency !== "usd" || invoice.amount_paid <= 0) {
    return null;
  }
  const line = invoice.lines.data.find((item) =>
    item.pricing?.price_details?.price === expectedPrice
    && item.parent?.subscription_item_details?.proration === false
    && item.amount > 0
  );
  if (!line || line.period.end <= line.period.start) return null;
  const discount = (line.discount_amounts ?? []).reduce((total, item) => total + item.amount, 0);
  return {
    start: line.period.start * 1000,
    end: line.period.end * 1000,
    eligibleAmount: Math.min(invoice.amount_paid, Math.max(0, line.amount - discount)),
  };
}
