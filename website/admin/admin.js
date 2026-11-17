import { config } from "../portal-config.js";
import { button, date, dateTime, dropdown, element, feedback, field, focusHeading, formValues, metrics, money, offering, select, setEnvironment, table } from "../portal.js";
import { ClerkRequestError, convexCall, loadClerk, mountSignIn } from "../clerk.js";

const view = select("#admin-view");
const nav = select("#admin-nav");
const signOut = select("#sign-out");
const dialog = select("#confirm-dialog");
const pageNames = {
  overview: "Overview", companies: "Companies", billing: "Billing", voice: "Voice usage",
  affiliates: "Affiliates", activity: "Activity",
};
const number = new Intl.NumberFormat("en-US");
const usage = (value) => `${number.format(value)} bytes`;
const titleCase = (value) => value ? value.replace(/_/g, " ").replace(/^./, (character) => character.toUpperCase()) : "—";
const statusPill = (value) => value ? element("span", { class: "pill" }, titleCase(value)) : "—";
const currentQuery = () => Object.fromEntries(new URLSearchParams(location.search));
const pageOpts = (cursor = null) => ({ cursor, numItems: 20 });
const nonempty = (record) => Object.fromEntries(Object.entries(record).filter(([, value]) => value != null && value !== ""));

let client;
let ownerSession;
let mfaTimer;
let unmountSignIn;
let environment = config.environment;
let renderVersion = 0;

function gate(message, showAuth = false) {
  renderVersion++;
  ownerSession = undefined;
  clearTimeout(mfaTimer);
  unmountSignIn?.();
  unmountSignIn = undefined;
  if (dialog.open) { dialog.close(); dialog.replaceChildren(); }
  nav.hidden = true;
  signOut.hidden = !showAuth || !client?.session;
  view.removeAttribute("aria-busy");
  const form = element("div", { class: "clerk-sign-in" });
  const actions = showAuth && client?.session
    ? element("div", { class: "actions" },
      button("Check access again", () => checkOwnerSession(), "button subtle"))
    : showAuth ? form : null;
  view.replaceChildren(element("section", { class: "admin-gate" }, element("h1", {}, "Owner sign-in"),
    element("p", {}, "Sign in with your Pilingual owner account and complete multi-factor authentication."),
    message ? feedback(message, true) : null, actions));
  if (actions === form) unmountSignIn = mountSignIn(client, form, `/admin/${location.search}`);
}

function authExpired() {
  gate("Your owner session ended. Sign in again.", Boolean(client));
  focusHeading(view);
}

function safeError(error) {
  if (error instanceof PortalError) {
    const message = error.message;
    if (message.length <= 240 && !message.includes("\n") && !message.includes("[Request ID:")) return message;
  }
  return "Pilingual could not load or save this information. Try again.";
}

class PortalError extends Error {}
const errors = {
  sign_in_required: "Sign in with your Jofolio owner account.",
  service_unavailable: "Pilingual could not load or save this information. Try again.",
  owner_access_required: "Owner access required.",
  owner_mfa_required: "Enter the six-digit code from your authenticator app.",
  search_too_long: "Enter 150 characters or fewer.",
  reason_required: "Enter a reason of at least three characters.",
  invalid_pc_limit: "Enter a PC limit from 1 to 100.",
  pc_limit_below_active_devices: "Revoke an active PC before lowering the limit to that number.",
  company_not_found: "That company could not be found.",
  device_not_found: "That PC could not be found for this company.",
  affiliate_not_found: "That referral code could not be found.",
  invalid_request: "Check the information you entered and try again.",
  affiliate_mail_unavailable: "The affiliate email service is temporarily unavailable.",
};

