import { v, type Infer } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import { AGREEMENT_VERSION, hashCredential, newCredential } from "./credentials";
import { failure, success, type ApiError } from "./responses";
import { cloneStatus, deviceRole } from "./schema";
import {
  MAX_CLONES_PER_DEVICE, MONTHLY_VOICE_BYTES, realtimeCycle, realtimeRelayUrl, voiceCycle,
} from "./voicePolicy";

export const accountValidator = v.object({
  companyName: v.string(),
  deviceLimit: v.number(),
  remainingBytes: v.number(),
  resetAt: v.union(v.string(), v.null()),
  licenseExpiresAt: v.string(),
  licenseStatus: v.union(v.literal("active"), v.literal("expired")),
  voiceActive: v.boolean(),
  realtime: v.optional(v.object({
    relayUrl: v.union(v.string(), v.null()),
    remainingMs: v.number(),
    resetAt: v.string(),
    demo: v.optional(v.literal(true)),
  })),
  voices: v.array(v.object({ id: v.id("voiceClones"), name: v.string(), status: cloneStatus })),
  devices: v.array(v.object({ id: v.id("devices"), name: v.string(), current: v.boolean() })),
  isAdmin: v.boolean(),
  initialAmountCents: v.optional(v.number()),
});

export function resultValidator<T extends Parameters<typeof v.object>[0], C extends ApiError>(
  value: T,
  ...codes: [C, ...C[]]
) {
  return v.union(
    v.object({ ok: v.literal(true), value: v.object(value) }),
    v.object({ ok: v.literal(false), code: v.union(...codes.map((code) => v.literal(code))) }),
  );
}

type DbCtx = QueryCtx | MutationCtx;

export async function deviceSession(ctx: DbCtx, tokenHash: string) {
  const device = await ctx.db.query("devices").withIndex("by_tokenHash", (q) => q.eq("tokenHash", tokenHash)).unique();
  if (!device || device.revokedAt !== undefined) return null;
  const company = await ctx.db.get(device.companyId);
  return company ? { device, company } : null;
}

function activeDevices(ctx: DbCtx, company: Doc<"companies">) {
  return ctx.db.query("devices").withIndex("by_companyId_and_revokedAt", (q) =>
    q.eq("companyId", company._id).eq("revokedAt", undefined));
}

export async function createDevice(ctx: MutationCtx, args: {
  company: Doc<"companies">;
  name: string;
  tokenHash: string;
  role: Infer<typeof deviceRole>;
  agreementVersion: string;
  now: number;
  installationHash?: string;
  memberId?: Id<"companyMembers">;
}): Promise<Doc<"devices"> | null> {
  const { company, name, tokenHash, role, agreementVersion, now } = args;
  const active = await activeDevices(ctx, company).take(company.deviceLimit);
  if (active.length >= company.deviceLimit) return null;

  const deviceId = await ctx.db.insert("devices", {
    companyId: company._id, name, tokenHash, role, agreementVersion, agreementAcceptedAt: now,
    installationHash: args.installationHash, memberId: args.memberId,
  });
  return ctx.db.get(deviceId);
}

async function initialCheckoutAmount(ctx: DbCtx, company: Doc<"companies">): Promise<number | undefined> {
  const stripeCustomerId = company.stripeCustomerId;
  if (!stripeCustomerId) return undefined;
  const order = await ctx.db.query("billingCheckouts").withIndex("by_stripeCustomerId", (q) =>
    q.eq("stripeCustomerId", stripeCustomerId)).unique();
  const invoiceId = order?.initialInvoiceId;
  if (order?.companyId !== company._id || !invoiceId) return undefined;
  const invoice = await ctx.db.query("billingInvoices").withIndex("by_stripeInvoiceId", (q) =>
    q.eq("stripeInvoiceId", invoiceId)).unique();
  return invoice?.companyId === company._id ? invoice.amountPaid : undefined;
}

