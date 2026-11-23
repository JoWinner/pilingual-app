import { config } from "../portal-config.js";
import { ClerkRequestError, convexCall, loadClerk, mountSignIn } from "../clerk.js";
import { button, date, dropdown, element, feedback, field, focusHeading, formValues, metrics, money, offering, select, setEnvironment, table } from "../portal.js";

const agreementVersion = "pilingual-affiliate-2026-11-17";
const invitationKey = "pilingual-affiliate-invitation";
const view = select("#affiliate-view");
const messages = {
  affiliate_access_required: "This referral code is unavailable for this account.",
  affiliate_link_unavailable: "This code could not be linked. Use the verified email address on the affiliate account, or contact Pilingual support.",
  affiliate_already_registered: "You already have a referral code. Open your earnings to find it.",
  code_unavailable: "That code is unavailable. Choose a different code.",
  identity_service_unavailable: "Pilingual could not check your email verification. Try again.",
  invalid_link: "This invitation has expired, was used, or belongs to a different email address.",
  invalid_request: "Check the information you entered and try again.",
  rate_limited: "Too many attempts. Wait a little before trying again.",
  service_unavailable: "The affiliate service is temporarily unavailable. Try again shortly.",
  sign_in_required: "Your sign-in could not be confirmed. Sign out and sign in again.",
  verified_email_required: "Verify your primary email address in Clerk before continuing.",
};
const codeAttributes = {
  name: "code", type: "text", required: true, pattern: "[A-Za-z0-9][A-Za-z0-9_\\-]{0,62}",
  maxlength: "63", autocomplete: "off", autocapitalize: "characters", spellcheck: "false",
};

let clerk;
let accounts = [];
let activeCode;
let unmountSignIn;
let currentView = 0;
let invitationToken;
let watchingSession = false;

function setView(mode, heading, content, focus = true) {
  unmountSignIn?.();
  unmountSignIn = undefined;
  currentView++;
  view.dataset.view = mode;
  view.replaceChildren(element("div", { class: "stack" }, element("h2", {}, heading), content));
  if (focus) focusHeading(view);
  return currentView;
}

function say(node, message, isError = false) {
  node.classList.toggle("error", isError);
  node.textContent = message;
}

function errorMessage(error) {
  return messages[error.code] ?? messages.service_unavailable;
}

function submitForm(fields, label, action) {
  const status = feedback();
  const submit = element("button", { class: "button", type: "submit" }, label);
  const form = element("form", { class: "stack" }, fields, submit, status);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    say(status, "Working…");
    try {
      await action(formValues(form));
    } catch (error) {
      say(status, errorMessage(error), true);
    } finally {
      submit.disabled = false;
    }
  });
  return form;
}

function agreement() {
  return element("div", { class: "stack" },
    element("a", { class: "text-button", href: "/legal/affiliate-agreement.html", target: "_blank", rel: "noopener noreferrer" }, "Read the affiliate agreement (opens in a new tab)"),
    element("label", { class: "check" }, element("input", { name: "accepted", type: "checkbox", required: true }),
      "I accept the affiliate agreement."));
}

function setupActions(label, action) {
  return element("div", { class: "actions" }, button(label, action, "text-button"),
    button("Sign out", signOut, "text-button"));
}

async function signOut() {
  setView("signin", "Signing out", feedback("Ending your session…"));
  try {
    await clerk.signOut({ redirectUrl: "/affiliates/" });
    accounts = [];
    activeCode = undefined;
    showSignIn();
  } catch {
    await signedIn("Sign-out could not be confirmed. Try again.");
  }
}

function showSignIn(focus = true) {
  const mount = element("div");
  setView("signin", "Affiliate account", [
    element("p", {}, "Use your account to create a referral code or check your earnings."),
    mount,
  ], focus);
  unmountSignIn = mountSignIn(clerk, mount, "/affiliates/");
}

async function availability(code) {
  try {
    const response = await fetch(new URL("/v1/affiliates/availability", config.convexSiteUrl), {
      method: "POST", cache: "no-store", credentials: "omit",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }),
    });
    const result = await response.json();
    if (!response.ok) throw new ClerkRequestError(result.error);
    return result;
  } catch (error) {
    throw new Error(errorMessage(error));
  }
}