async function call(kind, path, args = {}) {
  if (!ownerSession || client.session?.id !== ownerSession) {
    authExpired();
    throw new PortalError("Owner sign-in required.");
  }
  try {
    return await convexCall(client, kind, path, nonempty(args));
  } catch (error) {
    if (!(error instanceof ClerkRequestError)) throw error;
    if (error.code === "sign_in_required") authExpired();
    if (error.code === "owner_access_required" || error.code === "owner_mfa_required") {
      ownerDenied(error.code);
      if (error.code !== "owner_mfa_required") focusHeading(view);
    }
    throw new PortalError(errors[error.code] ?? error.code);
  }
}

function ownerDenied(code) {
  if (code !== "owner_mfa_required") {
    gate("Sign in with your Pilingual owner account.", true);
    return;
  }
  gate(undefined, true);
  const sessionId = client.session?.id;
  const otp = field("Authenticator code", {
    name: "code", inputmode: "numeric", autocomplete: "one-time-code", pattern: "[0-9]{6}",
    maxlength: "6", required: true,
  });
  const submit = element("button", { type: "submit", class: "button" }, "Verify code");
  const notice = feedback("", true);
  const form = element("form", { class: "stack" }, otp, submit, notice);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    submit.disabled = true;
    notice.textContent = "";
    try {
      const { status } = await convexCall(client, "mutation", "ownerMfa:verify", { code: formValues(form).code });
      if (client.session?.id !== sessionId) return;
      if (status === "verified") {
        await checkOwnerSession();
        return;
      }
      notice.textContent = {
        invalid_code: "That code is invalid, expired, or already used. Try a new code.",
        rate_limited: "Too many attempts. Wait a few minutes and try again.",
        not_configured: "The authenticator has not been configured for this environment.",
      }[status] ?? "Verification is temporarily unavailable.";
      form.reset();
      otp.querySelector("input").focus();
    } catch (error) {
      if (error instanceof ClerkRequestError && error.code === "sign_in_required") authExpired();
      else notice.textContent = "Pilingual could not verify the code. Try again.";
    } finally {
      submit.disabled = false;
    }
  });
  view.replaceChildren(element("section", { class: "admin-gate" },
    element("h1", {}, "Verify your sign-in"), element("p", {}, errors.owner_mfa_required), form));
  otp.querySelector("input").focus();
}

const query = (path, args) => call("query", path, args);
const mutate = (path, args) => call("mutation", path, args);

function url(params) {
  return `?${new URLSearchParams(nonempty(params))}`;
}

function link(label, params) {
  return element("a", { href: url(params), "data-route": true }, label);
}

function stripe(reference, type) {
  if (!reference) return "—";
  const prefixes = {
    in_: "invoices", ch_: "payments", pi_: "payments", cus_: "customers", sub_: "subscriptions",
    dp_: "disputes", evt_: "events", re_: "payments", cs_: "payments",
  };
  const prefix = Object.keys(prefixes).find((candidate) => reference.startsWith(candidate));
  if (!prefix || !/^[A-Za-z0-9_]+$/.test(reference)) return reference;
  const path = prefixes[prefix];
  const base = `https://dashboard.stripe.com${environment === "Production" ? "" : "/test"}`;
  // Checkout, refunds, and event resources can be found by ID in Stripe search.
  const href = type === "checkouts" || prefix === "cs_" || prefix === "re_" ?
    `${base}/search?query=${encodeURIComponent(reference)}` : `${base}/${path}/${encodeURIComponent(reference)}`;
  return element("a", { href, target: "_blank", rel: "noopener noreferrer", "aria-label": `${reference} in Stripe (opens a new tab)` }, reference);
}

function facts(items) {
  return element("dl", { class: "fact-list" }, items.map(([label, value]) =>
    element("div", {}, element("dt", {}, label), element("dd", {}, value ?? "—"))));
}

function section(title, ...contents) {
  return element("section", { class: "surface stack" }, element("h2", {}, title), contents);
}

function filters(inputs, onSubmit, controls = []) {
  const submit = element("button", { class: "button", type: "submit" }, "Apply filters");
  const form = element("form", { class: "filters" }, inputs, submit, controls);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    onSubmit(formValues(form));
  });
  return form;
}

