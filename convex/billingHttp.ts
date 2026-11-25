import Stripe from "stripe";
import type { HttpRouter } from "convex/server";
import { ConvexError } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { httpAction, type ActionCtx } from "./_generated/server";
import { AGREEMENT_VERSION, bearerHash, hashCredential } from "./credentials";
import { json, problem } from "./responses";
import {
  ANNUAL_AMOUNT, CHECKOUT_INTEGRATION, PARTNER_INITIAL_AMOUNT, REALTIME_INCLUDED_MINUTES,
  REALTIME_MONTHLY_AMOUNT, REALTIME_TERMS_VERSION, VOICE_MONTHLY_AMOUNT,
} from "./billingPolicy";
import { billingEnv, processStripeEvent, stripeClient, validateCheckoutPrices, validateRealtimePrice } from "./billingStripe";
import { realtimeRelayUrl } from "./voicePolicy";

const SESSION_LIFETIME_SEC = 60 * 60;
const CLAIM_SECRET_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;

const billingErrors = {
  invalid_partner_code: [400, "That partner code is invalid or no longer available."],
  checkout_conflict: [409, "Start a new checkout to change the order details."],
  checkout_not_found: [404, "This checkout could not be found."],
  checkout_unavailable: [410, "This checkout is no longer available. You can start a new checkout."],
  billing_unavailable: [503, "Billing is temporarily unavailable. Try again shortly."],
} as const;

function billingProblem(code: keyof typeof billingErrors): Response {
  const [status, message] = billingErrors[code];
  return json({ code, message }, status);
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = await request.text();
    if (body.length > 8192) return null;
    const payload: unknown = JSON.parse(body);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    return payload as Record<string, unknown>;
  } catch {
    return null;
  }
}

function field(body: Record<string, unknown>, name: string, limit: number): string | null {
  const value = body[name];
  if (typeof value !== "string" || value.length > limit || /[\x00-\x1f\x7f]/.test(value)) return null;
  return value.trim();
}

function partnerFrom(body: Record<string, unknown>) {
  return body.partnerCode === undefined || body.partnerCode === null ? "" : field(body, "partnerCode", 63)?.toUpperCase();
}

function returnUrl(): string {
  return new URL("/v1/checkout/return", billingEnv("CONVEX_SITE_URL")).toString();
}

function defaultDeviceLimit(): number {
  const limit = Number(process.env.PILINGUAL_DEFAULT_DEVICE_LIMIT ?? 3);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
    throw new Error("Invalid PILINGUAL_DEFAULT_DEVICE_LIMIT");
  }
  return limit;
}

export function realtimeCheckoutEnabled() {
  return process.env.PILINGUAL_REALTIME_CHECKOUT === "enabled";
}

export function realtimeCheckoutOffer() {
  const relaySecretLength = process.env.PILINGUAL_REALTIME_RELAY_SECRET?.trim().length ?? 0;
  if (!realtimeCheckoutEnabled() || !process.env.STRIPE_REALTIME_PRICE_ID?.trim() ||
    relaySecretLength < 32 || relaySecretLength > 128 || !realtimeRelayUrl()) return null;
  return {
    monthlyAmount: REALTIME_MONTHLY_AMOUNT,
    minutes: REALTIME_INCLUDED_MINUTES,
    deviceLimit: defaultDeviceLimit(),
    termsVersion: REALTIME_TERMS_VERSION,
  };
}

function logStripeError(operation: string, error: unknown) {
  if (error instanceof Stripe.errors.StripeError) {
    console.error(operation, error.type, error.code, error.requestId);
  } else {
    console.error(operation, error instanceof Error ? error.name : "unknown");
  }
}

const quote = httpAction(async (ctx, request) => {
  const body = await readBody(request);
  if (!body) return problem("invalid_request");
  const partnerCode = partnerFrom(body);
  if (partnerCode === undefined || (partnerCode && !await ctx.runQuery(internal.billingState.partnerEnabled, {
    code: partnerCode,
  }))) return billingProblem("invalid_partner_code");
  return json({
    initialAmount: partnerCode ? PARTNER_INITIAL_AMOUNT : ANNUAL_AMOUNT,
    monthlyAmount: VOICE_MONTHLY_AMOUNT,
    annualAmount: ANNUAL_AMOUNT,
    currency: "usd",
  });
});

