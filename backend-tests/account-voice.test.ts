import { convexTest, type TestConvex } from "convex-test";
import assert from "node:assert/strict";
import { test } from "node:test";
import { internal } from "../convex/_generated/api";
import schema from "../convex/schema";

const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/http.ts": () => import("../convex/http"),
  "../convex/desktop.ts": () => import("../convex/desktop"),
  "../convex/accounts.ts": () => import("../convex/accounts"),
  "../convex/speech.ts": () => import("../convex/speech"),
  "../convex/clones.ts": () => import("../convex/clones"),
};
const agreementVersion = "pilingual-user-2026-11-16";
const baseTime = Date.UTC(2026, 10, 29, 23, 59);
const startsAt = Date.UTC(2026, 10, 15);
const resetAt = Date.UTC(2026, 11, 15);

function send(token: string, body: object): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  };
}

async function hash(value: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Buffer.from(bytes).toString("hex");
}

async function seed(t: TestConvex<typeof schema>, deviceLimit = 2) {
  const code = "c".repeat(32);
  await t.run(async (ctx) => {
    const companyId = await ctx.db.insert("companies", {
      name: "Example Company", deviceLimit, licenseExpiresAt: Date.UTC(2027, 10, 15),
      voiceStartsAt: startsAt, voiceExpiresAt: resetAt,
    });
    await ctx.db.insert("activationCodes", { codeHash: await hash(code), companyId, role: "admin" });
  });
  return code;
}

function activate(t: TestConvex<typeof schema>, code: string, deviceName: string, installationId?: string) {
  return t.fetch("/v1/activate", send("", { code, deviceName, agreementVersion, installationId }));
}

test("admin activation can issue operator codes and revoke a PC to free its slot", async ({ mock }) => {
  mock.timers.enable({ apis: ["Date"], now: baseTime });
  const t = convexTest(schema, modules);
  const adminCode = await seed(t);
  const installationId = "a".repeat(32);
  const admin = await (await activate(t, adminCode, "Admin PC", installationId)).json();
  assert.equal(admin.account.deviceLimit, 2);
  assert.equal(admin.account.isAdmin, true);
  assert.equal(admin.account.remainingBytes, 600_000);
  const repeated = await (await activate(t, adminCode, "Admin PC", installationId)).json();
  assert.deepEqual(repeated, admin);
  assert.equal((await activate(t, adminCode, "Admin copy")).ok, false);
  const { code } = await (await t.fetch("/v1/devices/code", send(admin.token, {}))).json();
  const operator = await (await activate(t, code, "Operator PC")).json();
  assert.equal(operator.account.isAdmin, false);
  assert.deepEqual(operator.account.devices.map(({ name, current }: { name: string; current: boolean }) => ({ name, current })), [{ name: "Operator PC", current: true }]);
  const rejected = await activate(t, code, "Extra PC");
  assert.equal((await rejected.json()).code, "activation_limit");
  assert.equal((await t.fetch("/v1/devices/revoke", send(
    operator.token, { id: admin.account.devices[0].id },
  ))).status, 403);
  const released = await t.fetch("/v1/devices/revoke", send(admin.token, { id: operator.account.devices[0].id }));
  assert.equal(released.ok, true);
  const revoked = await t.fetch("/v1/account", { headers: { Authorization: `Bearer ${operator.token}` } });
  assert.equal((await revoked.json()).code, "device_revoked");
  assert.equal((await activate(t, code, "Extra PC")).ok, true);
});

test("an operator can replace a lost admin PC with a single-use recovery code", async ({ mock }) => {
  mock.timers.enable({ apis: ["Date"], now: baseTime });
  const t = convexTest(schema, modules);
  const admin = await (await activate(t, await seed(t), "Lost PC")).json();
  const deviceId = admin.account.devices[0].id;
  const companyId = await t.run(async (ctx) => (await ctx.db.get("devices", deviceId))!.companyId);
  const recovery = await t.action(internal.accounts.recoverAdmin, { companyId, deviceId });
  assert.ok(Math.abs(Date.parse(recovery.expiresAt) - (baseTime + 86_400_000)) < 1000);
  assert.equal((await t.fetch("/v1/account", { headers: { Authorization: `Bearer ${admin.token}` } })).status, 401);
  const replacement = await (await activate(t, recovery.code, "Replacement PC")).json();
  assert.equal(replacement.account.isAdmin, true);
  assert.equal((await activate(t, recovery.code, "Another PC")).ok, false);
});

