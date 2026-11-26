import { httpRouter } from "convex/server";
import { internal } from "./_generated/api";
import { httpAction, type ActionCtx } from "./_generated/server";
import { registerBillingRoutes } from "./billingHttp";
import { registerAffiliateRoutes } from "./affiliateHttp";
import { portalOrigin } from "./affiliatePolicy";
import { AGREEMENT_VERSION, bearerHash, hashCredential, newCredential } from "./credentials";
import { createProviderVoice, deleteProviderVoice, refreshProviderVoice, standardVoice, streamSpeech } from "./fish";
import { readJson } from "./requestBody";
import { json, problem } from "./responses";
import { MAX_SPEECH_BYTES, realtimeRelaySecret } from "./voicePolicy";

const http = httpRouter();
const MAX_RECORDING_BYTES = 10 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 4 * Math.ceil(MAX_RECORDING_BYTES / 3) + 4096;

function textField(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text && text.length <= max ? text : null;
}

function identifier(value: unknown, pattern = /^[A-Za-z0-9_-]{1,128}$/): string | null {
  return typeof value === "string" && pattern.test(value) ? value : null;
}

function endpoint(handler: (ctx: ActionCtx, request: Request) => Promise<Response>) {
  return httpAction(async (ctx, request): Promise<Response> => {
    try {
      return await handler(ctx, request);
    } catch {
      return problem("service_unavailable");
    }
  });
}

async function account(ctx: ActionCtx, tokenHash: string): Promise<Response> {
  const result = await ctx.runQuery(internal.accounts.getAccount, { tokenHash, now: Date.now() });
  return result ? json(result) : problem("device_revoked");
}

http.route({ path: "/v1/activate", method: "POST", handler: endpoint(async (ctx, request) => {
  const body = await readJson(request);
  const code = textField(body?.code, 128);
  const deviceName = textField(body?.deviceName, 100);
  const agreementVersion = textField(body?.agreementVersion, 100);
  const installationId = identifier(body?.installationId, /^[A-Za-z0-9_-]{32,128}$/);
  if (!code || !deviceName || (body?.installationId !== undefined && !installationId)) return problem("invalid_request");
  if (!agreementVersion) return problem("agreement_required");

  // A private installation nonce lets the desktop recover a lost activation response.
  const token = installationId
    ? await hashCredential("pilingual-device-v1\n" + JSON.stringify([code, installationId]))
    : newCredential();
  const [codeHash, tokenHash] = await Promise.all([hashCredential(code), hashCredential(token)]);
  const result = await ctx.runMutation(internal.accounts.activate, { codeHash, tokenHash, deviceName, agreementVersion });
  return result.ok ? json({ token, ...result.value }) : problem(result.code);
}) });

const desktopNonce = /^[A-Za-z0-9_-]{43,128}$/;

http.route({ path: "/v1/desktop/start", method: "POST", handler: endpoint(async (ctx, request) => {
  const body = await readJson(request, 4096);
  const installationId = identifier(body?.installationId, desktopNonce);
  const claimSecret = identifier(body?.claimSecret, desktopNonce);
  const deviceName = textField(body?.deviceName, 100);
  const supportsRealtime = body?.supportsRealtime;
  if (!installationId || !claimSecret || !deviceName || /[\x00-\x1f\x7f]/.test(deviceName) ||
    (supportsRealtime !== undefined && supportsRealtime !== true)) return problem("invalid_request");
  if (body?.agreementVersion !== AGREEMENT_VERSION) return problem("agreement_required");
  const origin = portalOrigin();
  if (!origin || !process.env.CLERK_JWT_ISSUER_DOMAIN) return problem("service_unavailable");
  const result = await ctx.runMutation(internal.desktop.start, {
    claimHash: await hashCredential(claimSecret), installationHash: await hashCredential(installationId),
    deviceName, agreementVersion: AGREEMENT_VERSION, supportsRealtime,
  });
  if (!result) return problem("desktop_request_rate_limited");
  if (result.expiresAt <= Date.now()) return problem("desktop_request_expired");
  const url = new URL("/desktop/", origin);
  url.searchParams.set("request", result.requestId);
  return json({ ...result, url: url.href });
}) });

http.route({ path: "/v1/desktop/claim", method: "POST", handler: endpoint(async (ctx, request) => {
  const body = await readJson(request, 4096);
  const requestId = identifier(body?.requestId);
  const claimSecret = identifier(body?.claimSecret, desktopNonce);
  if (!requestId || !claimSecret) return problem("invalid_request");
  const token = await hashCredential("pilingual-clerk-device:" + JSON.stringify([requestId, claimSecret]));
  const result = await ctx.runMutation(internal.desktop.claim, {
    requestId, claimHash: await hashCredential(claimSecret), tokenHash: await hashCredential(token),
  });
  if (typeof result === "string") return problem(result);
  return json(result ? { token, account: result } : null);
}) });

