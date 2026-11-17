import { paginationOptsValidator, paginationResultValidator } from "convex/server";
import { ConvexError, v, type Infer } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { action, internalMutation, mutation, query, type QueryCtx } from "./_generated/server";
import { issuePcRecovery } from "./accounts";
import { hashCredential, newCredential } from "./credentials";
import { requireOwner } from "./ownerAuth";
import { settlementBalance, settlementReady } from "./settlementLedger";
import { MONTHLY_VOICE_BYTES, voiceCycle } from "./voicePolicy";

const dayMs = 86_400_000;
const expiringDays = 30;
const nearLimit = MONTHLY_VOICE_BYTES * 0.8;
const companyStatus = v.union(v.literal("active"), v.literal("expiring"), v.literal("expired"));
const companyFields = {
  id: v.id("companies"), name: v.string(), email: v.optional(v.string()),
  deviceLimit: v.number(), licenseExpiresAt: v.number(),
  voiceStartsAt: v.optional(v.number()), voiceExpiresAt: v.optional(v.number()),
};
const usageFields = {
  usedBytes: v.number(), limitBytes: v.number(), resetAt: v.optional(v.number()),
  recentFailures: v.number(),
};
const billingRow = v.object({
  id: v.string(), date: v.number(), type: v.string(),
  reference: v.optional(v.string()), secondaryReference: v.optional(v.string()),
  companyId: v.optional(v.id("companies")), companyName: v.optional(v.string()),
  partnerCode: v.optional(v.string()), status: v.optional(v.string()),
  paidCents: v.optional(v.number()), refundedCents: v.optional(v.number()),
  disputedCents: v.optional(v.number()), commissionCents: v.optional(v.number()),
});
const partnerRow = v.object({
  id: v.string(), code: v.string(), enabled: v.boolean(), status: v.string(),
  name: v.optional(v.string()), email: v.optional(v.string()), verifiedAt: v.optional(v.number()), date: v.number(),
});
const auditRow = v.object({
  id: v.id("adminAudit"), actor: v.string(), action: v.string(), reason: v.string(),
  occurredAt: v.number(), companyId: v.optional(v.id("companies")), partnerCode: v.optional(v.string()),
});
const searchArgs = { paginationOpts: paginationOptsValidator, search: v.optional(v.string()) };
const pcArgs = { companyId: v.id("companies"), deviceId: v.id("devices"), reason: v.string() };

function filterText(value?: string) {
  const text = value?.trim();
  if (text && text.length > 150) throw new ConvexError("search_too_long");
  return text || undefined;
}

function checkedReason(value: string) {
  const text = value.trim();
  if (text.length < 3 || text.length > 300) throw new ConvexError("reason_required");
  return text;
}

function pageOpts(options: Infer<typeof paginationOptsValidator>) {
  return { cursor: options.cursor, numItems: Math.max(1, Math.min(50, Math.floor(options.numItems))) };
}

const companyRow = v.object(companyFields);

function publicCompany(row: Doc<"companies">): Infer<typeof companyRow> {
  return {
    id: row._id, name: row.name, email: row.contactEmail, deviceLimit: row.deviceLimit,
    licenseExpiresAt: row.licenseExpiresAt, voiceStartsAt: row.voiceStartsAt, voiceExpiresAt: row.voiceExpiresAt,
  };
}

function companySearch(ctx: QueryCtx, search: string) {
  if (search.includes("@")) return ctx.db.query("companies")
    .withIndex("by_contactEmail", (q) => q.eq("contactEmail", search.toLowerCase()));
  if (search.startsWith("cus_")) return ctx.db.query("companies")
    .withIndex("by_stripeCustomerId", (q) => q.eq("stripeCustomerId", search));
  return ctx.db.query("companies").withSearchIndex("search_name", (q) => q.search("name", search));
}

function invoiceView(row: Doc<"billingInvoices">): Infer<typeof billingRow> {
  return {
    id: row._id, date: row.periodStart, type: row.offering, reference: row.stripeInvoiceId,
    companyId: row.companyId, partnerCode: row.partnerCode, paidCents: row.amountPaid,
    refundedCents: row.refundedAmount, disputedCents: row.disputedAmount, commissionCents: row.commissionAmount,
  };
}