function search(label, value, name = "search") {
  return field(label, { name, type: "search", maxlength: "150", value });
}

function page(title, ...contents) {
  return element("div", { class: "page-flow" }, element("h1", {}, title), contents);
}

function navigate(params, replace = false) {
  const target = typeof params === "string" ? params : url(params);
  const next = new URL(target, location.href);
  if (next.origin !== location.origin) return;
  if (replace) history.replaceState(null, "", next);
  else history.pushState(null, "", next);
  void render(true);
}

function paged(loader, headers, rowView, title, empty = "No matching records.") {
  const results = element("div", { class: "stack" }, feedback("Loading…"));
  const rows = [];
  async function load(cursor = null) {
    try {
      const result = await loader(pageOpts(cursor));
      if (!results.isConnected) return;
      rows.push(...result.page);
      const rendered = table(title, headers, rows.map(rowView), empty);
      const more = result.isDone ? null : button("Load more", async () => {
        more.disabled = true;
        await load(result.continueCursor);
        select(".data-table", results)?.focus();
      }, "button subtle");
      results.replaceChildren(rendered, more ?? "");
    } catch (error) {
      if (results.isConnected) results.replaceChildren(feedback(safeError(error), true), button("Retry", () => load(cursor), "button subtle"));
    }
  }
  queueMicrotask(() => void load());
  return results;
}

async function overview() {
  const data = await query("admin:overview");
  environment = data.environment;
  setEnvironment(environment);
  const alerts = [
    ["Licenses expiring soon", data.expiringCompanies, { view: "companies", status: "expiring" }],
    ["Failed payments", data.failedPayments, { view: "billing", kind: "events", status: "failed" }],
    ["Pending checkouts", data.pendingCheckouts, { view: "billing", kind: "checkouts", status: "pending" }],
    ["Companies near their voice limit", data.nearVoiceLimit, { view: "voice", nearLimit: "true" }],
    ["Affiliate amounts due", data.settlementReady ? money(data.affiliateDueCents) : "Reconciling", { view: "affiliates" }],
  ];
  const attention = element("ul", { class: "attention" }, alerts.map(([label, count, params]) => {
    const row = link(label, params);
    row.append(element("strong", {}, count));
    return element("li", {}, row);
  }));
  return page("Overview",
    metrics([
      ["Collected payments", link(money(data.collectedCents), { view: "billing", kind: "invoices" })],
      ["Active licenses", link(number.format(data.activeCompanies), { view: "companies", status: "active" })],
    ]),
    data.sampleLimited ? feedback("Some totals cover the latest records because the full dataset exceeds the overview limit.") : null,
    section("What needs attention", attention));
}

function companies(params) {
  const allowed = [["", "All licenses"], ["active", "Active"], ["expiring", "Expiring soon"], ["expired", "Expired"]];
  const status = allowed.find(([value]) => value === params.status)?.[0] ?? "";
  return page("Companies", filters([search("Search company name", params.search), dropdown("License status", "status", allowed, status)],
    (values) => navigate({ view: "companies", ...values })),
    paged((paginationOpts) => query("admin:companies", { paginationOpts, search: params.search, status }),
      ["Company", "Billing contact", "License expires", "Voice through", "PC limit"], (row) => [
        link(row.name, { view: "companies", company: row.id }), row.email, date(row.licenseExpiresAt), date(row.voiceExpiresAt), row.deviceLimit,
      ], "Companies"));
}

