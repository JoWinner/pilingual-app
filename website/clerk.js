import { config } from "./portal-config.js";

const clerkVersion = "6.43.1";
const uiVersion = "1.42.6";
let loading;

export class ClerkRequestError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function frontendHost(key) {
  const match = /^pk_(test|live)_([A-Za-z0-9_=-]+)$/.exec(key ?? "");
  if (!match || (config.environment === "Production" ? "live" : "test") !== match[1]) {
    throw new ClerkRequestError("identity_unavailable");
  }
  const decoded = atob(match[2].replace(/-/g, "+").replace(/_/g, "/"));
  if (!/^(?:[a-z0-9-]+\.)+[a-z0-9-]+\$$/i.test(decoded)) {
    throw new ClerkRequestError("identity_unavailable");
  }
  return decoded.slice(0, -1);
}

function script(src, key) {
  return new Promise((resolve, reject) => {
    const node = document.createElement("script");
    node.src = src;
    node.crossOrigin = "anonymous";
    if (key) node.dataset.clerkPublishableKey = key;
    node.onload = resolve;
    node.onerror = () => {
      node.remove();
      reject(new ClerkRequestError("identity_unavailable"));
    };
    document.head.append(node);
  });
}

async function initializeClerk() {
  const key = config.clerkPublishableKey;
  const origin = `https://${frontendHost(key)}`;
  if (!window.__internal_ClerkUICtor) {
    await script(`${origin}/npm/@clerk/ui@${uiVersion}/dist/ui.browser.js`);
  }
  if (!window.Clerk) {
    await script(`${origin}/npm/@clerk/clerk-js@${clerkVersion}/dist/clerk.browser.js`, key);
  }
  if (!window.Clerk || !window.__internal_ClerkUICtor) {
    throw new ClerkRequestError("identity_unavailable");
  }
  await window.Clerk.load({ ui: { ClerkUI: window.__internal_ClerkUICtor } });
  return window.Clerk;
}

export function loadClerk() {
  loading ??= initializeClerk().catch((error) => {
    loading = undefined;
    throw error;
  });
  return loading;
}

export function mountSignIn(clerk, container, returnUrl) {
  const target = new URL(returnUrl, location.origin);
  if (target.origin !== location.origin) throw new Error("Sign-in must return to Pilingual.");
  clerk.mountSignIn(container, {
    routing: "hash",
    forceRedirectUrl: target.href,
    signUpForceRedirectUrl: target.href,
    appearance: {
      variables: {
        colorPrimary: "#1947b4", colorBackground: "#fffaf1", colorText: "#1b2233",
        colorInputBackground: "#fffdf8", colorInputText: "#1b2233",
        borderRadius: "11px", fontFamily: '"Segoe UI", Arial, sans-serif',
      },
      elements: {
        rootBox: { width: "100%", maxWidth: "100%" },
        cardBox: { width: "100%", maxWidth: "100%", boxShadow: "none" },
        card: { padding: "24px", boxShadow: "none" },
        headerTitle: { fontSize: "22px", lineHeight: "1.25", fontWeight: 700, letterSpacing: "-.025em" },
        formButtonPrimary: { minHeight: "44px", fontSize: "15px", fontWeight: 650, backgroundImage: "none", boxShadow: "none" },
        socialButtonsBlockButton: { minHeight: "44px" },
        formFieldInput: { minHeight: "44px", fontSize: "15px" },
      },
    },
  });
  return () => clerk.unmountSignIn(container);
}

export async function convexCall(clerk, kind, path, args = {}) {
  const token = await clerk?.session?.getToken();
  if (!token) throw new ClerkRequestError("sign_in_required");
  if (!config.convexUrl) throw new ClerkRequestError("service_unavailable");
  const response = await fetch(new URL(`/api/${kind}`, config.convexUrl), {
    method: "POST", cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ path, args, format: "json" }),
  });
  if (response.status === 401 || response.status === 403) {
    throw new ClerkRequestError("sign_in_required");
  }
  const result = await response.json();
  if (!response.ok || result.status !== "success") {
    throw new ClerkRequestError(typeof result.errorData === "string" ? result.errorData : "service_unavailable");
  }
  return result.value;
}
