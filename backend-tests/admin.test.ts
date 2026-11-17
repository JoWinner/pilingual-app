import assert from "node:assert/strict";
import { test } from "node:test";
import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import schema from "../convex/schema";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/admin.ts": () => import("../convex/admin"),
};
const issuer = "https://clerk.example";
const claims = {
  issuer, subject: "user_owner",
  azp: "https://portal.example", sid: "sess_owner", pilingual_role: "owner", fva: [0, 0],
};
const overview = makeFunctionReference<"query">("admin:overview");
const company = makeFunctionReference<"query">("admin:company");
const setPcLimit = makeFunctionReference<"mutation">("admin:setPcLimit");
const revokePc = makeFunctionReference<"mutation">("admin:revokePc");
const recoverPc = makeFunctionReference<"action">("admin:recoverPc");

test("only an explicit owner with MFA can read and change company PC settings", async () => {
  process.env.CLERK_JWT_ISSUER_DOMAIN = issuer;
  process.env.PORTAL_ORIGIN = claims.azp;
  process.env.ADMIN_OWNER_SUBJECT = claims.subject;
  const t = convexTest(schema, modules);
  const { companyId, deviceId } = await t.run(async (ctx) => {
    const companyId = await ctx.db.insert("companies", {
      name: "Test Company", deviceLimit: 3, licenseExpiresAt: Date.now() + 10_000,
    });
    const deviceId = await ctx.db.insert("devices", {
      companyId, name: "PC", role: "operator", tokenHash: "device-secret",
      agreementVersion: "test", agreementAcceptedAt: Date.now(),
    });
    return { companyId, deviceId };
  });
  for (const denied of [
    t, t.withIdentity({ ...claims, subject: "user_visitor" }),
    t.withIdentity({ ...claims, pilingual_role: "member" }),
    t.withIdentity({ ...claims, azp: "https://other.example" }),
    t.withIdentity({ ...claims, act: { sub: "user_actor" } }),
  ]) {
    await assert.rejects(denied.query(overview, {}), /owner_access_required/);
    await assert.rejects(denied.mutation(setPcLimit, { companyId, deviceLimit: 4, reason: "Add a PC" }), /owner_access_required/);
  }
  await assert.rejects(t.withIdentity({ ...claims, fva: [0, -1] }).query(overview, {}), /owner_mfa_required/);
  const owner = t.withIdentity(claims);
  const before = await owner.query(company, { companyId });
  assert.equal(before.devices[0].name, "PC");
  assert.ok(!JSON.stringify(before).includes("device-secret"));
  await owner.mutation(setPcLimit, { companyId, deviceLimit: 4, reason: "Add a PC" });
  await owner.mutation(revokePc, { companyId, deviceId, reason: "Decommissioned" });
  const after = await owner.query(company, { companyId });
  assert.equal(after.deviceLimit, 4);
  assert.equal(typeof after.devices[0].revokedAt, "number");
  await t.run(async (ctx) => {
    const audit = await ctx.db.query("adminAudit").collect();
    assert.deepEqual(audit.map((entry) => entry.action), ["pc_limit_changed", "pc_revoked"]);
    assert.ok(audit.every((entry) => entry.actor === claims.subject && entry.companyId === companyId));
  });
});

test("the owner can issue a hashed, expiring recovery code for a lost administrator PC", async () => {
  const t = convexTest(schema, modules);
  const lost = await t.run(async (ctx) => {
    const companyId = await ctx.db.insert("companies", {
      name: "Recovery Company", deviceLimit: 3, licenseExpiresAt: Date.now() + 10_000,
    });
    const deviceId = await ctx.db.insert("devices", {
      companyId, name: "Lost PC", role: "admin", tokenHash: "lost-device-token",
      agreementVersion: "test", agreementAcceptedAt: Date.now(),
    });
    return { companyId, deviceId };
  });
  const args = { ...lost, reason: "Owner confirmed the PC was lost" };
  await assert.rejects(t.action(recoverPc, args), /owner_access_required/);
  const result = await t.withIdentity(claims).action(recoverPc, args);
  assert.match(result.code, /^[a-f0-9]{48}$/);
  assert.ok(result.expiresAt > Date.now());
  await t.run(async (ctx) => {
    assert.ok((await ctx.db.get(lost.deviceId))?.revokedAt);
    const saved = await ctx.db.query("activationCodes").first();
    assert.ok(saved);
    assert.equal(saved.companyId, lost.companyId);
    assert.equal(saved.expiresAt, result.expiresAt);
    assert.notEqual(saved.codeHash, result.code);
    assert.equal((await ctx.db.query("adminAudit").first())?.action, "pc_recovery_issued");
  });
});