function confirmation(title, explanation, label, fields, action, { dangerous = false, closing = true } = {}) {
  const result = feedback();
  const cancel = button("Cancel", () => dialog.close(), "button subtle", { autofocus: true });
  const submit = element("button", { type: "submit", class: `button${dangerous ? " danger" : ""}` }, label);
  const form = element("form", { class: "stack" }, element("h2", { id: "confirm-title" }, title), element("p", {}, explanation),
    fields, result, element("div", { class: "actions" }, cancel, submit));
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    cancel.disabled = true;
    result.classList.remove("error");
    result.textContent = "Saving…";
    try {
      await action(formValues(form), result);
      if (closing) {
        dialog.close();
        await render(true);
      }
    } catch (error) {
      result.classList.add("error");
      result.textContent = safeError(error);
    } finally {
      submit.disabled = false;
      cancel.disabled = false;
    }
  });
  dialog.replaceChildren(form);
  dialog.showModal();
}

const reasonField = () => field("Reason for the audit log", { name: "reason", required: true, minlength: "3", maxlength: "200" });

function recoveryCode(code, expiresAt) {
  dialog.replaceChildren(element("div", { class: "stack" },
    element("h2", { id: "confirm-title" }, "One-time recovery code"),
    element("p", {}, `This code expires ${dateTime(expiresAt)}.`),
    element("output", { class: "feedback" }, code),
    button("Done", async () => { dialog.close(); await render(true); }, "button", { autofocus: true })));
  select("button", dialog).focus();
}

dialog.addEventListener("cancel", (event) => {
  if (select('[type="submit"]:disabled', dialog)) event.preventDefault();
});
dialog.addEventListener("close", () => dialog.replaceChildren());

async function company(companyId) {
  const details = await query("admin:company", { companyId });
  if (!details) return page("Company not found", link("Back to companies", { view: "companies" }));
  const { name, devices, deviceLimit, licenseExpiresAt, voiceStartsAt, voiceExpiresAt, clerkManaged } = details;
  const active = devices.filter((device) => !device.revokedAt).length;
  const editLimit = button("Edit PC limit", () => confirmation("Edit PC limit", `${name} currently allows ${deviceLimit} PCs. ${active} PCs are active.`, "Save PC limit", [
    field("New PC limit", { name: "deviceLimit", type: "number", value: deviceLimit, min: Math.max(active, 1), max: 100, step: 1, required: true }), reasonField(),
  ], ({ deviceLimit, reason }) => mutate("admin:setPcLimit", { companyId, deviceLimit: Number(deviceLimit), reason })), "button subtle");
  function control(device) {
    const revoke = device.revokedAt ? null : button("Revoke", () => confirmation("Revoke this PC", `${device.name} will lose access to ${name} and free one PC slot.`, "Revoke PC", [reasonField()],
      ({ reason }) => mutate("admin:revokePc", { companyId, deviceId: device.id, reason }), { dangerous: true }), "text-button");
    const recovery = device.role === "admin" && !clerkManaged ? button("Issue recovery code", () => confirmation("Replace administrator PC",
      `This revokes ${device.name} for ${name}, cancels previous activation codes and creates a one-time administrator code valid for 24 hours.`,
      "Issue recovery code", [reasonField()], async ({ reason }) => {
        const result = await call("action", "admin:recoverPc", { companyId, deviceId: device.id, reason });
        recoveryCode(result.code, result.expiresAt);
      }, { dangerous: true, closing: false }), "text-button") : null;
    return element("div", { class: "actions" }, revoke, recovery);
  }
  return page(name, link("Back to companies", { view: "companies" }), section("Account details", facts([
    ["Billing contact", details.email], ["License", licenseExpiresAt > Date.now() ? "Active" : "Expired"],
    ["Annual paid through", date(licenseExpiresAt)], ["Voice coverage starts", date(voiceStartsAt)],
    ["Voice paid through", date(voiceExpiresAt)], ["Stripe customer", stripe(details.stripeCustomerId)],
  ])), section("Registered PCs", element("p", {}, `${active} active of ${deviceLimit} allowed`),
    clerkManaged ? element("p", { class: "muted" }, "Revoke a lost PC to free its slot. The user can then sign in with Clerk on the replacement PC.") : null,
    element("div", { class: "actions" }, editLimit),
    table("Registered PCs", ["PC", "Role", "Registered", "Status", "Actions"], devices.map((device) =>
      [device.name, titleCase(device.role), date(device.registeredAt), device.revokedAt ? `Revoked ${date(device.revokedAt)}` : "Active", control(device)]), "No registered PCs.")),
  section("Shared voice usage", facts([
    ["Used", usage(details.usage.usedBytes)], ["Remaining", usage(Math.max(0, details.usage.limitBytes - details.usage.usedBytes))],
    ["Cycle resets", dateTime(details.usage.resetAt)], ["Provider failures · 7 days", details.usage.recentFailures],
  ])), section("Recent invoices", billingTable(details.invoices, "Recent invoices"),
    link("View all company invoices", { view: "billing", kind: "invoices", search: companyId }),
    link("View company activity", { view: "activity", companyId })));
}

