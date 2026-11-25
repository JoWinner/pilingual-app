import { config } from "../portal-config.js";
import { convexCall, loadClerk, mountSignIn } from "../clerk.js";
import { button, element, feedback, field, formValues, money, select, setEnvironment } from "../portal.js";

const view = select("#desktop-view");
const signOut = select("#desktop-signout");
const url = new URL(location.href);
const requestId = url.searchParams.get("request");
const invitationKey = "pilingual-company-invite";
const invite = new URLSearchParams(url.hash.slice(1)).get("invite");
if (invite && /^[a-f0-9]{48}$/.test(invite)) {
  sessionStorage.setItem(invitationKey, invite);
  history.replaceState(null, "", url.pathname + url.search);
}
const messages = {
  desktop_request_expired: "This request expired. Start again in the Windows app.",
  desktop_request_unavailable: "This request belongs to another sign-in. Start a new request in the Windows app.",
  company_access_required: "This account does not have access to that company.",
  license_expired: "That company license has expired.",
  invalid_invitation: "This invitation is unavailable. Ask your company administrator for a new link.",
  invalid_partner_code: "That affiliate code is unavailable. Check the code and try again.",
  checkout_unavailable: "This checkout has closed. Check its status or start again in the Windows app.",
  realtime_checkout_unavailable: "Checkout for live translation is temporarily unavailable. Try again later.",
  realtime_checkout_required: "Refresh this page to see the current company plan.",
  realtime_update_required: "Update Pilingual on this PC before buying the live translation plan.",
  billing_terms_required: "Refresh this page and accept the current billing terms to continue.",
  checkout_conflict: "The checkout details changed. Start a new request in the Windows app.",
  verified_email_required: "Verify your primary email in your Clerk account to purchase a license.",
};
let clerk;
let unmount;
let version = 0;

function message(error) {
  return messages[error?.code] ?? "Pilingual couldn’t complete the request. Try again.";
}

function actionButton(label, operation) {
  const status = feedback("", true);
  const control = button(label, async () => {
    control.disabled = true;
    status.textContent = "";
    try {
      await operation();
    } catch (error) {
      status.textContent = message(error);
    } finally {
      control.disabled = false;
    }
  });
  return element("div", { class: "stack" }, control, status);
}

function purchaseForm(offer) {
  const monthlyPrice = offer ? `${money(offer.monthlyAmount)} USD` : null;
  const pcLabel = offer?.deviceLimit === 1 ? "PC" : "PCs";
  const plan = offer
    ? `The company plan costs ${monthlyPrice} per month and includes ${offer.minutes} minutes of two-way live translation. Your company shares that allowance across ${offer.deviceLimit} registered Windows ${pcLabel}. Unused minutes expire at the end of each billing period.`
    : "The company license costs $450 per year and includes the first month of managed voice. Voice is $39 per month starting in month two. A valid affiliate code takes 10% off your first payment.";
  const acceptance = offer
    ? `I accept the Terms and Conditions and authorize ${monthlyPrice} in recurring monthly payments until I cancel.`
    : "I accept the Terms and Conditions and authorize the $450 annual license renewal and $39 monthly voice payments starting in month two, until I cancel the relevant subscription.";
  const submit = element("button", { type: "submit", class: "button" }, "Continue to Stripe");
  const status = feedback("", true);
  const form = element("form", { class: "stack" },
    element("p", {}, plan),
    field("Company name", { name: "companyName", maxlength: "160", required: true }),
    offer ? null : field("Affiliate code (optional)", { name: "partnerCode", maxlength: "63" }),
    element("p", {}, element("a", {
      class: "text-button", href: offer ? "/legal/terms.html#realtime-billing" : "/legal/terms.html#billing",
      target: "_blank", rel: "noopener noreferrer",
    }, "Review billing, cancellation and refund terms (opens in a new tab)")),
    element("label", { class: "check" },
      element("input", { type: "checkbox", name: "acceptTerms", required: true }),
      element("span", {}, acceptance)),
    submit, status);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    submit.disabled = true;
    status.textContent = "";
    try {
      const { companyName, acceptTerms, partnerCode } = formValues(form);
      if (!acceptTerms) {
        status.textContent = "Accept the Terms and Conditions to continue.";
        submit.disabled = false;
        return;
      }
      const checkout = await convexCall(clerk, "action", "desktop:checkout", {
        requestId, companyName,
        ...(offer ? { checkoutOffering: "realtime", billingTermsVersion: offer.termsVersion }
          : partnerCode?.trim() && { partnerCode: partnerCode.trim() }),
      });
      location.assign(checkout);
    } catch (error) {
      status.textContent = message(error);
      submit.disabled = false;
    }
  });
  return form;
}

