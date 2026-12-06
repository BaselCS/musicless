// Return-to-video coordination, without running audio or navigating a browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { flush, load, plain } from "./sandbox.mjs";

function returning(videos) {
  const events = [], scheduled = [];
  const { reloadPage } = load("navigation.js", {
    URL,
    location: {
      hostname: "www.youtube.com", pathname: "/watch", href: "https://www.youtube.com/watch?v=test",
      replace: (url) => events.push(["navigate", url]), reload: () => events.push(["reload"]),
    },
  });
  let receive;
  const { controllers } = load("main.js", {
    CaptureBus: class {}, Engine: class {}, reloadPage, onSettingsChanged() {},
    loadSettings: () => ({ finally() {} }), // do not start DOM scanning or the playback timers
    chrome: { runtime: { onMessage: { addListener: (handler) => { receive = handler; } } } },
    setTimeout: (fn) => scheduled.push(fn),
  }, { expose: ["controllers"] });
  for (const video of videos) controllers.set(video, { video, session: { failure: null, attached: false } });
  receive({ type: "reload" }, {}, (reply) => events.push(["reply", reply]));
  return { events, scheduled };
}

const video = (visible = true) => ({
  currentTime: 75.6, muted: true,
  getBoundingClientRect: () => ({ width: visible ? 640 : 0, height: visible ? 360 : 0 }),
});

test("returning queues a position-preserving reload before missed capture is discovered on a muted video", () => {
  const { events, scheduled } = returning([video()]);
  assert.equal(scheduled.length, 1);
  assert.deepEqual(events, [["reply", true]], "the acknowledgment reaches setup before navigation");
  scheduled[0]();
  assert.deepEqual(events[1], ["navigate", "https://www.youtube.com/watch?v=test&t=75s"]);
});

test("returning ignores hidden players and does not claim a reload when no visible video remains", () => {
  for (const videos of [[], [video(false)]]) {
    const { events, scheduled } = returning(videos);
    assert.deepEqual(events, [["reply", false]]);
    assert.equal(scheduled.length, 0);
  }
  const { scheduled } = returning([video(false), video()]);
  assert.equal(scheduled.length, 1);
});

test("setup remembers the requesting frame and document as well as its tab", async () => {
  let receive, stored, active;
  load("background.js", {
    chrome: {
      runtime: {
        getURL: (file) => `chrome-extension://test/${file}`,
        onInstalled: { addListener() {} }, onMessage: { addListener: (fn) => { receive = fn; } },
      },
      storage: { session: { set: async (value) => { stored = plain(value); } } },
      tabs: { query: async () => [{ id: 99 }], update: async id => { active = id; } },
    },
  });
  receive({ type: "open-welcome" }, { tab: { id: 7 }, frameId: 12, documentId: "source-document" });
  await flush();
  assert.equal(active, 99, "reuse setup even when the Android windows API is absent");
  assert.deepEqual(stored, { videoTab: { id: 7, frameId: 12, documentId: "source-document" } });
});

// The welcome page opened from a video's button: tab 7, frame 12, document "doc-1".
async function fromVideo(base) {
  const handlers = {}, elements = new Map(), sent = [], activated = [], forgotten = [];
  let answer = true;
  const el = (id) => ({
    id, hidden: false, textContent: "", href: "", classList: { toggle() {} },
    removeAttribute() {}, focus() {},
    addEventListener(type, fn) { if (type === "click") handlers[id] = fn; },
  });
  const document = {
    documentElement: { classList: { add() {} } },
    getElementById: (id) => elements.get(id) ?? elements.set(id, el(id)).get(id),
    querySelector: () => el("q"),
    querySelectorAll: () => [],
  };
  load("welcome.js", {
    document,
    location: { href: "" },
    localizePage() {}, localizeWithGlyph() {}, t: (k) => k,
    IN_SAFARI: base.startsWith("safari-web-extension:"),
    hasSiteAccess: async () => true, requestSiteAccess: async () => true, onSiteAccessChanged() {},
    loadSettings: async () => ({ consented: false, autoStart: true }),
    onSettingsChanged() {},
    chrome: {
      runtime: { getURL: (file) => base + file },
      storage: {
        sync: { set: async () => {} },
        session: { get: async () => ({ videoTab: { id: 7, frameId: 12, documentId: "doc-1" } }), remove: async (key) => { forgotten.push(key); } },
        onChanged: { addListener() {} },
      },
      tabs: {
        get: async () => ({ id: 7 }),
        update: async (id) => { activated.push(id); return { id, windowId: 1 }; },
        getCurrent: async () => null,
        sendMessage: async (tabId, message, options) => { sent.push({ tabId, message: plain(message), options: plain(options) }); return answer; },
      },
    },
  });
  await flush();
  return { handlers, elements, sent, activated, forgotten, moveOn: () => { answer = false; } };
}

test("turning Musicless on from a video returns to it, once that same document answers", async () => {
  for (const base of ["chrome-extension://test/", "safari-web-extension://test/"]) {
    const page = await fromVideo(base);
    assert.equal(page.elements.get("accept").textContent, "consent_accept_return");
    await page.handlers.accept();
    assert.deepEqual(page.activated, [7], base);
    assert.deepEqual(page.forgotten, ["videoTab"]);

    for (const button of ["accept", "back"]) {
      const moved = await fromVideo(base);
      moved.moveOn();
      await moved.handlers[button]();
      assert.deepEqual(moved.activated, [], "a different page later in the tab is left alone");
      assert.deepEqual(moved.forgotten, ["videoTab"], "and no longer offered");
    }
  }
});

test("welcome Back sends only documentId on Safari and both frameId and documentId elsewhere", async () => {
  for (const [base, expected] of [
    ["chrome-extension://test/", { frameId: 12, documentId: "doc-1" }],
    ["safari-web-extension://test/", { documentId: "doc-1" }],
  ]) {
    const page = await fromVideo(base);
    await page.handlers.back();
    assert.deepEqual(page.sent, [{ tabId: 7, message: { type: "reload" }, options: expected }], base);
    assert.deepEqual(page.activated, [7]);
  }
});