async function companyUsage(ctx: QueryCtx, row: Doc<"companies">, now: number) {
  const cycle = voiceCycle(row, now);
  const startDay = Math.floor(now / dayMs) - 6;
  const [usage, failures] = await Promise.all([
    cycle ? ctx.db.query("voiceUsage").withIndex("by_companyId_and_cycleStartsAt", (q) =>
      q.eq("companyId", row._id).eq("cycleStartsAt", cycle.startsAt)).unique() : null,
    ctx.db.query("voiceFailureDays").withIndex("by_company_day", (q) =>
      q.eq("companyId", row._id).gte("day", startDay)).take(7),
  ]);
  return {
    usedBytes: usage?.usedBytes ?? 0, limitBytes: MONTHLY_VOICE_BYTES, resetAt: cycle?.expiresAt,
    recentFailures: failures.reduce((total, entry) => total + entry.count, 0),
  };
}

export const companies = query({
  args: { ...searchArgs, status: v.optional(companyStatus) },
  returns: paginationResultValidator(companyRow),
  handler: async (ctx, args) => {
    await requireOwner(ctx);
    const now = Date.now();
    const until = now + expiringDays * dayMs;
    const search = filterText(args.search);
    const base = search ? companySearch(ctx, search) : ctx.db.query("companies").withIndex("by_licenseExpiresAt", (q) => {
      if (args.status === "active") return q.gt("licenseExpiresAt", now);
      if (args.status === "expiring") return q.gt("licenseExpiresAt", now).lte("licenseExpiresAt", until);
      if (args.status === "expired") return q.lte("licenseExpiresAt", now);
      return q;
    });
    const results = await base.paginate(pageOpts(args.paginationOpts));
    return {
      ...results,
      page: results.page.filter((row) => !search || !args.status ||
        (args.status === "expired" ? row.licenseExpiresAt <= now :
          row.licenseExpiresAt > now && (args.status !== "expiring" || row.licenseExpiresAt <= until))).map(publicCompany),
    };
  },
});

export const company = query({
  args: { companyId: v.id("companies") },
  returns: v.object({
    ...companyFields, stripeCustomerId: v.optional(v.string()), clerkManaged: v.optional(v.boolean()), usage: v.object(usageFields),
    devices: v.array(v.object({
      id: v.id("devices"), name: v.string(), role: v.union(v.literal("admin"), v.literal("operator")),
      registeredAt: v.number(), revokedAt: v.optional(v.number()),
    })),
    invoices: v.array(billingRow),
  }),
  handler: async (ctx, { companyId }) => {
    await requireOwner(ctx);
    const row = await ctx.db.get(companyId);
    if (!row) throw new ConvexError("company_not_found");
    const [active, past, invoices, usage] = await Promise.all([
      ctx.db.query("devices").withIndex("by_companyId_and_revokedAt", (q) =>
        q.eq("companyId", companyId).eq("revokedAt", undefined)).take(100),
      ctx.db.query("devices").withIndex("by_companyId_and_revokedAt", (q) =>
        q.eq("companyId", companyId).gt("revokedAt", undefined)).order("desc").take(25),
      ctx.db.query("billingInvoices").withIndex("by_companyId", (q) =>
        q.eq("companyId", companyId)).order("desc").take(20),
      companyUsage(ctx, row, Date.now()),
    ]);
    return {
      ...publicCompany(row), stripeCustomerId: row.stripeCustomerId, clerkManaged: row.clerkManaged, usage,
      devices: [...active, ...past].map((device) => ({
        id: device._id, name: device.name, role: device.role,
        registeredAt: device._creationTime, revokedAt: device.revokedAt,
      })),
      invoices: invoices.map(invoiceView),
    };
  },
});

