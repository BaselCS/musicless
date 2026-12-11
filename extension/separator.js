// Hidden frame that hosts a tab's separation worker in the extension's own
// origin, where WebAssembly is allowed and the page cannot reach it. The
// content script hands over a MessagePort and the worker talks to it directly.
// The worker reaches the shared model through a second port.
//
// A page can load this frame too and post to it, so the frame takes one port,
// and only with the token from extension storage that the content script sends.
const IN_SAFARI = new URL(import.meta.url).protocol === "safari-web-extension:";
const HANDSHAKE_TIMEOUT_MS = 2000;
let taken = false;

function float32ToBase64(array) {
  const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
  if (typeof bytes.toBase64 === "function") return bytes.toBase64();
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function base64ToFloat32(b64) {
  if (typeof Uint8Array.fromBase64 === "function") {
    const bytes = Uint8Array.fromBase64(b64);
    return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  }
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Float32Array(bytes.buffer);
}

async function connectViaServiceWorker(token) {
  if (!navigator.serviceWorker) throw new Error("ServiceWorker unavailable");
  const reg = await navigator.serviceWorker.getRegistration();
  const sw = reg?.active;
  if (!sw) throw new Error("No active extension service worker");
  const channel = new MessageChannel();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      channel.port1.close();
      reject(new Error("ServiceWorker model handshake timed out"));
    }, HANDSHAKE_TIMEOUT_MS);
    channel.port1.onmessage = ({ data }) => {
      clearTimeout(timer);
      if (data?.type === "handshake-ok") {
        channel.port1.onmessage = null;
        resolve(channel.port1);
      } else {
        channel.port1.close();
        reject(new Error("ServiceWorker model handshake failed"));
      }
    };
    sw.postMessage({ type: "connect-model", token }, [channel.port2]);
  });
}

function connectViaRuntimePort() {
  const runtimePort = chrome.runtime.connect({ name: "musicless-model" });
  const channel = new MessageChannel();
  let closed = false;

  channel.port1.onmessage = ({ data }) => {
    if (closed) return;
    if (data?.type === "run" && data.magnitude instanceof Float32Array) {
      runtimePort.postMessage({
        type: "run",
        id: data.id,
        priority: data.priority,
        magnitudeB64: float32ToBase64(data.magnitude),
      });
    } else {
      runtimePort.postMessage(data);
    }
  };

  runtimePort.onMessage.addListener((data) => {
    if (closed) return;
    if (data?.type === "result" && typeof data.maskB64 === "string") {
      const mask = base64ToFloat32(data.maskB64);
      channel.port1.postMessage({ type: "result", id: data.id, ms: data.ms, mask }, [mask.buffer]);
    } else {
      channel.port1.postMessage(data);
    }
  });

  runtimePort.onDisconnect.addListener(() => {
    if (closed) return;
    closed = true;
    try { channel.port1.postMessage({ type: "failed", message: "shared model disconnected" }); } catch {}
    channel.port1.close();
  });

  window.addEventListener("pagehide", () => {
    if (closed) return;
    closed = true;
    try { runtimePort.disconnect(); } catch {}
    channel.port1.close();
  }, { once: true });

  return channel.port2;
}

async function connectSharedModel(token, tabWorker) {
  if (!IN_SAFARI) {
    try {
      const answer = await chrome.runtime.sendMessage({ type: "ensure-offscreen" });
      if (answer?.ok) {
        try {
          return await connectViaServiceWorker(token);
        } catch {
          return connectViaRuntimePort();
        }
      }
    } catch {}
  }
  const channel = new MessageChannel();
  const Model = IN_SAFARI ? Worker : SharedWorker;
  const model = new Model(new URL("./model-worker.js", import.meta.url), { type: "module", name: "musicless-model" });
  model.addEventListener("error", () => tabWorker.postMessage({ type: "shared-model-failed" }));
  (model.port ?? model).postMessage({ type: "client" }, [channel.port2]);
  return channel.port1;
}

window.addEventListener("message", async (event) => {
  if (taken || event.data?.type !== "musicless-port" || typeof event.data.token !== "string" || !event.ports[0]) return;
  const pagePort = event.ports[0];
  const { engineToken } = await chrome.storage.local.get("engineToken");
  if (taken || !engineToken || event.data.token !== engineToken) return;
  taken = true;
  const worker = new Worker(new URL("./tab-worker.js", import.meta.url), { type: "module", name: "musicless" });
  // Firefox for Android exposes its native audio decoders through Web Audio.
  // Only this worker requests decoding; no page message can submit a file.
  let decoder;
  worker.onmessage = async ({ data, ports }) => {
    if (data.type !== "decode-audio") return;
    const [reply] = ports;
    try {
      decoder ??= new OfflineAudioContext(2, 1, 48000);
      const audio = await decoder.decodeAudioData(data.file);
      const left = audio.getChannelData(0);
      const right = audio.numberOfChannels > 1 ? audio.getChannelData(1) : left;
      reply.postMessage({ channels: [left, right], rate: audio.sampleRate },
        left === right ? [left.buffer] : [left.buffer, right.buffer]);
    } catch (error) {
      reply.postMessage({ error: error.message });
    } finally {
      reply.close();
    }
  };
  try {
    const modelPort = await connectSharedModel(engineToken, worker);
    worker.postMessage({ type: "port" }, [pagePort, modelPort]);
  } catch {
    const fallback = new MessageChannel();
    worker.postMessage({ type: "port" }, [pagePort, fallback.port1]);
    worker.postMessage({ type: "shared-model-failed" });
  }
});