function billingRow(row, kind) {
  return [dateTime(row.date), titleCase(row.type), row.companyId ? link(row.companyName ?? "Open company", { view: "companies", company: row.companyId }) : row.companyName,
    statusPill(row.status), money(row.paidCents), money(row.refundedCents), money(row.disputedCents), money(row.commissionCents),
    element("div", { class: "stack" }, stripe(row.reference, kind), row.secondaryReference ? stripe(row.secondaryReference, kind) : null)];
}

const billingHeaders = ["Date", "Record", "Company", "Status", "Paid", "Refunded", "Disputed", "Commission", "Stripe"];
function billingTable(rows, label) {
  return table(label, billingHeaders, rows.map((row) => billingRow(row, "invoices")), "No invoices yet.");
}

function billing(params) {
  const kinds = [["invoices", "Payments and invoices"], ["refunds", "Refunds"], ["disputes", "Disputes"], ["checkouts", "Checkouts"], ["events", "Stripe events"]];
  const kind = kinds.find(([value]) => value === params.kind)?.[0] ?? "invoices";
  const status = (kind === "events" && params.status === "failed") || (kind === "checkouts" && params.status === "pending") ? params.status : undefined;
  return page("Billing", filters([search(kind === "invoices" ? "Stripe invoice, company ID, or referral code" : "Stripe reference", params.search), dropdown("Record type", "kind", kinds, kind)],
    (values) => navigate({ view: "billing", ...values, status: values.kind === kind ? status : undefined }), status ? [link("Clear status filter", { view: "billing", kind })] : []),
  status ? element("p", { class: "muted" }, status === "failed" ? "Showing failed payment events." : "Showing pending checkouts.") : null,
  paged((paginationOpts) => query("admin:billing", { paginationOpts, kind, search: params.search, status }),
    billingHeaders, (row) => billingRow(row, kind), "Billing records"));
}

function voice(params) {
  const nearLimit = params.nearLimit === "true";
  return page("Voice usage", element("p", { class: "muted hint" }, "Shared usage is measured in UTF-8 bytes. Provider failures cover the last seven days."),
    filters([search("Search company name", params.search), dropdown("Usage", "nearLimit", [["", "All companies"], ["true", "Near their limit"]], nearLimit ? "true" : "")],
      (values) => navigate({ view: "voice", ...values })),
    paged((paginationOpts) => query("admin:voice", { paginationOpts, search: params.search, nearLimit: nearLimit || undefined }),
      ["Company", "Used", "Remaining", "Cycle reset", "Provider failures"], (row) => [link(row.name, { view: "companies", company: row.id }), usage(row.usedBytes),
        usage(Math.max(row.limitBytes - row.usedBytes, 0)), dateTime(row.resetAt), row.recentFailures], "Company voice usage"));
}

