import assert from "node:assert/strict";
import { test } from "node:test";
import { convexTest } from "convex-test";
import { api } from "../convex/_generated/api";
import schema from "../convex/schema";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/http.ts": () => import("../convex/http"),
  "../convex/accounts.ts": () => import("../convex/accounts"),
  "../convex/desktop.ts": () => import("../convex/desktop"),
};
const issuer = "https://clerk.example";
const origin = "https://portal.example";
const billingAgreement = "pilingual-user-2026-11-16";

test("Clerk registration uses one seat per installation and enforces invitation, license and revocation", async () => {
  process.env.CLERK_JWT_ISSUER_DOMAIN = issuer;
  process.env.PORTAL_ORIGIN = origin;
  const t = convexTest(schema, modules);
  const person = (subject: string) => t.withIdentity({ issuer, azp: origin, sid: "sess_fixture", subject });
  const owner = person("user_owner");
  const operator = person("user_operator");
  const outsider = person("user_outsider");
  const companyId = await t.run(async (ctx) => {
    const id = await ctx.db.insert("companies", {
      name: "Fixture", deviceLimit: 2, licenseExpiresAt: Date.now() + 60_000, clerkManaged: true,
    });
    await ctx.db.insert("companyMembers", {
      companyId: id, subject: "user_owner", role: "admin", joinedAt: Date.now(),
    });
    return id;
  });

  const send = (route: string, body: object, token?: string) => t.fetch(route, {
    method: "POST", body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
  });
  async function start(installation: string, nonce: string) {
    const claimSecret = nonce.repeat(43);
    const payload = { claimSecret, installationId: installation.repeat(43), deviceName: "Fixture PC", agreementVersion: billingAgreement };
    const result = await send("/v1/desktop/start", payload);
    assert.equal(result.status, 200);
    const { requestId, url } = await result.json();
    assert.equal(new URL(url).origin, origin);
    assert.equal(new URL(url).searchParams.get("request"), requestId);
    assert.ok(!url.includes(claimSecret));
    return { requestId, claim: () => send("/v1/desktop/claim", { requestId, claimSecret }) };
  }
  const first = await start("A", "a");
  assert.equal(await (await first.claim()).json(), null);
  await assert.rejects(outsider.mutation(api.desktop.approve, { requestId: first.requestId, companyId }), /company_access_required/);
  await owner.mutation(api.desktop.approve, { requestId: first.requestId, companyId });
  const registered = await (await first.claim()).json();
  assert.equal(registered.account.isAdmin, true);
  assert.deepEqual(await (await first.claim()).json(), registered);
  await assert.rejects(outsider.query(api.desktop.status, { requestId: first.requestId }), /desktop_request_unavailable/);

  const again = await start("A", "b");
  await owner.mutation(api.desktop.approve, { requestId: again.requestId, companyId });
  const renewed = await (await again.claim()).json();
  assert.notEqual(registered.token, renewed.token);
  assert.equal(renewed.account.devices.length, 1);
  assert.equal((await first.claim()).status, 401);

  const inviteResponse = await send("/v1/devices/code", {}, renewed.token);
  assert.equal(inviteResponse.status, 200);
  const url = new URL((await inviteResponse.json()).code);
  const token = new URLSearchParams(url.hash.slice(1)).get("invite")!;
  assert.equal(await operator.mutation(api.desktop.acceptInvite, { token }), "Fixture");
  await assert.rejects(outsider.mutation(api.desktop.acceptInvite, { token }), /invalid_invitation/);

  const second = await start("B", "c");
  const third = await start("C", "d");
  await operator.mutation(api.desktop.approve, { requestId: second.requestId, companyId });
  await operator.mutation(api.desktop.approve, { requestId: third.requestId, companyId });
  const simultaneous = await Promise.all([second.claim(), third.claim()]);
  assert.deepEqual(simultaneous.map((result) => result.status).sort(), [200, 409]);
  const winner = simultaneous.findIndex((result) => result.status === 200);
  const winningRequest = [second, third][winner];
  const winningInstallation = ["B", "C"][winner];
  const operatorAccount = await simultaneous[winner].json();
  assert.equal(operatorAccount.account.isAdmin, false);

  const devices = await t.run((ctx) => ctx.db.query("devices").collect());
  assert.equal(devices.length, 2);
  const operatorDevice = devices.find((device) => device.role === "operator")!;
  assert.equal((await send("/v1/devices/revoke", { id: operatorDevice._id }, renewed.token)).status, 200);
  assert.equal((await winningRequest.claim()).status, 401);
  const revoked = await start(winningInstallation, "e");
  await operator.mutation(api.desktop.approve, { requestId: revoked.requestId, companyId });
  assert.equal((await revoked.claim()).status, 401);

  await t.run((ctx) => ctx.db.patch(companyId, { licenseExpiresAt: Date.now() - 60_000 }));
  const expired = await start("D", "f");
  await assert.rejects(owner.mutation(api.desktop.approve, { requestId: expired.requestId, companyId }), /license_expired/);
});
