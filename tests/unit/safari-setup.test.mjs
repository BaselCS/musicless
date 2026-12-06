// Safari setup: one click turns Musicless on and asks Safari for YouTube, and
// the welcome page comes forward until both are done. No browser runs here.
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

// background.js with Safari tabs and storage; returns what it opened or focused.
async function background({ base = SAFARI, consented = false, access = false, tabs = [], active = null, startup = false, wokenBy = null } = {}) {
  let onCreated, onInstalled, failures = 0;
  const addresses = new Map(tabs.map((tab) => [tab.id, tab.url]));
  let activeTab = active, opens = 100;
  const session = {}, opened = [];
  load("background.js", {
    chrome: {
      runtime: {
        getURL: (file) => base + file, getManifest: () => manifest,
        onInstalled: { addListener: (fn) => { onInstalled = fn; } }, onMessage: { addListener() {} },
      },
      permissions: { contains: async () => access },
      storage: {
        sync: { get: async () => ({ consented }) },
        session: {
          get: async (keys) => Object.fromEntries([keys].flat().map((key) => [key, session[key]])),
          set: async (values) => Object.assign(session, values),
        },
      },
      tabs: {
        onCreated: { addListener: (fn) => { onCreated = fn; } },
        query: async ({ url }) => [...addresses].filter(([, address]) => address === url)
          .map(([id]) => ({ id, url, windowId: 1, active: id === activeTab })),
        get: async () => { throw new Error("asking about a site's tab makes Safari prompt"); },
        create: async ({ url }) => {
          if (failures && failures--) throw new Error("no window yet");
          opened.push(["create", url]);
          addresses.set(++opens, url);
          activeTab = opens;
        },
        update: async (id) => { opened.push(["focus", id]); activeTab = id; return { id, windowId: 1 }; },
      },
    },
    setTimeout: (fn, ms, ...args) => setImmediate(fn, ...args), clearTimeout: clearImmediate,
  });
  if (wokenBy) onCreated({ windowId: 1, ...wokenBy });
  // Safari starts this page: its own nudge runs first. Tests of new tabs begin
  // after it, with the session cleared.
  await flush(10);
  if (!startup) {
    opened.length = 0;
    for (const id of addresses.keys()) if (id > 100) addresses.delete(id); // tabs it opened
    for (const key of Object.keys(session)) delete session[key];
  }
  // A tab is created without an address; Safari fills in its own pages' later.
  return {
    create: async ({ id, url, openerTabId }) => { addresses.set(id, url); activeTab = id; onCreated?.({ id, windowId: 1, openerTabId }); await flush(10); },
    activate: (id) => { activeTab = id; },
    install: async (reason) => { onInstalled({ reason }); await flush(10); },
    failNextOpen: () => { failures = 1; },
    listening: () => onCreated !== undefined,
    opened, session,
  };
}

test("until Musicless is ready in Safari, a new tab brings the welcome page forward, twice per Safari session", async () => {
  const env = await background({ tabs: [{ id: 3, url: `${SAFARI}welcome.html` }] });
  await env.create({ id: 9 });
  assert.deepEqual(env.opened, [["focus", 3]]);
  await env.create({ id: 10 }); // the user went back to the app and continued in Safari again
  assert.deepEqual(env.opened, [["focus", 3], ["focus", 3]]);
  await env.create({ id: 11 });
  assert.equal(env.opened.length, 2, "not again this session");

  const closed = await background();
  await closed.create({ id: 9 });
  assert.deepEqual(closed.opened, [["create", `${SAFARI}welcome.html`]]);
});

test("tabs that open together bring the welcome page forward once", async () => {
  const env = await background();
  await Promise.all([env.create({ id: 9 }), env.create({ id: 10 })]);
  assert.deepEqual(env.opened, [["create", `${SAFARI}welcome.html`]]);
  assert.equal(env.session.setupNudges, 1);
});