export async function createBillingCheckout(ctx: ActionCtx, args: {
  companyName: string;
  email: string;
  deviceName: string;
  agreementVersion: string;
  partnerCode?: string;
  claimHash: string;
  clerkSubject?: string;
  desktopRequestId?: Id<"desktopRequests">;
  checkoutOffering?: "realtime";
  billingTermsVersion?: string;
}): Promise<{ url: string; checkoutId: Id<"billingCheckouts"> }> {
  if (args.checkoutOffering === "realtime") {
    if (!realtimeCheckoutOffer()) throw new ConvexError("realtime_checkout_unavailable");
    if (args.billingTermsVersion !== REALTIME_TERMS_VERSION) throw new ConvexError("billing_terms_required");
    if (args.partnerCode) throw new ConvexError("invalid_partner_code");
  }
  const stripe = stripeClient();
  const realtimePriceId = args.checkoutOffering === "realtime" ? billingEnv("STRIPE_REALTIME_PRICE_ID") : null;
  if (realtimePriceId) await validateRealtimePrice(stripe, realtimePriceId);
  const order = await ctx.runMutation(internal.billingState.reserveCheckout, { ...args, deviceLimit: defaultDeviceLimit() });
  if (order.failure || order.companyId) throw new ConvexError("checkout_unavailable");
  let session: Stripe.Checkout.Session;
  if (order.stripeSessionId) {
    session = await stripe.checkout.sessions.retrieve(order.stripeSessionId);
  } else {
    const expiresAt = Math.floor(order.createdAt / 1000) + SESSION_LIFETIME_SEC;
    if (expiresAt - Math.floor(Date.now() / 1000) < 31 * 60) throw new ConvexError("checkout_unavailable");
    const realtime = order.checkoutOffering === "realtime";
    const priceId = realtimePriceId ?? billingEnv("STRIPE_ANNUAL_PRICE_ID");
    const coupon = realtime ? undefined : await validateCheckoutPrices(stripe, priceId, order.partnerCode);
    const done = returnUrl();
    session = await stripe.checkout.sessions.create({
      mode: "subscription",
      integration_identifier: CHECKOUT_INTEGRATION,
      customer_email: args.email,
      client_reference_id: order.id,
      adaptive_pricing: { enabled: false },
      managed_payments: { enabled: false },
      line_items: [{ price: priceId, quantity: 1 }],
      discounts: coupon ? [{ coupon }] : undefined,
      expires_at: expiresAt,
      success_url: done,
      cancel_url: `${done}?state=canceled`,
      custom_text: {
        submit: {
          message: realtime
            ? `Pilingual renews at $${REALTIME_MONTHLY_AMOUNT / 100} USD per month. Your company receives ${REALTIME_INCLUDED_MINUTES} live call minutes per paid month, shared across ${order.deviceLimit} registered Windows PCs. Both directions and voice choices use the same balance. Unused minutes expire at the end of the billing period. You authorize monthly payments until you cancel.`
            : `Your license includes ${order.deviceLimit} registered Windows PCs and renews at $450 USD per year. Your first month of managed voice is included. Managed voice is billed separately at $39 USD per month starting one month after payment. By subscribing, you authorize these recurring payments.`,
        },
      },
    }, { idempotencyKey: `pilingual-checkout-${order.id}` });
    await ctx.runMutation(internal.billingState.rememberSession, {
      checkoutId: order.id,
      stripeSessionId: session.id,
    });
  }
  if (!session.url || session.status !== "open") throw new ConvexError("checkout_unavailable");
  return { url: session.url, checkoutId: order.id };
}

const checkout = httpAction(async (ctx, request) => {
  if (process.env.PILINGUAL_LEGACY_CHECKOUT !== "enabled") return billingProblem("checkout_unavailable");
  const body = await readBody(request);
  if (!body) return problem("invalid_request");
  const companyName = field(body, "companyName", 160);
  const email = field(body, "email", 254)?.toLowerCase();
  const deviceName = field(body, "deviceName", 100);
  const agreementVersion = field(body, "agreementVersion", 100);
  const claimSecret = field(body, "claimSecret", 128);
  const partnerCode = partnerFrom(body);
  if (agreementVersion !== AGREEMENT_VERSION) return problem("agreement_required");
  if (partnerCode === undefined) return billingProblem("invalid_partner_code");
  if (!companyName || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    || !deviceName || !claimSecret || !CLAIM_SECRET_PATTERN.test(claimSecret)) {
    return problem("invalid_request");
  }
  try {
    return json(await createBillingCheckout(ctx, {
      companyName, email, deviceName, agreementVersion, partnerCode: partnerCode || undefined,
      claimHash: await hashCredential(claimSecret),
    }));
  } catch (error) {
    if (error instanceof ConvexError && (error.data === "invalid_partner_code" || error.data === "checkout_conflict" || error.data === "checkout_unavailable")) {
      return billingProblem(error.data);
    }
    logStripeError("Checkout could not be opened", error);
    return billingProblem("billing_unavailable");
  }
});