function requestView(details) {
  const name = details.deviceName;
  if (details.approved) {
    select("#connection-title").textContent = "PC connection approved";
    return element("div", { class: "connection-result", role: "status" },
      element("span", { class: "connection-mark", "aria-hidden": "true" }, "✓"),
      element("p", {}, "Return to the Pilingual app to finish connecting."),
      element("p", { class: "connected-device" }, name),
      element("p", { class: "muted" }, "You can close this browser tab."));
  }
  select("#connection-title").textContent = "Connect your PC";
  if (details.checkoutFailed) return element("p", { role: "status" },
    "Checkout ended. Start another sign-in request in the Windows app to try again.");
  if (details.checkoutPending) return element("div", { class: "stack" },
    element("p", {}, "Pilingual is waiting for payment confirmation. You can return to the Windows app after payment."),
    actionButton("Resume checkout", async () => {
      location.assign(await convexCall(clerk, "action", "desktop:resumeCheckout", { requestId }));
    }), button("Check payment status", () => render(), "button subtle"));

  const active = details.companies.filter((company) => company.active);
  if (!active.length) {
    if (details.realtimeUpdateRequired) return element("p", { role: "status" }, messages.realtime_update_required);
    if (details.checkoutAvailable === false) return element("p", { role: "status" },
      "New subscriptions are temporarily unavailable. If your company already has an account, ask its administrator for an invitation.");
    return element("div", { class: "stack" },
      element("p", {}, `To license ${name}, buy a company license or accept an invitation from your company administrator.`),
      purchaseForm(details.realtimeOffer));
  }

  return element("div", { class: "stack" },
    element("p", {}, `Connect ${name} to your company. Approve only the PC where you started this request.`),
    active.map((company) => actionButton(`Connect to ${company.name}`, async () => {
      await convexCall(clerk, "mutation", "desktop:approve", { requestId, companyId: company.id });
      await render();
    })));
}

async function render() {
  const current = ++version;
  select("#connection-title").textContent = "Connect your PC";
  unmount?.();
  unmount = undefined;
  signOut.hidden = !clerk.session;
  if (!clerk.session) {
    const mount = element("div");
    view.replaceChildren(mount);
    unmount = mountSignIn(clerk, mount, location.pathname + location.search);
    return;
  }
  const token = sessionStorage.getItem(invitationKey);
  if (token) {
    view.replaceChildren(element("p", {}, "Accept this invitation to join your company."),
      actionButton("Accept company invitation", async () => {
        const companyName = await convexCall(clerk, "mutation", "desktop:acceptInvite", { token });
        sessionStorage.removeItem(invitationKey);
        if (requestId) await render();
        else view.replaceChildren(element("p", { role: "status" },
          `You joined ${companyName}. Open Pilingual on your Windows PC and choose Sign in.`));
      }));
    return;
  }
  if (!requestId) {
    view.replaceChildren(element("p", {}, "Open Pilingual on the PC you want to register and choose Sign in."));
    return;
  }
  view.replaceChildren(element("p", { role: "status" }, "Checking this PC’s registration…"));
  try {
    const details = await convexCall(clerk, "query", "desktop:status", { requestId });
    if (current === version) view.replaceChildren(requestView(details));
  } catch (error) {
    if (current === version) view.replaceChildren(feedback(message(error), true),
      button("Try again", () => render(), "button subtle"));
  }
}

setEnvironment(config.environment);
signOut.addEventListener("click", async () => {
  await clerk.signOut();
});
try {
  clerk = await loadClerk();
  let sessionId = clerk.session?.id;
  clerk.addListener(({ session }) => {
    if (sessionId === session?.id) return;
    sessionId = session?.id;
    void render();
  });
  await render();
} catch {
  view.replaceChildren(feedback("Sign-in is unavailable in this environment.", true));
}