function affiliates(params) {
  const statuses = [["", "All registered codes"], ["enabled", "Enabled"], ["disabled", "Disabled"], ["verified", "Verified"],
    ["legacy", "Legacy codes"], ["pending", "Pending email verification"]];
  const status = statuses.find(([value]) => value === params.status)?.[0] ?? "";
  return page("Affiliates", filters([search("Search referral code", params.search), dropdown("Status", "status", statuses, status)],
    (values) => navigate({ view: "affiliates", ...values })),
    paged((paginationOpts) => query("admin:partners", { paginationOpts, search: params.search, status }),
      ["Code", "Name", "Email", "Signup", "Verification", "Referrals"], (row) => [
        row.status === "pending" ? row.code : link(row.code, { view: "affiliates", code: row.code }), row.name, row.email, date(row.date),
        statusPill(row.status), row.status === "pending" ? "—" : statusPill(row.enabled ? "enabled" : "disabled"),
      ], "Affiliates"));
}

function downloadBreakdown(payoutId, code) {
  return async (event) => {
    const trigger = event.currentTarget;
    const message = feedback();
    trigger.after(message);
    trigger.disabled = true;
    try {
      const result = await query("settlement:payoutBreakdown", { id: payoutId });
      const rows = [["Transfer reference", "Date UTC", "Payout USD cents", "Stripe invoice", "Payment type", "Allocated USD cents"],
        ...result.lines.map((line) => [result.reference, new Date(result.date).toISOString(), result.amount,
          line.stripeInvoiceId, offering(line.offering), line.amount])];
      const csv = rows.map((row) => row.map((cell) => {
        if (typeof cell === "number") return String(cell);
        const clean = String(cell).replace(/[\r\n\t]/g, " ");
        const safe = /^\s*[=+\-@]/.test(clean) ? `'${clean}` : clean;
        return `"${safe.replaceAll('"', '""')}"`;
      }).join(",")).join("\r\n");
      const href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
      const download = element("a", { href, download: `payout-${code}-${payoutId}.csv` });
      download.click();
      window.setTimeout(() => URL.revokeObjectURL(href), 1000);
      message.remove();
    } catch (error) {
      message.classList.add("error");
      message.textContent = safeError(error);
    } finally {
      trigger.disabled = false;
    }
  };
}

function payoutControls(code, preview) {
  if (!preview) return null;
  const { draftId, amount, invoiceCount, revision } = preview;
  const description = `${money(amount)} for ${code} across ${invoiceCount} ${invoiceCount === 1 ? "invoice" : "invoices"}.`;
  if (draftId) {
    const payoutNote = preview.reviewChanged ? " Earnings changed after the draft was prepared. If the transfer was sent, record it with its original amount. If it was not sent, cancel the draft and review the new balance." : "";
    return section("Prepared payout", element("p", {}, description + payoutNote), element("div", { class: "actions" },
      button("Record completed payout", () => confirmation("Confirm completed transfer",
        `You are recording a completed transfer of ${money(amount)} to ${code}. This saves the transfer and its invoice allocations in the payout history.`,
        "Record payout", [field("Unique transfer reference", { name: "reference", required: true, maxlength: "120" }), reasonField()],
        ({ reference, reason }) => mutate("settlement:recordPayout", { draftId, reference, reason }))),
      button("Cancel draft", () => confirmation("Cancel prepared payout",
        `Cancel the ${money(amount)} draft for ${code} only if you have not sent the transfer.`, "Cancel draft",
        [reasonField()], ({ reason }) => mutate("settlement:cancelPayout", { draftId, reason }), { dangerous: true }), "button subtle")));
  }
  return section("Manual payout", element("p", {}, amount > 0 ? description : "There are no available earnings to pay."),
    amount > 0 ? element("div", { class: "actions" }, button("Prepare payout", () => confirmation("Prepare manual payout",
      `${description} Preparing reserves those invoice allocations. Send the transfer through your payout provider and record it here after completion.`,
      "Prepare payout", [], () => mutate("settlement:preparePayout", { code, amount, revision })))) : null);
}