const claim = httpAction(async (ctx, request) => {
  const body = await readBody(request);
  if (!body) return problem("invalid_request");
  const checkoutId = field(body, "checkoutId", 128);
  const claimSecret = field(body, "claimSecret", 128);
  if (!checkoutId || !claimSecret || !CLAIM_SECRET_PATTERN.test(claimSecret)) {
    return billingProblem("checkout_not_found");
  }
  const token = await hashCredential(`pilingual-checkout-device:${checkoutId}:${claimSecret}`);
  const account = await ctx.runMutation(internal.billingState.claimCheckout, {
    checkoutId,
    claimHash: await hashCredential(claimSecret),
    tokenHash: await hashCredential(token),
  });
  if (account === "missing") return billingProblem("checkout_not_found");
  if (account === "unavailable") return billingProblem("checkout_unavailable");
  if (!account) return Response.json(null, { headers: { "Cache-Control": "no-store" } });
  return json({ token, account });
});

const portal = httpAction(async (ctx, request) => {
  const tokenHash = await bearerHash(request);
  if (!tokenHash) return problem("device_revoked");
  const account = await ctx.runQuery(internal.accounts.adminCompany, { tokenHash });
  if (!account?.stripeCustomerId) return problem("forbidden");
  try {
    const session = await stripeClient().billingPortal.sessions.create({
      customer: account.stripeCustomerId,
      return_url: returnUrl(),
      configuration: process.env.STRIPE_PORTAL_CONFIGURATION_ID || undefined,
    });
    return json({ url: session.url });
  } catch (error) {
    logStripeError("Billing portal could not be opened", error);
    return billingProblem("billing_unavailable");
  }
});

const stripeWebhook = httpAction(async (ctx, request) => {
  const signature = request.headers.get("stripe-signature");
  if (!signature) return new Response("Missing Stripe signature", { status: 400 });
  let stripe: Stripe;
  let signingSecret: string;
  try {
    stripe = stripeClient();
    signingSecret = billingEnv("STRIPE_WEBHOOK_SECRET");
  } catch (error) {
    logStripeError("Billing webhook is unavailable", error);
    return new Response(null, { status: 503 });
  }
  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(
      await request.text(),
      signature,
      signingSecret,
      300,
      Stripe.createSubtleCryptoProvider(),
    );
  } catch {
    return new Response("Invalid Stripe signature", { status: 400 });
  }
  if (event.livemode !== /^(sk|rk)_live_/.test(billingEnv("STRIPE_SECRET_KEY"))) {
    return new Response("Stripe environment mismatch", { status: 400 });
  }
  try {
    await processStripeEvent(ctx, stripe, event);
    return new Response(null, { status: 204 });
  } catch (error) {
    logStripeError(`Stripe webhook failed for ${event.type} ${event.id}`, error);
    return new Response(null, { status: 503 });
  }
});

const returned = httpAction(async (_, request) => {
  const canceled = new URL(request.url).searchParams.get("state") === "canceled";
  return new Response(
    canceled ? "Checkout canceled. Return to Pilingual to try again."
      : "Return to the Pilingual desktop app to continue.",
    {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    },
  );
});

export function registerBillingRoutes(http: HttpRouter) {
  http.route({ path: "/v1/checkout/quote", method: "POST", handler: quote });
  http.route({ path: "/v1/checkout", method: "POST", handler: checkout });
  http.route({ path: "/v1/checkout/claim", method: "POST", handler: claim });
  http.route({ path: "/v1/checkout/return", method: "GET", handler: returned });
  http.route({ path: "/v1/billing", method: "POST", handler: portal });
  http.route({ path: "/v1/stripe/webhook", method: "POST", handler: stripeWebhook });
}
