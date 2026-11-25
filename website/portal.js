import { config } from "./portal-config.js";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const calendar = new Intl.DateTimeFormat("en-US", { dateStyle: "medium" });
const clock = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });

export const money = (cents) => cents == null ? "—" : usd.format(cents / 100);
export const date = (epoch) => epoch == null ? "—" : calendar.format(epoch);
export const dateTime = (epoch) => epoch == null ? "—" : clock.format(epoch);
export const offering = (type) => ({ annual: "Annual license", voice: "Managed voice", realtime: "Live translation" })[type] ?? "—";
export const select = (selector, parent = document) => parent.querySelector(selector);

// Dynamic strings always enter the DOM as text or harmless attribute values.
export function element(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value !== undefined && value !== false) node.setAttribute(name, value === true ? "" : String(value));
  }
  node.append(...children.flat().filter((child) => child != null));
  return node;
}

export function button(label, click, style = "button", attributes = {}) {
  const node = element("button", { type: "button", class: style, ...attributes }, label);
  if (click) node.addEventListener("click", click);
  return node;
}

export function field(label, attributes = {}) {
  return element("label", { class: "field" }, label, element("input", attributes));
}

export function dropdown(label, name, options, selected) {
  return element("label", { class: "field" }, label, element("select", { name }, options.map(([value, label]) =>
    element("option", { value, selected: value === selected }, label))));
}

export function feedback(text = "", error = false) {
  return element("p", { class: error ? "feedback error" : "feedback", role: error ? "alert" : "status" }, text);
}

export function table(title, headers, rows, empty = "No records yet.") {
  if (!rows.length) return element("p", { class: "muted" }, empty);
  return element("div", { class: "data-table", role: "region", "aria-label": title, tabindex: "0" },
    element("table", {}, element("thead", {}, element("tr", {}, headers.map((label) => element("th", { scope: "col" }, label)))),
      element("tbody", {}, rows.map((row) => element("tr", {}, row.map((value) => element("td", {}, value ?? "—")))))));
}

export function metrics(items) {
  return element("dl", { class: "metrics" }, items.map(([label, value]) =>
    element("div", {}, element("dt", {}, label), element("dd", {}, value))));
}

export function setEnvironment(environment = config.environment) {
  for (const node of document.querySelectorAll("[data-environment]")) {
    node.hidden = environment === "Production" && node.hasAttribute("data-sandbox-only");
    node.textContent = environment === "Production" ? "Production" : "Sandbox";
  }
}

export function focusHeading(parent) {
  const heading = select("h1, h2", parent);
  heading?.setAttribute("tabindex", "-1");
  heading?.focus();
}

export function formValues(form) {
  return Object.fromEntries(new FormData(form).entries());
}