export const voice = query({
  args: { ...searchArgs, nearLimit: v.optional(v.boolean()) },
  returns: paginationResultValidator(v.object({ id: v.id("companies"), name: v.string(), ...usageFields })),
  handler: async (ctx, args) => {
    await requireOwner(ctx);
    const now = Date.now();
    const search = filterText(args.search);
    if (args.nearLimit && !search) {
      const results = await ctx.db.query("voiceUsage").withIndex("by_usedBytes", (q) =>
        q.gte("usedBytes", nearLimit)).order("desc").paginate(pageOpts(args.paginationOpts));
      const current = await Promise.all(results.page.map(async (usage) => {
        const row = await ctx.db.get(usage.companyId);
        return row && voiceCycle(row, now)?.startsAt === usage.cycleStartsAt
          ? { id: row._id, name: row.name, ...await companyUsage(ctx, row, now) } : null;
      }));
      return { ...results, page: current.filter((row) => row !== null) };
    }
    const results = await (search ? companySearch(ctx, search) :
      ctx.db.query("companies").order("desc")).paginate(pageOpts(args.paginationOpts));
    const rows = await Promise.all(results.page.map(async (row) => ({
      id: row._id, name: row.name, ...await companyUsage(ctx, row, now),
    })));
    return { ...results, page: rows.filter((row) => !args.nearLimit || row.usedBytes >= nearLimit) };
  },
});

export const billing = query({
  args: {
    ...searchArgs,
    kind: v.union(v.literal("invoices"), v.literal("refunds"), v.literal("disputes"), v.literal("checkouts"), v.literal("events")),
    status: v.optional(v.union(v.literal("pending"), v.literal("failed"))),
  },
  returns: paginationResultValidator(billingRow),
  handler: async (ctx, args) => {
    await requireOwner(ctx);
    const search = filterText(args.search);
    const options = pageOpts(args.paginationOpts);
    switch (args.kind) {
      case "invoices": {
        const companyId = search ? ctx.db.normalizeId("companies", search) : null;
        const base = companyId ? ctx.db.query("billingInvoices").withIndex("by_companyId", (q) => q.eq("companyId", companyId))
          : search?.startsWith("in_") ? ctx.db.query("billingInvoices").withIndex("by_stripeInvoiceId", (q) => q.eq("stripeInvoiceId", search))
          : search ? ctx.db.query("billingInvoices").withIndex("by_partnerCode", (q) => q.eq("partnerCode", search.toUpperCase()))
          : ctx.db.query("billingInvoices");
        const results = await base.order("desc").paginate(options);
        return { ...results, page: results.page.map(invoiceView) };
      }
      case "refunds": {
        const base = search?.startsWith("in_") ? ctx.db.query("billingRefunds")
          .withIndex("by_stripeInvoiceId_and_stripeChargeId", (q) => q.eq("stripeInvoiceId", search))
          : search ? ctx.db.query("billingRefunds").withIndex("by_stripeChargeId", (q) => q.eq("stripeChargeId", search))
          : ctx.db.query("billingRefunds");
        const results = await base.order("desc").paginate(options);
        return { ...results, page: results.page.map((row) => ({
          id: row._id, date: row._creationTime, type: "refund", reference: row.stripeChargeId,
          secondaryReference: row.stripeInvoiceId, refundedCents: row.refundedAmount,
        })) };
      }
      case "disputes": {
        const base = search?.startsWith("in_") ? ctx.db.query("billingDisputes")
          .withIndex("by_stripeInvoiceId_and_stripeDisputeId", (q) => q.eq("stripeInvoiceId", search))
          : search ? ctx.db.query("billingDisputes").withIndex("by_stripeDisputeId", (q) => q.eq("stripeDisputeId", search))
          : ctx.db.query("billingDisputes");
        const results = await base.order("desc").paginate(options);
        return { ...results, page: results.page.map((row) => ({
          id: row._id, date: row.lastEventAt, type: "dispute", reference: row.stripeDisputeId,
          secondaryReference: row.stripeInvoiceId, disputedCents: row.amount, status: row.status,
        })) };
      }
      case "checkouts": {
        const base = search ? ctx.db.query("billingCheckouts")
          .withIndex("by_stripeSessionId", (q) => q.eq("stripeSessionId", search))
          : args.status === "pending" ? ctx.db.query("billingCheckouts").withIndex("by_failure_and_companyId", (q) =>
            q.eq("failure", undefined).eq("companyId", undefined))
          : ctx.db.query("billingCheckouts");
        const results = await base.order("desc").paginate(options);
        return { ...results, page: results.page.map((row) => ({
          id: row._id, date: row.agreementAcceptedAt, type: "checkout", reference: row.stripeSessionId,
          companyId: row.companyId, companyName: row.companyName, partnerCode: row.partnerCode,
          status: row.companyId ? "paid" : row.failure ?? "pending",
        })) };
      }
      case "events": {
        const base = search?.startsWith("evt_") ? ctx.db.query("billingActivity")
          .withIndex("by_stripeEventId", (q) => q.eq("stripeEventId", search))
          : search ? ctx.db.query("billingActivity").withIndex("by_stripeResourceId", (q) => q.eq("stripeResourceId", search))
          : args.status === "failed" ? ctx.db.query("billingActivity").withIndex("by_type", (q) => q.eq("type", "invoice.payment_failed"))
          : ctx.db.query("billingActivity");
        const results = await base.order("desc").paginate(options);
        return { ...results, page: results.page.map((row) => ({
          id: row._id, date: row.occurredAt, type: row.type, reference: row.stripeEventId,
          secondaryReference: row.stripeResourceId,
        })) };
      }
    }
  },
});