function showSignup(focus = true, notice) {
  const codeField = field("Referral code", codeAttributes);
  const input = select("input", codeField);
  const status = feedback();
  const suggestion = button("", () => {
    input.value = suggestion.dataset.code;
    suggestion.hidden = true;
    say(status, "Suggestion selected. Submit to claim it.");
    input.focus();
  }, "text-button", { hidden: true });
  input.addEventListener("input", () => {
    suggestion.hidden = true;
    say(status, "");
  });
  const check = button("Check code", async () => {
    if (!input.reportValidity()) return;
    const submitted = input.value;
    check.disabled = true;
    suggestion.hidden = true;
    try {
      const result = await availability(submitted);
      if (input.value !== submitted) return;
      say(status, result.available ? "This code is available." : "This code is unavailable.", !result.available);
      if (result.alternative) {
        suggestion.textContent = "Use " + result.alternative;
        suggestion.dataset.code = result.alternative;
        suggestion.hidden = false;
      }
    } catch (error) {
      say(status, error.message, true);
    } finally {
      check.disabled = false;
    }
  }, "button subtle");

  const form = submitForm([
    field("Name", { name: "name", maxlength: "100", autocomplete: "name", required: true }),
    element("div", { class: "inline" }, codeField, check),
    element("p", { class: "muted" }, "Use letters, numbers, hyphens, or underscores. Codes are case-insensitive."),
    status, suggestion, agreement(),
  ], "Create referral code", async ({ code, name }) => {
    const registered = await convexCall(clerk, "action", "affiliateAuth:register", { code, name, agreementVersion });
    await signedIn("Your referral code is ready to share.", registered);
  });
  setView("signup", "Create your referral code", [
    notice ? feedback(notice, true) : null, form, setupActions("Link an existing code", showLinkExisting),
  ], focus);
}

function showLinkExisting() {
  const form = submitForm([
    element("p", {}, "Use the same verified email address associated with your affiliate code."),
    field("Referral code", codeAttributes),
  ], "Link code", async ({ code }) => {
    const linked = await convexCall(clerk, "action", "affiliateAuth:linkExisting", { code });
    await signedIn("Your referral code is linked.", linked);
  });
  setView("link", "Link an existing code", [form,
    setupActions(accounts.length ? "Back to earnings" : "Create a code", () => {
      if (accounts.length) void showEarnings(activeCode ?? accounts[0].code);
      else showSignup();
    }),
  ]);
}

function clearInvitation() {
  invitationToken = undefined;
  try { sessionStorage.removeItem(invitationKey); } catch {}
}

function showInvitation(focus, notice) {
  const form = submitForm([
    element("p", {}, "Sign in with the verified email address that received the invitation, then accept the affiliate agreement."),
    agreement(),
  ], "Accept invitation", async () => {
    const linked = await convexCall(clerk, "action", "affiliateAuth:acceptInvitation", {
      token: invitationToken, agreementVersion,
    });
    clearInvitation();
    await signedIn("Your referral code is linked.", linked);
  });
  setView("invite", "Accept an affiliate invitation", [notice ? feedback(notice, true) : null, form,
    setupActions("Dismiss invitation", () => {
      clearInvitation();
      void signedIn();
    }),
  ], focus);
}