function ownerLedger(code, initial) {
  const root = element("div", { class: "stack" });
  const entries = [...initial.entries];
  function paint({ isDone, continueCursor }) {
    const more = isDone ? null : button("Load more commissions", async () => {
      more.disabled = true;
      try {
        const data = await query("settlement:ownerEarnings", { code, paginationOpts: pageOpts(continueCursor) });
        if (!root.isConnected) return;
        entries.push(...data.entries);
        paint(data);
        select(".data-table", root)?.focus();
      } catch (error) {
        root.append(feedback(safeError(error), true));
        more.disabled = false;
      }
    }, "button subtle");
    const headers = ["Date", "Payment type", "Invoice", "Earned", "Held", "Reversed", "Adjustment", "Paid"];
    root.replaceChildren(table("Affiliate commissions", headers, entries.map((entry) => [
      date(entry.date), offering(entry.offering), stripe(entry.stripeInvoiceId), money(entry.earned), money(entry.held), money(entry.reversed),
      money(entry.adjustment), money(entry.paid),
    ]), "No eligible payments yet."), more ?? "");
  }
  paint(initial);
  return root;
}

async function affiliate(code) {
  const partner = await query("admin:partner", { code });
  if (!partner) return page("Affiliate not found", link("Back to affiliates", { view: "affiliates" }));
  const ledger = await query("settlement:ownerEarnings", { code, paginationOpts: pageOpts() });
  const preview = ledger.ready ? await query("settlement:payoutPreview", { code }) : null;
  const toggleLabel = partner.enabled ? "Disable code" : "Enable code";
  return page(code, link("Back to affiliates", { view: "affiliates" }),
    section("Affiliate details", facts([
      ["Name", partner.name], ["Email", partner.email], ["Verified", dateTime(partner.verifiedAt)],
      ["Signup", dateTime(partner.date)], ["Code", statusPill(partner.enabled ? "enabled" : "disabled")],
    ]), element("div", { class: "actions" }, button(toggleLabel, () => confirmation(toggleLabel,
      partner.enabled ? `${code} will stop applying to new checkouts. Existing referrals stay attributed.` : `New customers can use ${code} at checkout.`,
      toggleLabel, [reasonField()], ({ reason }) => mutate("admin:setPartnerEnabled", { code, enabled: !partner.enabled, reason }),
      { dangerous: partner.enabled }), "button subtle"),
    !partner.verifiedAt ? button("Invite legacy partner", () => confirmation("Invite legacy partner",
      `Send the owner of ${code} an email to verify their address and receive a private PIN. Existing invoices stay linked to ${code}.`,
      "Send invitation", [field("Partner email", { name: "email", type: "email", required: true, maxlength: "254" }), reasonField()],
      ({ email, reason }) => call("action", "affiliateAuth:inviteLegacy", { code, email, reason })), "button subtle") : null,
    link("View affiliate activity", { view: "activity", partnerCode: code }))),
    ledger.ready ? metrics(["earned", "available", "held", "paid", "adjustments"].map((key) => [titleCase(key), money(ledger.summary[key])])) :
      feedback("Earnings are being reconciled. Check back shortly."), payoutControls(code, preview),
    section("Commission activity", ownerLedger(code, ledger), link("View all referred invoices", { view: "billing", kind: "invoices", search: code })),
    section("Payout history", paged((paginationOpts) => query("settlement:ownerPayoutHistory", { code, paginationOpts }),
      ["Date", "Paid", "Transfer reference", "Breakdown"], (payout) => [dateTime(payout.date), money(payout.amount), payout.reference,
        button("Export CSV", downloadBreakdown(payout.id, code), "text-button")], "Completed payouts", "No completed payouts yet.")));
}