http.route({ path: "/v1/account", method: "GET", handler: endpoint(async (ctx, request) => {
  const tokenHash = await bearerHash(request);
  return tokenHash ? account(ctx, tokenHash) : problem("device_revoked");
}) });

http.route({ path: "/v1/devices/code", method: "POST", handler: endpoint(async (ctx, request) => {
  const tokenHash = await bearerHash(request);
  if (!tokenHash) return problem("device_revoked");
  const invitation = newCredential(24);
  const status = await ctx.runMutation(internal.desktop.issueInvite, { tokenHash, inviteHash: await hashCredential(invitation) });
  if (status === null) {
    const origin = portalOrigin();
    if (!origin) return problem("service_unavailable");
    const url = new URL("/desktop/", origin);
    url.hash = new URLSearchParams({ invite: invitation }).toString();
    return json({ code: url.href });
  }
  if (status !== "legacy") return problem(status);
  const code = newCredential(16);
  const result = await ctx.runMutation(internal.accounts.rotateOperatorCode, { tokenHash, codeHash: await hashCredential(code) });
  return result.ok ? json({ code }) : problem(result.code);
}) });

http.route({ path: "/v1/devices/revoke", method: "POST", handler: endpoint(async (ctx, request) => {
  const tokenHash = await bearerHash(request);
  if (!tokenHash) return problem("device_revoked");
  const id = identifier((await readJson(request))?.id);
  if (!id) return problem("invalid_request");
  const result = await ctx.runMutation(internal.accounts.revokeDevice, { tokenHash, deviceId: id });
  return result.ok ? json(result.value.account) : problem(result.code);
}) });

const previewLines = new Map([
  ["en", "Hello, how can I help you today?"], ["zh", "您好，今天有什么可以帮您？"],
  ["ar", "مرحبًا، كيف يمكنني مساعدتك اليوم؟"], ["de", "Guten Tag, wie kann ich Ihnen helfen?"],
  ["ja", "こんにちは。どのようなご用件でしょうか？"], ["pt", "Olá, como posso ajudar você hoje?"],
  ["ru", "Здравствуйте, чем я могу вам помочь?"],
]);

async function speech(ctx: ActionCtx, request: Request, preview: boolean): Promise<Response> {
  const tokenHash = await bearerHash(request);
  if (!tokenHash) return problem("device_revoked");
  const body = await readJson(request);
  const requestId = identifier(body?.requestId);
  const callId = identifier(body?.callId);
  const voiceId = identifier(body?.voiceId);
  const language = identifier(body?.language, /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/)?.toLowerCase();
  const text = preview ? previewLines.get(language?.split("-")[0] ?? "") : body?.text;
  if (!requestId || !callId || !voiceId || !language || typeof text !== "string" || !text.trim()) {
    return problem("invalid_request");
  }
  const byteCount = new TextEncoder().encode(text).byteLength;
  if (byteCount > MAX_SPEECH_BYTES) return problem("invalid_request");
  const key = process.env.FISH_API_KEY?.trim();
  if (!key) return problem("voice_unavailable");
  const result = await ctx.runMutation(internal.speech.reserve, {
    tokenHash, requestId, callId, voiceId, byteCount, preview,
    standardVoiceId: voiceId === "standard" ? standardVoice(language) : null,
  });
  if (!result.ok) return problem(result.code);

  // Once forwarded, an interrupted or rejected synthesis can have been billed upstream.
  const stream = await streamSpeech({ key, text, language, ...result.value }).catch((error: unknown) => {
    console.warn("Fish Audio request failed", error instanceof Error ? error.name : "UnknownError");
    return null;
  });
  if (!stream) {
    await ctx.runMutation(internal.speech.recordProviderFailure, { tokenHash }).catch(() => undefined);
    return problem("voice_unavailable");
  }
  return new Response(stream, {
    headers: { "Content-Type": "audio/pcm", "Cache-Control": "no-store" },
  });
}

http.route({ path: "/v1/speech", method: "POST", handler: endpoint((ctx, request) => speech(ctx, request, false)) });
http.route({ path: "/v1/speech/preview", method: "POST", handler: endpoint((ctx, request) => speech(ctx, request, true)) });

async function matchesRelaySecret(configured: string | null, suppliedHash: string) {
  if (!configured) return false;
  const expectedHash = await hashCredential(configured);
  let different = 0;
  for (let index = 0; index < expectedHash.length; index++) {
    different |= expectedHash.charCodeAt(index) ^ suppliedHash.charCodeAt(index);
  }
  return different === 0;
}