function partnerView(row: Doc<"affiliatePartners">): Infer<typeof partnerRow> {
  return {
    id: row._id, code: row.code, name: row.name, email: row.email, enabled: row.enabled,
    verifiedAt: row.verifiedAt, date: row._creationTime, status: row.verifiedAt ? "verified" : "legacy",
  };
}

export const partner = query({
  args: { code: v.string() },
  returns: v.union(partnerRow, v.null()),
  handler: async (ctx, args) => {
    await requireOwner(ctx);
    const code = filterText(args.code)?.toUpperCase();
    if (!code) return null;
    const row = await ctx.db.query("affiliatePartners").withIndex("by_code", (q) => q.eq("code", code)).unique();
    return row ? partnerView(row) : null;
  },
});

export const partners = query({
  args: {
    ...searchArgs,
    status: v.optional(v.union(v.literal("enabled"), v.literal("disabled"), v.literal("verified"), v.literal("legacy"), v.literal("pending"))),
  },
  returns: paginationResultValidator(partnerRow),
  handler: async (ctx, args) => {
    await requireOwner(ctx);
    const code = filterText(args.search)?.toUpperCase();
    const options = pageOpts(args.paginationOpts);
    if (args.status === "pending") {
      const results = await ctx.db.query("affiliateLinks").withIndex("by_purpose_and_expiresAt", (q) =>
        q.eq("purpose", "signup").gt("expiresAt", Date.now())).order("desc").paginate(options);
      return { ...results, page: results.page.filter((row) => !code || row.code.startsWith(code)).map((row) => ({
        id: row._id, code: row.code, name: row.name, email: row.email, enabled: false,
        status: "pending", date: row._creationTime,
      })) };
    }
    const base = code ? ctx.db.query("affiliatePartners").withIndex("by_code", (q) => q.gte("code", code).lt("code", code + "\uffff"))
      : args.status === "enabled" || args.status === "disabled" ? ctx.db.query("affiliatePartners").withIndex("by_enabled", (q) =>
        q.eq("enabled", args.status === "enabled"))
      : args.status === "verified" ? ctx.db.query("affiliatePartners").withIndex("by_verifiedAt", (q) => q.gt("verifiedAt", 0))
      : args.status === "legacy" ? ctx.db.query("affiliatePartners").withIndex("by_verifiedAt", (q) => q.eq("verifiedAt", undefined))
      : ctx.db.query("affiliatePartners");
    const results = await base.order("desc").paginate(options);
    return { ...results, page: results.page.filter((row) => !code || !args.status ||
      (args.status === "verified" ? row.verifiedAt !== undefined :
        args.status === "legacy" ? row.verifiedAt === undefined : row.enabled === (args.status === "enabled"))).map(partnerView) };
  },
});

