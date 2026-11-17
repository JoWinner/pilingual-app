import type { AuthConfig } from "convex/server";

const issuer = process.env.CLERK_JWT_ISSUER_DOMAIN?.replace(/\/$/, "");

export default {
  providers: issuer ? [{
    type: "customJwt",
    issuer,
    jwks: `${issuer}/.well-known/jwks.json`,
    applicationID: "pilingual",
    algorithm: "RS256",
  }] : [],
} satisfies AuthConfig;
