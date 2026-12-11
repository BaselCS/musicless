// Opens the welcome page: once on install, and when the button on a video asks
// for it before the first run ("Turn on Musicless"), focusing the page if it is
// already open. The tab and document that asked are kept for "Back to the video".
// Tabs that were open before need a reload before Musicless can work in them.
async function openWelcome() {
  const url = chrome.runtime.getURL("welcome.html");
  const [tab] = await chrome.tabs.query({ url });
  if (!tab) {
    await chrome.tabs.create({ url });
    return;
  }
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows?.update?.(tab.windowId, { focused: true });
}

chrome.runtime.onInstalled.addListener(({ reason }) => {
  // Seed the handshake token on install/update so content scripts can read it
  // from storage without waking an idle background script.
  engineToken().catch(() => {});
  // Safari does not define chrome.runtime.OnInstalledReason, only the string.
  if (reason === "install") openWelcome();
});

// The hidden frame's secret (see engine.js), made here and nowhere else.
// Requests are answered one at a time, so tabs that start together all get
// the one that is stored; a stored one is never replaced.
let tokens = Promise.resolve();
function engineToken() {
  const next = tokens.then(async () => {
    const { engineToken } = await chrome.storage.local.get("engineToken");
    if (engineToken) return engineToken;
    const token = crypto.randomUUID();
    await chrome.storage.local.set({ engineToken: token });
    return token;
  });
  tokens = next.catch(() => {});
  return next;
}

const OFFSCREEN_URL = chrome.runtime.getURL?.("offscreen.html") ?? "";
const EXTENSION_ORIGIN = chrome.runtime.getURL?.("") ?? "";
let creatingOffscreen = null;

async function findOffscreenClient() {
  const swClients = typeof self !== "undefined" ? self.clients : null;
  if (!swClients) return null;
  const list = await swClients.matchAll({ type: "window", includeUncontrolled: true });
  return list.find((client) => client.url === OFFSCREEN_URL) || null;
}

// Keep a single offscreen document hosting the shared WebGPU/WASM model worker
// so multiple YouTube tabs do not allocate separate copies of the model in VRAM.
async function ensureOffscreen() {
  if (!chrome.offscreen) throw new Error("Offscreen API unavailable");
  const existing = await findOffscreenClient();
  if (existing) return existing;
  creatingOffscreen ??= (async () => {
    try {
      await chrome.offscreen.createDocument({
        url: "offscreen.html",
        reasons: ["WORKERS"],
        justification: "Share a single ONNX Runtime WebGPU model worker across YouTube tabs.",
      });
    } catch (error) {
      if (!/single offscreen document/i.test(error?.message || "")) throw error;
    }
    for (let i = 0; i < 40; i++) {
      const client = await findOffscreenClient();
      if (client) return client;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("Offscreen document did not start");
  })().finally(() => {
    creatingOffscreen = null;
  });
  return creatingOffscreen;
}

// Broker a direct zero-copy MessagePort from separator.html to offscreen.html.
if (typeof self !== "undefined" && typeof self.addEventListener === "function") {
  self.addEventListener("message", (event) => {
    const port = event.ports?.[0];
    if (event.data?.type !== "connect-model" || typeof event.data.token !== "string" || !port) return;
    if (event.source?.url && !event.source.url.startsWith(EXTENSION_ORIGIN)) {
      port.close();
      return;
    }
    event.waitUntil((async () => {
      try {
        const expected = await engineToken();
        if (event.data.token !== expected) {
          port.close();
          return;
        }
        const client = await ensureOffscreen();
        client.postMessage({ type: "client" }, [port]);
      } catch {
        try { port.postMessage({ type: "connect-failed" }); } catch {}
        port.close();
      }
    })());
  });
}

// Only the extension's own scripts can send these (pages cannot reach it).
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "open-welcome") {
    const asked = sender.tab ? chrome.storage.session.set({
      videoTab: { id: sender.tab.id, frameId: sender.frameId, documentId: sender.documentId },
    }) : Promise.resolve();
    asked.catch(() => {}).then(openWelcome);
    return;
  }
  if (message?.type === "ensure-offscreen") {
    ensureOffscreen().then(
      () => sendResponse({ ok: true }),
      (error) => sendResponse({ ok: false, message: error?.message || "Offscreen failed" }),
    );
    return true;
  }
  if (message?.type === "gpu-status") {
    findOffscreenClient().then(async (client) => {
      if (!client) {
        sendResponse({ loaded: false, backend: null });
        return;
      }
      try {
        const res = await chrome.runtime.sendMessage({ type: "offscreen-gpu-status" });
        sendResponse(res ?? { loaded: false, backend: null });
      } catch {
        sendResponse({ loaded: false, backend: null });
      }
    });
    return true;
  }
  if (message?.type !== "engine-token") return;
  engineToken().then((token) => sendResponse({ token }), () => sendResponse({}));
  return true; // Chrome keeps sendResponse available for the async reply.
});