export async function accountSnapshot(
  ctx: DbCtx, company: Doc<"companies">, device: Doc<"devices">, now: number,
): Promise<Infer<typeof accountValidator>> {
  const isAdmin = device.role === "admin";
  const cycle = voiceCycle(company, now);
  const live = realtimeCycle(company, now);
  const [usage, devices, voices, initialAmountCents, liveUsage] = await Promise.all([
    cycle ? ctx.db.query("voiceUsage").withIndex("by_companyId_and_cycleStartsAt", (q) =>
      q.eq("companyId", company._id).eq("cycleStartsAt", cycle.startsAt)).unique() : null,
    isAdmin ? activeDevices(ctx, company).take(company.deviceLimit) : [device],
    ctx.db.query("voiceClones").withIndex("by_deviceId", (q) => q.eq("deviceId", device._id)).take(MAX_CLONES_PER_DEVICE),
    isAdmin ? initialCheckoutAmount(ctx, company) : undefined,
    live ? ctx.db.query("realtimeUsage").withIndex("by_companyId_and_periodStart", (q) =>
      q.eq("companyId", company._id).eq("periodStart", live.startsAt)).unique() : null,
  ]);
  return {
    companyName: company.name,
    deviceLimit: company.deviceLimit,
    licenseExpiresAt: new Date(company.licenseExpiresAt).toISOString(),
    licenseStatus: company.licenseExpiresAt > now ? "active" : "expired",
    voiceActive: cycle !== null,
    remainingBytes: cycle ? Math.max(0, MONTHLY_VOICE_BYTES - (usage?.usedBytes ?? 0)) : 0,
    resetAt: cycle ? new Date(cycle.expiresAt).toISOString() : null,
    ...(live ? { realtime: {
      relayUrl: realtimeRelayUrl(live.demo),
      remainingMs: Math.max(0, live.allowanceMs - (liveUsage?.reservedMs ?? 0)),
      resetAt: new Date(live.expiresAt).toISOString(),
      ...(live.demo ? { demo: true as const } : {}),
    } } : {}),
    voices: voices.map(({ _id, name, status }) => ({ id: _id, name, status })),
    devices: devices.map(({ _id, name }) => ({ id: _id, name, current: _id === device._id })),
    isAdmin,
    initialAmountCents,
  };
}

export const activate = internalMutation({
  args: { codeHash: v.string(), tokenHash: v.string(), deviceName: v.string(), agreementVersion: v.string() },
  returns: resultValidator({ account: accountValidator }, "agreement_required", "invalid_code", "license_expired", "activation_limit", "device_revoked"),
  handler: async (ctx, { codeHash, tokenHash, deviceName, agreementVersion }) => {
    if (agreementVersion !== AGREEMENT_VERSION) return failure("agreement_required");
    const now = Date.now();
    const existing = await ctx.db.query("devices").withIndex("by_tokenHash", (q) => q.eq("tokenHash", tokenHash)).unique();
    if (existing) {
      if (existing.revokedAt !== undefined) return failure("device_revoked");
      const company = await ctx.db.get(existing.companyId);
      if (!company) return failure("device_revoked");
      return success({ account: await accountSnapshot(ctx, company, existing, now) });
    }
    const code = await ctx.db.query("activationCodes").withIndex("by_codeHash", (q) => q.eq("codeHash", codeHash)).unique();
    if (!code || code.revokedAt !== undefined || code.usedAt !== undefined || (code.expiresAt ?? Infinity) <= now) {
      return failure("invalid_code");
    }
    const company = await ctx.db.get(code.companyId);
    if (!company || company.clerkManaged) return failure("invalid_code");

    if (company.licenseExpiresAt <= now && code.role !== "admin") return failure("license_expired");
    const device = await createDevice(ctx, {
      company, tokenHash, name: deviceName, role: code.role, agreementVersion, now,
    });
    if (!device) return failure("activation_limit");
    if (code.role === "admin") await ctx.db.patch(code._id, { usedAt: now, revokedAt: now });
    return success({ account: await accountSnapshot(ctx, company, device, now) });
  },
});

export const getAccount = internalQuery({
  args: { tokenHash: v.string(), now: v.number() },
  returns: v.union(accountValidator, v.null()),
  handler: async (ctx, { tokenHash, now }) => {
    const session = await deviceSession(ctx, tokenHash);
    return session ? await accountSnapshot(ctx, session.company, session.device, now) : null;
  },
});

export const adminCompany = internalQuery({
  args: { tokenHash: v.string() },
  returns: v.union(v.object({ companyId: v.id("companies"), stripeCustomerId: v.union(v.string(), v.null()) }), v.null()),
  handler: async (ctx, { tokenHash }) => {
    const session = await deviceSession(ctx, tokenHash);
    if (!session || session.device.role !== "admin") return null;
    return { companyId: session.company._id, stripeCustomerId: session.company.stripeCustomerId ?? null };
  },
});