test("the welcome page's own tabs are no reason to nudge", async () => {
  const env = await background({ tabs: [{ id: 3, url: `${SAFARI}welcome.html` }] });
  await env.create({ id: 5, url: `${SAFARI}welcome.html` });
  await env.create({ id: 6, openerTabId: 3 }); // its privacy link
  assert.deepEqual(env.opened, []);
  assert.equal(env.session.setupNudges, undefined, "both nudges are kept for the user's tabs");

  // Safari had put the background page to sleep, and the link's tab wakes it.
  const asleep = await background({ startup: true, tabs: [{ id: 3, url: `${SAFARI}welcome.html` }], active: 6, wokenBy: { id: 6, openerTabId: 3 } });
  assert.deepEqual(asleep.opened, []);
});

test("tabs that open while the welcome page is in front leave it there", async () => {
  const env = await background({ tabs: [{ id: 3, url: `${SAFARI}welcome.html` }] });
  env.activate(3);
  const created = env.create({ id: 4 });
  env.activate(3); // Safari's blank tab for the new window, behind the welcome page
  await created;
  assert.deepEqual(env.opened, []);
  assert.equal(env.session.setupNudges, undefined);
});

test("a welcome page that did not open is not counted", async () => {
  const env = await background();
  env.failNextOpen();
  await env.create({ id: 9 });
  assert.deepEqual(env.opened, []);
  await env.create({ id: 10 });
  assert.deepEqual(env.opened, [["create", `${SAFARI}welcome.html`]]);
  assert.equal(env.session.setupNudges, 1);
});

test("when Safari starts without an install event, the welcome page opens, unless it is in front", async () => {
  const cold = await background({ startup: true });
  assert.deepEqual(cold.opened, [["create", `${SAFARI}welcome.html`]]);
  assert.equal(cold.session.setupNudges, 1);

  const shown = await background({ startup: true, tabs: [{ id: 3, url: `${SAFARI}welcome.html` }], active: 3 });
  assert.deepEqual(shown.opened, []);

  const ready = await background({ startup: true, consented: true, access: true });
  assert.deepEqual(ready.opened, []);
});

test("no nudge once Musicless is on and allowed on YouTube, and no tab listener outside Safari", async () => {
  const ready = await background({ consented: true, access: true });
  await ready.create({ id: 9 });
  assert.deepEqual(ready.opened, []);
  const allowedOnly = await background({ consented: false, access: true });
  await allowedOnly.create({ id: 9 });
  assert.equal(allowedOnly.opened.length, 1, "still not turned on");
  assert.equal((await background({ base: CHROME })).listening(), false);
});

test("an install opens the welcome page, except in Safari once Musicless is ready", async () => {
  const fresh = await background();
  await fresh.install("install");
  assert.deepEqual(fresh.opened, [["create", `${SAFARI}welcome.html`]]);

  // Safari loads the extension again with its settings kept.
  const again = await background({ consented: true, access: true });
  await again.install("install");
  await again.install("update");
  assert.deepEqual(again.opened, []);

  const chrome = await background({ base: CHROME, consented: true });
  await chrome.install("install");
  assert.deepEqual(chrome.opened, [["create", `${CHROME}welcome.html`]]);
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

test("in Safari the welcome page takes the companion app's look and words itself as setup's second step", () => {
  const { rootClasses, safariTexts } = page("welcome.js", { granted: false });
  assert.deepEqual(rootClasses, ["safari"]);
  assert.deepEqual(safariTexts.map(({ textContent, hidden }) => [textContent, hidden]),
    [["safari_setup_step", false], ["safari_setup_heading", false]]);
});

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

test("Open YouTube in Safari opens YouTube in the welcome page's own tab", async () => {
  const env = page("welcome.js", { granted: true, consented: true });
  await flush();
  let prevented = false;
  env.handlers.open({ preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true, "not through the link, which may open the YouTube app");
  assert.deepEqual(env.tabCalls, [["update", { url: "https://www.youtube.com/" }]]);
});