async function showEarnings(code, notice, focus = true) {
  activeCode = code;
  const activity = element("div", { class: "stack" }, feedback("Loading earnings…"));
  const payoutView = element("div", { class: "stack" }, feedback("Loading payouts…"));
  const totals = element("div", {}, metrics([
    ["Available", "—"], ["Held", "—"], ["Paid", "—"], ["Earned", "—"], ["Adjustments", "—"],
  ]));
  const active = accounts.find((account) => account.code === code);
  const chooser = accounts.length > 1 ? dropdown("Referral code", "affiliate", accounts.map(({ code }) => [code, code]), code) : null;
  chooser?.addEventListener("change", (event) => void showEarnings(event.target.value));
  const revision = setView("earnings", "Your earnings", [
    notice ? feedback(notice) : null,
    chooser ?? element("p", { class: "pill referral-code" }, code),
    active?.enabled === false ? element("p", { class: "muted" }, "This code is disabled for new referrals.") : null,
    setupActions("Link another code", showLinkExisting), totals,
    element("h3", {}, "Commission activity"), activity, element("h3", {}, "Payout history"), payoutView,
  ], focus);

  const entries = [];
  async function load(cursor = null) {
    try {
      const result = await convexCall(clerk, "query", "affiliateState:earnings", {
        code, paginationOpts: { cursor, numItems: 20 },
      });
      if (revision !== currentView) return;
      if (!result.ready) {
        activity.replaceChildren(feedback("Earnings are being reconciled. Check back shortly."));
        payoutView.replaceChildren(feedback("Payout history will be available when reconciliation finishes."));
        return;
      }
      const summary = result.summary;
      totals.replaceChildren(metrics([
        ["Available", money(summary.available)], ["Held", money(summary.held)], ["Paid", money(summary.paid)],
        ["Earned", money(summary.earned)], ["Adjustments", money(summary.adjustments)],
      ]));
      entries.push(...result.entries);
      activity.replaceChildren(table("Commission activity", ["Date", "Payment type", "Earned", "Held", "Reversed", "Adjustment", "Paid"],
        entries.map((entry) => [date(entry.date), offering(entry.offering), money(entry.earned), money(entry.held), money(entry.reversed), money(entry.adjustment), money(entry.paid)]),
        "No eligible payments yet."));
      if (!result.isDone) {
        const more = button("Load more commissions", async () => {
          more.disabled = true;
          await load(result.continueCursor);
          select(".data-table", activity)?.focus();
        }, "button subtle");
        activity.append(more);
      }
      payoutView.replaceChildren(table("Payout history", ["Date", "Amount"], result.payouts.map((payout) => [date(payout.date), money(payout.amount)]), "No completed payouts yet."));
    } catch (error) {
      if (revision !== currentView) return;
      if (!entries.length) payoutView.replaceChildren(feedback("Payout history could not be loaded."));
      activity.replaceChildren(feedback(errorMessage(error), true),
        button("Retry", () => load(cursor), "button subtle"));
    }
  }
  await load();
}

async function signedIn(notice, code, focus = true) {
  const revision = currentView;
  try {
    const profile = await convexCall(clerk, "query", "affiliateState:profile");
    if (revision !== currentView) return;
    accounts = profile.accounts;
    if (invitationToken) showInvitation(focus, notice);
    else if (!accounts.length) showSignup(focus, notice);
    else await showEarnings(code ?? accounts[0].code, notice, focus);
  } catch (error) {
    if (revision !== currentView) return;
    setView("error", "Affiliate account", [feedback(errorMessage(error), true),
      setupActions("Retry", () => void signedIn()),
    ], focus);
  }
}

async function initialize() {
  setEnvironment();
  if (!config.convexUrl || !config.convexSiteUrl || !config.clerkPublishableKey) {
    setView("unavailable", "Affiliate portal", feedback("The affiliate portal is unavailable in this environment.", true), false);
    return;
  }

  const link = new URLSearchParams(location.hash.slice(1));
  const token = link.get("token");
  if (token) {
    if (/^[a-f0-9]{64}$/.test(token) && ["invite", "signup"].includes(link.get("purpose"))) {
      invitationToken = token;
      try { sessionStorage.setItem(invitationKey, token); } catch {}
    } else clearInvitation();
    history.replaceState(null, "", location.pathname + location.search);
  } else {
    try { invitationToken = sessionStorage.getItem(invitationKey) ?? undefined; } catch {}
  }
  try {
    clerk = await loadClerk();
    if (!watchingSession) {
      watchingSession = true;
      let sessionId = clerk.session?.id ?? null;
      clerk.addListener?.(({ session }) => {
        if (session === undefined) return;
        const nextSession = session?.id ?? null;
        if (nextSession === sessionId) return;
        sessionId = nextSession;
        accounts = [];
        activeCode = undefined;
        if (session) {
          setView("loading", "Affiliate account", feedback("Loading your account…"));
          void signedIn();
        } else {
          showSignIn();
        }
      }, { skipInitialEmit: true });
    }
    if (clerk.session) await signedIn(undefined, undefined, false);
    else showSignIn(false);
  } catch {
    setView("unavailable", "Affiliate portal", [
      feedback("Pilingual could not open sign-in.", true), button("Retry", initialize),
    ], false);
  }
}

window.addEventListener("hashchange", () => {
  const token = new URLSearchParams(location.hash.slice(1)).get("token");
  if (token) void initialize();
});

void initialize();