export const activity = query({
  args: {
    paginationOpts: paginationOptsValidator, actor: v.optional(v.string()), action: v.optional(v.string()),
    companyId: v.optional(v.id("companies")), partnerCode: v.optional(v.string()),
  },
  returns: paginationResultValidator(auditRow),
  handler: async (ctx, args) => {
    await requireOwner(ctx);
    const { companyId } = args;
    const actor = filterText(args.actor);
    const type = filterText(args.action);
    const partnerCode = filterText(args.partnerCode)?.toUpperCase();
    const base = companyId ? ctx.db.query("adminAudit").withIndex("by_company", (q) => q.eq("companyId", companyId))
      : partnerCode ? ctx.db.query("adminAudit").withIndex("by_partner", (q) => q.eq("partnerCode", partnerCode))
      : type ? ctx.db.query("adminAudit").withIndex("by_action", (q) => q.eq("action", type))
      : actor ? ctx.db.query("adminAudit").withIndex("by_actor", (q) => q.eq("actor", actor))
      : ctx.db.query("adminAudit");
    const results = await base.order("desc").paginate(pageOpts(args.paginationOpts));
    return { ...results, page: results.page.filter((row) =>
      (!actor || row.actor === actor) && (!type || row.action === type) && (!partnerCode || row.partnerCode === partnerCode)
    ).map(({ _id, _creationTime, ...row }) => ({ id: _id, ...row })) };
  },
});

export const setPcLimit = mutation({
  args: { companyId: v.id("companies"), deviceLimit: v.number(), reason: v.string() },
  returns: v.null(),
  handler: async (ctx, { companyId, deviceLimit, reason }) => {
    const actor = await requireOwner(ctx);
    const explanation = checkedReason(reason);
    if (!Number.isInteger(deviceLimit) || deviceLimit < 1 || deviceLimit > 100) throw new ConvexError("invalid_pc_limit");
    const row = await ctx.db.get(companyId);
    if (!row) throw new ConvexError("company_not_found");
    if (row.deviceLimit === deviceLimit) return null;
    const active = await ctx.db.query("devices").withIndex("by_companyId_and_revokedAt", (q) =>
      q.eq("companyId", companyId).eq("revokedAt", undefined)).take(deviceLimit + 1);
    if (active.length > deviceLimit) throw new ConvexError("pc_limit_below_active_devices");
    await ctx.db.patch(companyId, { deviceLimit });
    await ctx.db.insert("adminAudit", {
      actor, action: "pc_limit_changed", companyId, occurredAt: Date.now(),
      reason: `${row.deviceLimit} → ${deviceLimit}. ${explanation}`,
    });
    return null;
  },
});

export const revokePc = mutation({
  args: pcArgs,
  returns: v.null(),
  handler: async (ctx, { companyId, deviceId, reason }) => {
    const actor = await requireOwner(ctx);
    const explanation = checkedReason(reason);
    const row = await ctx.db.get(deviceId);
    if (row?.companyId !== companyId) throw new ConvexError("device_not_found");
    if (row.revokedAt !== undefined) return null;
    const now = Date.now();
    await ctx.db.patch(deviceId, { revokedAt: now });
    if (row.role === "admin") {
      const operatorCode = await ctx.db.query("activationCodes").withIndex("by_companyId_and_role_and_revokedAt", (q) =>
        q.eq("companyId", companyId).eq("role", "operator").eq("revokedAt", undefined)).unique();
      if (operatorCode) await ctx.db.patch(operatorCode._id, { revokedAt: now });
    }
    await ctx.db.insert("adminAudit", {
      actor, action: "pc_revoked", companyId, occurredAt: now, reason: `${row.name}. ${explanation}`,
    });
    return null;
  },
});

export const commitPcRecovery = internalMutation({
  args: { ...pcArgs, codeHash: v.string() },
  returns: v.number(),
  handler: async (ctx, { reason, ...args }) => {
    const actor = await requireOwner(ctx);
    const explanation = checkedReason(reason);
    const expiresAt = await issuePcRecovery(ctx, args);
    const device = await ctx.db.get(args.deviceId);
    await ctx.db.insert("adminAudit", {
      actor, action: "pc_recovery_issued", companyId: args.companyId,
      occurredAt: Date.now(), reason: `${device?.name ?? args.deviceId}. ${explanation}`,
    });
    return expiresAt;
  },
});

