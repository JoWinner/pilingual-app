import { cp, mkdir, writeFile } from "node:fs/promises";

const production = process.env.VERCEL_ENV === "production";
const expectedKey = production ? "pk_live_" : "pk_test_";

function publicUrl(name, suffix) {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} for this website environment.`);
  const url = new URL(value);
  if (url.protocol !== "https:" || !url.hostname.endsWith(suffix) ||
      url.pathname !== "/" || url.username || url.password || url.search || url.hash || url.port) {
    throw new Error(`${name} must be a Convex deployment origin.`);
  }
  return url.origin;
}

const convexUrl = publicUrl("PILINGUAL_CONVEX_URL", ".convex.cloud");
const convexSiteUrl = publicUrl("PILINGUAL_CONVEX_SITE_URL", ".convex.site");
if (new URL(convexUrl).hostname.split(".")[0] !== new URL(convexSiteUrl).hostname.split(".")[0]) {
  throw new Error("Use matching Convex deployment URLs.");
}
const clerkPublishableKey = process.env.PILINGUAL_CLERK_PUBLISHABLE_KEY;
if (!clerkPublishableKey?.startsWith(expectedKey)) {
  throw new Error(`Set PILINGUAL_CLERK_PUBLISHABLE_KEY to a ${expectedKey} key for this environment.`);
}

const publicFiles = [
  "admin", "affiliates", "assets", "desktop", "legal", "clerk.js", "film.js",
  "index.html", "portal.css", "portal.js", "site.css",
];
const output = new URL("./dist/", import.meta.url);
await mkdir(output, { recursive: true });
await Promise.all(publicFiles.map((file) => cp(
  new URL(file, import.meta.url), new URL(file, output), { recursive: true },
)));
const config = { environment: production ? "Production" : "Sandbox", convexUrl, convexSiteUrl, clerkPublishableKey };
await writeFile(new URL("portal-config.js", output), `export const config = Object.freeze(${JSON.stringify(config)});\n`);
