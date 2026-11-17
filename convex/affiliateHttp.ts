import type { HttpRouter } from "convex/server";
import { internal } from "./_generated/api";
import { httpAction, type ActionCtx } from "./_generated/server";
import { affiliateCode, portalOrigin } from "./affiliatePolicy";
import { readJson } from "./requestBody";

const prefix = "/v1/affiliates/";
const alternativeWords = [
  "BRIDGE", "CEDAR", "COVE", "DAWN", "FIELD", "GROVE", "HARBOR", "LAKE",
  "MEADOW", "NORTH", "PINE", "QUARTZ", "RIDGE", "SHORE", "STONE", "WAVE",
];

const statuses = {
  invalid_request: 400,
  forbidden: 403,
  rate_limited: 429,
  service_unavailable: 503,
};

type Body = Record<string, unknown>;
type Handler = (ctx: ActionCtx, body: Body, request: Request) => Promise<Response>;

function reply(body: object, status = 200) {
  return Response.json(body, { status });
}

function problem(error: keyof typeof statuses) {
  const response = reply({ error }, statuses[error]);
  if (error === "rate_limited") response.headers.set("Retry-After", "60");
  return response;
}

function finish(response: Response, origin: string | null) {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("Vary", "Origin");
  headers.set("X-Content-Type-Options", "nosniff");
  if (origin) headers.set("Access-Control-Allow-Origin", origin);
  return new Response(response.body, { status: response.status, headers });
}

function endpoint(handler: Handler) {
  return httpAction(async (ctx, request) => {
    const origin = portalOrigin();
    if (!origin || request.headers.get("Origin") !== origin) return finish(problem("forbidden"), null);
    try {
      const contentType = request.headers.get("Content-Type") ?? "";
      const body = /^application\/json(?:;|$)/i.test(contentType) ? await readJson(request, 8_192) : null;
      const response = body ? await handler(ctx, body, request) : problem("invalid_request");
      return finish(response, origin);
    } catch {
      return finish(problem("service_unavailable"), origin);
    }
  });
}

const availability = endpoint(async (ctx, body) => {
  const code = affiliateCode(body.code);
  if (!code) return problem("invalid_request");
  const randomByte = crypto.getRandomValues(new Uint8Array(1))[0];
  const alternative = `${code.slice(0, 56)}-${alternativeWords[randomByte % alternativeWords.length]}`;
  const result = await ctx.runMutation(internal.affiliateState.availability, { code, alternative });
  return result ? reply(result) : problem("rate_limited");
});

const options = httpAction(async (_ctx, request) => {
  const origin = portalOrigin();
  if (!origin || request.headers.get("Origin") !== origin) return finish(problem("forbidden"), null);
  return finish(new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Max-Age": "600",
    },
  }), origin);
});

export function registerAffiliateRoutes(router: HttpRouter) {
  const path = prefix + "availability";
  router.route({ path, method: "POST", handler: availability });
  router.route({ path, method: "OPTIONS", handler: options });
}