import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import { action, type ActionCtx } from "./_generated/server";
import { AFFILIATE_AGREEMENT_VERSION, affiliateCode, affiliateEmail, portalOrigin } from "./affiliatePolicy";
import { verifiedClerkEmail } from "./clerkEmail";

import { hashCredential, newCredential } from "./credentials";
import { requireOwner, requirePerson } from "./ownerAuth";

export function affiliateMailConfigured() {
  return Boolean(portalOrigin() && process.env.RESEND_API_KEY?.trim() && process.env.AFFILIATE_EMAIL_FROM?.trim());
}

async function emailInvitation(ctx: ActionCtx, to: string, token: string, tokenHash: string) {
  const origin = portalOrigin();
  const apiKey = process.env.RESEND_API_KEY?.trim();
  const from = process.env.AFFILIATE_EMAIL_FROM?.trim();
  if (!origin || !apiKey || !from) throw new ConvexError("affiliate_mail_unavailable");
  const link = new URL("/affiliates/", origin);
  link.hash = new URLSearchParams({ token, purpose: "invite" }).toString();
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    redirect: "error",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "Idempotency-Key": `affiliate/${tokenHash}`,
    },
    body: JSON.stringify({
      from,
      to: [to],
      subject: "Claim your existing Pilingual affiliate code",
      text: `Sign in to Pilingual using this email address to claim your existing code. This link expires in 24 hours.\n\n${link.href}\n\nYou can ignore this message if you did not expect it.`,
    }),
  });
  if (!response.ok) {
    await ctx.runMutation(internal.affiliateState.discardLink, { tokenHash });
    throw new ConvexError("affiliate_mail_unavailable");
  }
}

async function verifiedAffiliate(ctx: ActionCtx, operation: "signup" | "verify") {
  const { subject, tokenIdentifier } = await requirePerson(ctx);
  const permitted: boolean = await ctx.runMutation(internal.affiliateState.permitClerkLink, {
    clerkIdentity: tokenIdentifier, operation,
  });
  if (!permitted) throw new ConvexError("rate_limited");
  return { clerkIdentity: tokenIdentifier, email: await verifiedClerkEmail(subject) };
}

export const register = action({
  args: { code: v.string(), name: v.string(), agreementVersion: v.string() },
  returns: v.string(),
  handler: async (ctx, args): Promise<string> => {
    const code = affiliateCode(args.code);
    const name = args.name.trim();
    if (!code || !name || name.length > 100 || args.agreementVersion !== AFFILIATE_AGREEMENT_VERSION) {
      throw new ConvexError("invalid_request");
    }
    const person = await verifiedAffiliate(ctx, "signup");
    const result = await ctx.runMutation(internal.affiliateState.registerClerk, {
      ...person, code, name, agreementVersion: AFFILIATE_AGREEMENT_VERSION,
    });
    if (result !== "ok") throw new ConvexError(result);
    return code;
  },
});

export const linkExisting = action({
  args: { code: v.string() },
  returns: v.string(),
  handler: async (ctx, args): Promise<string> => {
    const code = affiliateCode(args.code);
    if (!code) throw new ConvexError("invalid_request");
    const person = await verifiedAffiliate(ctx, "verify");
    if (!await ctx.runMutation(internal.affiliateState.linkClerk, { ...person, code })) {
      throw new ConvexError("affiliate_link_unavailable");
    }
    return code;
  },
});

export const acceptInvitation = action({
  args: { token: v.string(), agreementVersion: v.string() },
  returns: v.string(),
  handler: async (ctx, { token, agreementVersion }): Promise<string> => {
    if (!/^[a-f0-9]{64}$/.test(token) || agreementVersion !== AFFILIATE_AGREEMENT_VERSION) {
      throw new ConvexError("invalid_request");
    }
    const person = await verifiedAffiliate(ctx, "verify");
    const code = await ctx.runMutation(internal.affiliateState.redeemClerkLink, {
      ...person, tokenHash: await hashCredential(token),
    });
    if (!code) throw new ConvexError("invalid_link");
    return code;
  },
});

export const inviteLegacy = action({
  args: { code: v.string(), email: v.string(), reason: v.string() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const actor = await requireOwner(ctx);
    const code = affiliateCode(args.code);
    const email = affiliateEmail(args.email);
    const reason = args.reason.trim();
    if (!code || !email || !reason || reason.length > 500) throw new ConvexError("invalid_request");
    if (!affiliateMailConfigured()) throw new ConvexError("affiliate_mail_unavailable");
    const token = newCredential();
    const tokenHash = await hashCredential(token);
    await ctx.runMutation(internal.affiliateState.prepareInvite, { code, email, reason, actor, tokenHash });
    await emailInvitation(ctx, email, token, tokenHash);
    return null;
  },
});