export const rotateOperatorCode = internalMutation({
  args: { tokenHash: v.string(), codeHash: v.string() },
  returns: resultValidator({}, "device_revoked", "forbidden", "license_expired"),
  handler: async (ctx, { tokenHash, codeHash }) => {
    const session = await deviceSession(ctx, tokenHash);
    if (!session) return failure("device_revoked");
    if (session.device.role !== "admin") return failure("forbidden");
    const now = Date.now();
    if (session.company.licenseExpiresAt <= now) return failure("license_expired");
    const companyId = session.company._id;
    const previous = await ctx.db.query("activationCodes").withIndex("by_companyId_and_role_and_revokedAt", (q) =>
      q.eq("companyId", companyId).eq("role", "operator").eq("revokedAt", undefined)).unique();
    if (previous) await ctx.db.patch(previous._id, { revokedAt: now });
    await ctx.db.insert("activationCodes", { companyId, codeHash, role: "operator" });
    return success({});
  },
});

export const revokeDevice = internalMutation({
  args: { tokenHash: v.string(), deviceId: v.string() },
  returns: resultValidator({ account: accountValidator }, "device_revoked", "forbidden", "device_not_found"),
  handler: async (ctx, { tokenHash, deviceId }) => {
    const session = await deviceSession(ctx, tokenHash);
    if (!session) return failure("device_revoked");
    if (session.device.role !== "admin" || deviceId === session.device._id) return failure("forbidden");
    const id = ctx.db.normalizeId("devices", deviceId);
    const target = id ? await ctx.db.get(id) : null;
    if (!target || target.companyId !== session.company._id) return failure("device_not_found");
    const now = Date.now();
    if (target.revokedAt === undefined) await ctx.db.patch(target._id, { revokedAt: now });
    return success({ account: await accountSnapshot(ctx, session.company, session.device, now) });
  },
});

export async function issuePcRecovery(ctx: MutationCtx, { companyId, deviceId, codeHash }: {
  companyId: Id<"companies">; deviceId: Id<"devices">; codeHash: string;
}) {
  const company = await ctx.db.get(companyId);
  const lost = await ctx.db.get(deviceId);
  if (!company || company.clerkManaged || lost?.companyId !== companyId || lost.role !== "admin") {
    throw new Error("Choose the company and its lost administrator PC.");
  }
  const now = Date.now();
  const devices = await activeDevices(ctx, company).take(company.deviceLimit);
  if (devices.some((device) => device._id !== deviceId && device.role === "admin")) {
    throw new Error("Another administrator PC is already active for this company.");
  }
  const previous = await ctx.db.query("activationCodes").withIndex("by_companyId_and_role_and_revokedAt", (q) =>
    q.eq("companyId", companyId).eq("role", "admin").eq("revokedAt", undefined)).take(2);
  for (const code of previous) await ctx.db.patch(code._id, { revokedAt: now });
  const operatorCode = await ctx.db.query("activationCodes").withIndex("by_companyId_and_role_and_revokedAt", (q) =>
    q.eq("companyId", companyId).eq("role", "operator").eq("revokedAt", undefined)).unique();
  if (operatorCode) await ctx.db.patch(operatorCode._id, { revokedAt: now });
  if (lost.revokedAt === undefined) await ctx.db.patch(deviceId, { revokedAt: now });
  const expiresAt = now + 24 * 60 * 60 * 1000;
  await ctx.db.insert("activationCodes", { companyId, codeHash, role: "admin", expiresAt });
  return expiresAt;
}

export const recoverAdminWithCode = internalMutation({
  args: { companyId: v.id("companies"), deviceId: v.id("devices"), codeHash: v.string() },
  returns: v.number(),
  handler: issuePcRecovery,
});

export const recoverAdmin = internalAction({
  args: { companyId: v.id("companies"), deviceId: v.id("devices") },
  returns: v.object({ code: v.string(), expiresAt: v.string() }),
  handler: async (ctx, { companyId, deviceId }): Promise<{ code: string; expiresAt: string }> => {
    const code = newCredential(24);
    const expiresAt = await ctx.runMutation(internal.accounts.recoverAdminWithCode, {
      companyId, deviceId, codeHash: await hashCredential(code),
    });
    return { code, expiresAt: new Date(expiresAt).toISOString() };
  },
});
