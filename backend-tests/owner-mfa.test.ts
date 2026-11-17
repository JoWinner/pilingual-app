import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import schema from "../convex/schema";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/admin.ts": () => import("../convex/admin"),
  "../convex/ownerMfa.ts": () => import("../convex/ownerMfa"),
};
const overview = makeFunctionReference<"query">("admin:overview");
const verify = makeFunctionReference<"mutation">("ownerMfa:verify");
const lock = makeFunctionReference<"mutation">("ownerMfa:lock");
const recover = makeFunctionReference<"action">("admin:recoverPc");
const mfaSeed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const now = 1_800_000_000_000;
const claims = {
  issuer: "https://clerk.example", subject: "user_owner", azp: "https://portal.example",
  pilingual_role: "owner", sid: "sess_owner", fva: [0, -1],
};

function configure() {
  process.env.CLERK_JWT_ISSUER_DOMAIN = claims.issuer;
  process.env.PORTAL_ORIGIN = claims.azp;
  process.env.ADMIN_OWNER_SUBJECT = claims.subject;
  process.env.ADMIN_TOTP_SECRET = mfaSeed;
}

function authenticatorCode(timestamp: number) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(timestamp / 30_000)));
  const digest = createHmac("sha1", "12345678901234567890").update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  return String((digest.readUInt32BE(offset) & 0x7fff_ffff) % 1_000_000).padStart(6, "0");
}

test("authenticator verification unlocks only the matching Clerk session and rejects reused codes", async ({ mock }) => {
  mock.timers.enable({ apis: ["Date"], now });
  configure();
  const t = convexTest(schema, modules);
  const owner = t.withIdentity(claims);
  const secondSession = t.withIdentity({ ...claims, sid: "sess_other" });
  const stranger = t.withIdentity({ ...claims, subject: "user_other" });
  const recovery = await t.run(async (ctx) => {
    const companyId = await ctx.db.insert("companies", {
      name: "Sandbox", deviceLimit: 3, licenseExpiresAt: now + 60 * 60_000,
    });
    const deviceId = await ctx.db.insert("devices", {
      companyId, name: "Lost PC", role: "admin", tokenHash: "fixture", agreementVersion: "test", agreementAcceptedAt: now,
    });
    return { companyId, deviceId, reason: "Lost PC" };
  });
  const code = authenticatorCode(now);
  await assert.rejects(stranger.mutation(verify, { code }), /owner_access_required/);
  await assert.rejects(owner.query(overview, {}), /owner_mfa_required/);
  await assert.rejects(owner.action(recover, recovery), /owner_mfa_required/);
  assert.equal((await owner.mutation(verify, { code })).status, "verified");
  assert.ok(await owner.query(overview, {}));
  assert.match((await owner.action(recover, recovery)).code, /^[a-f0-9]{48}$/);
  await assert.rejects(secondSession.query(overview, {}), /owner_mfa_required/);
  assert.equal((await secondSession.mutation(verify, { code })).status, "invalid_code");
  await owner.mutation(lock, {});
  await assert.rejects(owner.query(overview, {}), /owner_mfa_required/);

  mock.timers.setTime(now + 60_000);
  assert.equal((await secondSession.mutation(verify, { code: authenticatorCode(now + 60_000) })).status, "verified");
  mock.timers.setTime(now + 32 * 60_000);
  await assert.rejects(secondSession.query(overview, {}), /owner_mfa_required/);
});

test("failed authenticator attempts are limited across Clerk sessions", async ({ mock }) => {
  mock.timers.enable({ apis: ["Date"], now });
  configure();
  const t = convexTest(schema, modules);
  for (let i = 0; i < 5; i++) {
    const owner = t.withIdentity({ ...claims, sid: `sess_attempt${i}` });
    assert.equal((await owner.mutation(verify, { code: "000000" })).status, "invalid_code");
  }
  assert.equal((await t.withIdentity(claims).mutation(verify, { code: authenticatorCode(now) })).status, "rate_limited");
});