function activity(params) {
  const inputs = [search("Actor ID", params.actor, "actor"), search("Action", params.action, "action"),
    search("Company ID", params.companyId, "companyId"), search("Referral code", params.partnerCode, "partnerCode")];
  return page("Activity", filters(inputs, (values) => navigate({ view: "activity", ...values })),
    paged((paginationOpts) => query("admin:activity", { paginationOpts, actor: params.actor, action: params.action, companyId: params.companyId, partnerCode: params.partnerCode }),
      ["Time", "Actor", "Action", "Company", "Affiliate", "Reason"], (record) => [dateTime(record.occurredAt), record.actor, titleCase(record.action),
        record.companyId ? link("Open company", { view: "companies", company: record.companyId }) : null,
        record.partnerCode ? link(record.partnerCode, { view: "affiliates", code: record.partnerCode }) : null, record.reason,
      ], "Administrative activity"));
}

async function render(focus = false) {
  if (!ownerSession) return;
  const version = ++renderVersion;
  const params = currentQuery();
  const key = Object.hasOwn(pageNames, params.view) ? params.view : "overview";
  for (const item of nav.querySelectorAll("a")) {
    const current = new URL(item.href).searchParams.get("view") === key;
    if (current) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  }
  view.setAttribute("aria-busy", "true");
  view.replaceChildren(page(pageNames[key], feedback("Loading…")));
  try {
    let content;
    switch (key) {
      case "companies": content = params.company ? await company(params.company) : companies(params); break;
      case "billing": content = billing(params); break;
      case "voice": content = voice(params); break;
      case "affiliates": content = params.code ? await affiliate(params.code) : affiliates(params); break;
      case "activity": content = activity(params); break;
      default: content = await overview();
    }
    if (version !== renderVersion) return;
    view.replaceChildren(content);
    if (focus) focusHeading(view);
  } catch (error) {
    if (version !== renderVersion) return;
    view.replaceChildren(page(pageNames[key], feedback(safeError(error), true), button("Retry", () => render(true))));
    if (focus) focusHeading(view);
  } finally {
    if (version === renderVersion) view.removeAttribute("aria-busy");
  }
}

document.addEventListener("click", (event) => {
  if (!ownerSession || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  const anchor = event.target.closest("a[data-route], #admin-nav a");
  if (!anchor) return;
  event.preventDefault();
  navigate(anchor.href);
});
window.addEventListener("popstate", () => void render(true));
signOut.addEventListener("click", async () => {
  gate();
  focusHeading(view);
  try {
    await convexCall(client, "mutation", "ownerMfa:lock").catch(() => undefined);
    await client.signOut();
    gate(undefined, true);
  } catch { gate("Clerk could not end the session. Try again.", true); }
});

async function checkOwnerSession() {
  if (!client.session) {
    gate(undefined, true);
    return;
  }
  const sessionId = client.session.id;
  gate();
  const version = renderVersion;
  try {
    const data = await convexCall(client, "query", "admin:overview");
    const expiresAt = await convexCall(client, "query", "ownerMfa:status");
    if (version !== renderVersion || client.session?.id !== sessionId) return;
    ownerSession = sessionId;
    environment = data.environment;
    setEnvironment(environment);
    nav.hidden = false;
    signOut.hidden = false;
    if (typeof expiresAt === "number") {
      mfaTimer = setTimeout(() => ownerDenied("owner_mfa_required"), Math.max(0, expiresAt - Date.now()));
    }
    await render(true);
  } catch (error) {
    if (version !== renderVersion) return;
    if (["owner_access_required", "owner_mfa_required"].includes(error.code)) ownerDenied(error.code);
    else gate("Owner sign-in could not be confirmed. Try again with your Pilingual owner account.", true);
  }
}

async function initialize() {
  setEnvironment(environment);
  if (!config.convexUrl || !config.clerkPublishableKey) {
    gate("Owner sign-in has not been connected to this environment.");
    return;
  }
  try {
    client = await loadClerk();
    let sessionId = client.session?.id;
    client.addListener(({ session }) => {
      if (session?.id === sessionId) return;
      sessionId = session?.id;
      void checkOwnerSession();
    });
    await checkOwnerSession();
  } catch {
    gate("Clerk could not start. Reload the page to try again.");
  }
}

void initialize();