http.route({ path: "/v1/realtime/lease", method: "POST", handler: endpoint(async (ctx, request) => {
  const presented = request.headers.get("X-Pilingual-Relay-Key");
  if (!presented || presented.length < 32 || presented.length > 128) return problem("forbidden");
  const suppliedHash = await hashCredential(presented);
  const [paidMatch, demoMatch] = await Promise.all([
    matchesRelaySecret(realtimeRelaySecret(), suppliedHash),
    matchesRelaySecret(realtimeRelaySecret(true), suppliedHash),
  ]);
  if (paidMatch === demoMatch) return problem("forbidden");
  const demo = demoMatch ? true : undefined;
  const tokenHash = await bearerHash(request);
  if (!tokenHash) return problem("device_revoked");
  const body = await readJson(request, 2048);
  const callId = identifier(body?.callId);
  if (body?.operation === "release" && callId) {
    const released = await ctx.runMutation(internal.realtime.release, { tokenHash, callId, demo });
    return released ? json({}) : problem("forbidden");
  }
  const voiceId = identifier(body?.voiceId);
  const localLanguage = identifier(body?.localLanguage);
  const callerLanguage = identifier(body?.callerLanguage);
  const sequence = body?.sequence;
  if (!callId || !voiceId || !localLanguage || !callerLanguage || typeof sequence !== "number") {
    return problem("invalid_request");
  }
  const result = await ctx.runMutation(internal.realtime.lease, {
    tokenHash, callId, voiceId, localLanguage, callerLanguage, sequence, demo,
  });
  if (result.ok) return json(result.value);
  return json({ code: result.code }, result.code === "live_limit_reached" ? 429 :
    result.code === "device_revoked" ? 401 : result.code === "invalid_request" ? 400 : 403);
}) });

const sampleMime = new Map([
  ["wav", "audio/wav"], ["mp3", "audio/mpeg"], ["m4a", "audio/mp4"], ["flac", "audio/flac"],
]);

http.route({ path: "/v1/voices", method: "POST", handler: endpoint(async (ctx, request) => {
  const tokenHash = await bearerHash(request);
  if (!tokenHash) return problem("device_revoked");
  if (Number(request.headers.get("Content-Length")) > MAX_UPLOAD_BYTES) return problem("recording_too_large");
  const body = await readJson(request, MAX_UPLOAD_BYTES);
  const name = textField(body?.name, 80);
  const filename = textField(body?.filename, 255);
  const extension = filename?.split(".").pop()?.toLowerCase();
  const mime = extension ? sampleMime.get(extension) : undefined;
  const encoded = body?.audioBase64;
  if (!name || !extension || !mime || !textField(body?.contentType, 128) || body?.consent !== true ||
      typeof encoded !== "string" || !encoded || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    return problem("invalid_request");
  }
  const padding = encoded.endsWith("==") ? 2 : Number(encoded.endsWith("="));
  if (encoded.length / 4 * 3 - padding > MAX_RECORDING_BYTES) return problem("recording_too_large");
  const key = process.env.FISH_API_KEY?.trim();
  if (!key) return problem("voice_unavailable");

  const result = await ctx.runMutation(internal.clones.beginCreate, { tokenHash, name, consent: true });
  if (!result.ok) return problem(result.code);
  const provider = await (async () => {
    const decoded = atob(encoded);
    const bytes = new Uint8Array(decoded.length);
    for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i);
    return createProviderVoice(key, name, new Blob([bytes], { type: mime }), extension);
  })().catch(() => null);
  await ctx.runMutation(internal.clones.finishCreate, {
    id: result.value.id, ...(provider ?? { status: "failed" as const }),
  });
  return account(ctx, tokenHash);
}) });

http.route({ path: "/v1/voices/refresh", method: "POST", handler: endpoint(async (ctx, request) => {
  const tokenHash = await bearerHash(request);
  if (!tokenHash) return problem("device_revoked");
  const id = identifier((await readJson(request))?.id);
  if (!id) return problem("invalid_request");
  const result = await ctx.runQuery(internal.clones.getForRefresh, { tokenHash, voiceId: id });
  if (!result.ok) return problem(result.code);
  if (result.value.providerId) {
    const key = process.env.FISH_API_KEY?.trim();
    if (!key) return problem("voice_unavailable");
    const status = await refreshProviderVoice(key, result.value.providerId).catch(() => null);
    if (!status) return problem("voice_unavailable");
    await ctx.runMutation(internal.clones.updateStatus, { id: result.value.id, status });
  }
  return account(ctx, tokenHash);
}) });

http.route({ path: "/v1/voices/delete", method: "POST", handler: endpoint(async (ctx, request) => {
  const tokenHash = await bearerHash(request);
  if (!tokenHash) return problem("device_revoked");
  const id = identifier((await readJson(request))?.id);
  if (!id) return problem("invalid_request");
  const result = await ctx.runMutation(internal.clones.beginDelete, { tokenHash, voiceId: id });
  if (!result.ok) return problem(result.code);
  if (result.value.id && result.value.providerId) {
    const key = process.env.FISH_API_KEY?.trim();
    if (!key) return problem("voice_unavailable");
    const deleted = await deleteProviderVoice(key, result.value.providerId).catch(() => false);
    if (!deleted) return problem("voice_unavailable");
    await ctx.runMutation(internal.clones.finishDelete, { id: result.value.id });
  }
  return account(ctx, tokenHash);
}) });

registerBillingRoutes(http);
registerAffiliateRoutes(http);
export default http;