export const recoverPc = action({
  args: pcArgs,
  returns: v.object({ code: v.string(), expiresAt: v.number() }),
  handler: async (ctx, args): Promise<{ code: string; expiresAt: number }> => {
    await requireOwner(ctx);
    const code = newCredential(24);
    const expiresAt: number = await ctx.runMutation(internal.admin.commitPcRecovery, {
      ...args, codeHash: await hashCredential(code),
    });
    return { code, expiresAt };
  },
});

export const setPartnerEnabled = mutation({
  args: { code: v.string(), enabled: v.boolean(), reason: v.string() },
  returns: v.null(),
  handler: async (ctx, { code, enabled, reason }) => {
    const actor = await requireOwner(ctx);
    const explanation = checkedReason(reason);
    const partnerCode = code.trim().toUpperCase();
    const row = await ctx.db.query("affiliatePartners").withIndex("by_code", (q) => q.eq("code", partnerCode)).unique();
    if (!row) throw new ConvexError("affiliate_not_found");
    if (row.enabled === enabled) return null;
    await ctx.db.patch(row._id, { enabled });
    await ctx.db.insert("adminAudit", {
      actor, action: enabled ? "affiliate_enabled" : "affiliate_disabled", partnerCode,
      reason: explanation, occurredAt: Date.now(),
    });
    return null;
  },
});

export const overview = query({
  args: {},
  returns: v.object({
    environment: v.union(v.literal("Sandbox"), v.literal("Production")),
    collectedCents: v.number(), activeCompanies: v.number(), expiringCompanies: v.number(),
    failedPayments: v.number(), pendingCheckouts: v.number(), nearVoiceLimit: v.number(),
    affiliateDueCents: v.number(), sampleLimited: v.boolean(), settlementReady: v.boolean(),
  }),
  handler: async (ctx) => {
    await requireOwner(ctx);
    const now = Date.now();
    const cap = 250;
    const [invoices, active, expiring, failures, pending, usage, partners, ready] = await Promise.all([
      ctx.db.query("billingInvoices").order("desc").take(cap + 1),
      ctx.db.query("companies").withIndex("by_licenseExpiresAt", (q) => q.gt("licenseExpiresAt", now)).take(cap + 1),
      ctx.db.query("companies").withIndex("by_licenseExpiresAt", (q) =>
        q.gt("licenseExpiresAt", now).lte("licenseExpiresAt", now + expiringDays * dayMs)).take(cap + 1),
      ctx.db.query("billingActivity").withIndex("by_type", (q) => q.eq("type", "invoice.payment_failed")).take(cap + 1),
      ctx.db.query("billingCheckouts").withIndex("by_failure_and_companyId", (q) =>
        q.eq("failure", undefined).eq("companyId", undefined)).take(cap + 1),
      ctx.db.query("voiceUsage").withIndex("by_usedBytes", (q) => q.gte("usedBytes", nearLimit)).order("desc").take(cap + 1),
      ctx.db.query("affiliatePartners").order("desc").take(cap + 1),
      settlementReady(ctx),
    ]);
    const [near, balances] = await Promise.all([
      Promise.all(usage.slice(0, cap).map(async (row) => {
        const company = await ctx.db.get(row.companyId);
        return company && voiceCycle(company, now)?.startsAt === row.cycleStartsAt;
      })),
      ready ? Promise.all(partners.slice(0, cap).map((partner) => settlementBalance(ctx, partner.code))) : [],
    ]);
    const isLive = /^(sk|rk)_live_/.test(process.env.STRIPE_SECRET_KEY?.trim() ?? "");
    const environment = isLive ? "Production" as const : "Sandbox" as const;
    return {
      environment,
      collectedCents: invoices.slice(0, cap).reduce((sum, row) => sum + row.amountPaid - row.refundedAmount, 0),
      activeCompanies: Math.min(cap, active.length), expiringCompanies: Math.min(cap, expiring.length),
      failedPayments: Math.min(cap, failures.length), pendingCheckouts: Math.min(cap, pending.length),
      nearVoiceLimit: near.filter(Boolean).length, affiliateDueCents: balances.reduce((sum, row) => sum + row.available, 0),
      sampleLimited: [invoices, active, expiring, failures, pending, usage, partners].some((rows) => rows.length > cap),
      settlementReady: ready,
    };
  },
});