test("a shared quota counts UTF-8 bytes, rejects a duplicate, and pins the model per call", { timeout: 5_000 }, async (context) => {
  const { mock } = context;
  mock.timers.enable({ apis: ["Date"], now: baseTime });
  const priorKey = process.env.FISH_API_KEY;
  const priorVoices = process.env.PILINGUAL_STANDARD_VOICES;
  const priorFetch = globalThis.fetch;
  process.env.FISH_API_KEY = "test-key\r\n";
  process.env.PILINGUAL_STANDARD_VOICES = '{"en":"standard-reference"}';
  context.after(() => {
    if (priorKey === undefined) delete process.env.FISH_API_KEY;
    else process.env.FISH_API_KEY = priorKey;
    if (priorVoices === undefined) delete process.env.PILINGUAL_STANDARD_VOICES;
    else process.env.PILINGUAL_STANDARD_VOICES = priorVoices;
    globalThis.fetch = priorFetch;
  });
  const models: string[] = [];
  const audio = new TransformStream<Uint8Array, Uint8Array>();
  const writer = audio.writable.getWriter();
  globalThis.fetch = async (_url, options) => {
    assert.equal((options?.headers as Record<string, string>).Authorization, "Bearer test-key");
    models.push(new Headers(options?.headers).get("model")!);
    const body = models.length === 1 ? audio.readable : Uint8Array.of(1, 0);
    return new Response(body, { headers: { "Content-Type": "application/octet-stream" } });
  };

  const t = convexTest(schema, modules);
  const admin = await (await activate(t, await seed(t), "Admin PC")).json();
  const { code } = await (await t.fetch("/v1/devices/code", send(admin.token, {}))).json();
  const operator = await (await activate(t, code, "Operator PC")).json();

  const speech = (token: string, requestId: string, callId: string) => t.fetch("/v1/speech", send(token, {
    requestId, callId, language: "en", voiceId: "standard", text: "é語",
  }));
  const first = await speech(admin.token, "turn-1", "call-a");
  const reader = first.body!.getReader();
  await Promise.all([
    writer.write(Uint8Array.of(1, 0, 2, 0)),
    reader.read().then(({ value }) => assert.deepEqual(value, Uint8Array.of(1, 0, 2, 0))),
  ]);
  await writer.close();
  assert.equal((await (await speech(operator.token, "turn-1", "call-b")).json()).code, "request_duplicate");

  mock.timers.setTime(Date.UTC(2026, 10, 30));
  assert.equal((await speech(admin.token, "turn-2", "call-a")).ok, true);
  assert.equal((await speech(operator.token, "turn-3", "call-b")).ok, true);
  assert.deepEqual(models, ["drama-3", "drama-3", "s2.1-pro"]);

  const account = await t.fetch("/v1/account", { headers: { Authorization: `Bearer ${operator.token}` } });
  const balance = await account.json();
  assert.equal(balance.remainingBytes, 599_985);
  assert.equal(balance.resetAt, "2026-12-15T00:00:00.000Z");
  await t.run(async (ctx) => {
    const usage = await ctx.db.query("voiceUsage").first();
    await ctx.db.patch(usage!._id, { usedBytes: 599_996 });
  });
  const exhausted = await speech(operator.token, "turn-4", "call-b");
  assert.equal((await exhausted.json()).code, "voice_limit_reached");
  assert.equal(models.length, 3);

  await t.run(async (ctx) => {
    const usage = await ctx.db.query("voiceUsage").first();
    await ctx.db.patch(usage!._id, { usedBytes: 15 });
  });
  mock.timers.setTime(Date.UTC(2026, 11, 1, 8));
  assert.equal((await speech(admin.token, "turn-5", "call-a")).ok, true);
  assert.equal(models.at(-1), "s2.1-pro");
});
