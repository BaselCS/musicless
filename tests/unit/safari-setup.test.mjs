// Safari setup: one click turns Musicless on and asks Safari for YouTube. No
// browser runs here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { flush, load, plain } from "./sandbox.mjs";

const SAFARI = "safari-web-extension://id/";
const CHROME = "chrome-extension://id/";
const manifest = {
  content_scripts: [
    { matches: ["https://www.youtube.com/*", "https://m.youtube.com/*"] },
    { matches: ["https://www.youtube.com/*", "https://m.youtube.com/*", "https://www.youtube-nocookie.com/*"] },
  ],
};

test("site access asks Safari for every content-script site at once, during the click", async () => {
  const calls = [];
  let answer = true;
  const access = load("site-access.js", {
    chrome: {
      runtime: { getURL: (file) => SAFARI + file, getManifest: () => manifest },
      permissions: {
        contains: async (request) => { calls.push(["contains", plain(request)]); return answer; },
        request: (request) => { calls.push(["request", plain(request)]); return Promise.resolve(answer); },
      },
    },
  });
  assert.equal(access.IN_SAFARI, true);
  const asked = access.requestSiteAccess();
  assert.equal(calls.length, 1, "the prompt is requested before the call returns, inside the user gesture");
  assert.deepEqual(calls[0], ["request", {
    origins: ["https://www.youtube.com/*", "https://m.youtube.com/*", "https://www.youtube-nocookie.com/*"],
  }]);
  assert.equal(await asked, true);
  answer = false;
  assert.equal(await access.requestSiteAccess(), false);
  assert.equal(await access.hasSiteAccess(), false);
});

test("site access is never asked for outside Safari", async () => {
  const access = load("site-access.js", {
    chrome: { runtime: { getURL: (file) => CHROME + file, getManifest: () => manifest }, permissions: {} },
  });
  assert.equal(access.IN_SAFARI, false);
  assert.equal(await access.hasSiteAccess(), true);
  assert.equal(await access.requestSiteAccess(), true);
});

test("site access believes what Safari allows, not only what it answers", async () => {
  const access = load("site-access.js", {
    chrome: {
      runtime: { getURL: (file) => SAFARI + file, getManifest: () => manifest },
      permissions: { request: async () => true, contains: async () => false },
    },
  });
  assert.equal(await access.requestSiteAccess(), false, "Safari said yes while a site stayed at Ask");
});

// The welcome page or the popup with stand-in elements; `granted` is Safari's answer.
function page(file, { granted, consented = false }) {
  const handlers = {}, elements = new Map(), stored = {}, tabCalls = [], rootClasses = [];
  const safariTexts = ["safari_setup_step", "safari_setup_heading"].map((key) => ({ dataset: { i18nSafari: key }, hidden: true, textContent: "" }));
  const el = (id) => ({
    id, hidden: id === "accessDenied" || id === "accessHint", textContent: "", href: "https://www.youtube.com/", checked: true,
    classList: { toggle() {} }, removeAttribute() {}, setAttribute() {}, focus() {},
    addEventListener(type, fn) { if (type === "click") handlers[id] = fn; },
  });
  const document = {
    documentElement: { classList: { add: (name) => rootClasses.push(name) } }, addEventListener() {},
    getElementById: (id) => elements.get(id) ?? elements.set(id, el(id)).get(id),
    querySelector: () => el("q"),
    querySelectorAll: (selector) => (selector === "[data-i18n-safari]" ? safariTexts : []),
  };
  load(file, {
    document, location: { href: "" }, window: { addEventListener() {} },
    localizePage() {}, localizeWithGlyph() {}, t: (k) => k,
    loadSettings: async () => ({ consented, autoStart: true }), onSettingsChanged() {},
    IN_SAFARI: true, hasSiteAccess: async () => false, onSiteAccessChanged() {},
    requestSiteAccess: async () => granted,
    chrome: {
      runtime: { getURL: (f) => SAFARI + f, getManifest: () => manifest },
      storage: {
        sync: { set: async (values) => Object.assign(stored, values) },
        session: { get: async () => ({}), remove() {} },
        onChanged: { addListener() {} },
      },
      tabs: { update: async (...args) => { tabCalls.push(["update", ...plain(args)]); } },
    },
  });
  return { handlers, elements, stored, tabCalls, rootClasses, safariTexts };
}

test("declining Safari's prompt keeps the welcome page on its one button and says why", async () => {
  const { handlers, elements, stored } = page("welcome.js", { granted: false });
  await flush();
  assert.equal(elements.get("accessHint").hidden, false, "Safari's prompt is announced before the click");
  await handlers.accept();
  await flush();
  assert.equal(stored.consented, true);
  assert.equal(elements.get("accessDenied").hidden, false);
  assert.equal(elements.get("accessHint").hidden, true);
});

test("the popup in Safari asks for YouTube with the same button", async () => {
  const declined = page("popup.js", { granted: false });
  await flush();
  assert.equal(declined.elements.get("consent").hidden, false);
  await declined.handlers.accept();
  assert.equal(declined.elements.get("accessDenied").hidden, false);
  assert.equal(declined.elements.get("settings").hidden, true);

  const allowed = page("popup.js", { granted: true, consented: true });
  await flush();
  assert.equal(allowed.elements.get("consent").hidden, false, "turned on before, but not yet allowed on YouTube");
  await allowed.handlers.accept();
  assert.equal(allowed.elements.get("consent").hidden, true);
  assert.equal(allowed.elements.get("settings").hidden, false);
});
