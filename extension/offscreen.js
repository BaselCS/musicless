// Single extension-wide host for the separation model worker so every YouTube
// tab shares one WebGPU (or WASM fallback) session instead of duplicating VRAM.

const SEPARATOR_PREFIX = chrome.runtime.getURL("separator.html");
let modelWorker = null;

function ensureWorker() {
  if (!modelWorker) {
    modelWorker = new Worker(new URL("./model-worker.js", import.meta.url), {
      type: "module",
      name: "musicless-model",
    });
    modelWorker.addEventListener("error", () => {
      try { modelWorker?.terminate(); } catch {}
      modelWorker = null;
    });
  }
  return modelWorker;
}

function attachPort(port) {
  ensureWorker().postMessage({ type: "client" }, [port]);
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== "offscreen-gpu-status") return;
  if (!modelWorker) {
    sendResponse({ loaded: false, backend: null });
    return;
  }
  const channel = new MessageChannel();
  let settled = false;
  const finish = (payload) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    channel.port1.close();
    sendResponse(payload);
  };
  const timer = setTimeout(() => finish({ loaded: true, backend: null }), 1000);
  channel.port1.onmessage = ({ data }) => {
    if (data?.type === "status") finish({ loaded: !!data.backend, backend: data.backend ?? null });
  };
  channel.port1.postMessage({ type: "status" });
  modelWorker.postMessage({ type: "client" }, [channel.port2]);
  return true;
});

// Primary zero-copy path: MessagePort transferred through background.js.
navigator.serviceWorker?.addEventListener("message", (event) => {
  if (event.data?.type === "client" && event.ports?.[0]) {
    attachPort(event.ports[0]);
  }
});
navigator.serviceWorker?.startMessages?.();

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

// Fallback path when storage partitioning prevents ServiceWorker MessagePort
// handoff from an embedded separator.html iframe.
chrome.runtime.onConnect.addListener((runtimePort) => {
  if (runtimePort.name !== "musicless-model") return;
  if (runtimePort.sender?.id !== chrome.runtime.id) {
    runtimePort.disconnect();
    return;
  }
  if (runtimePort.sender?.url && !runtimePort.sender.url.startsWith(SEPARATOR_PREFIX)) {
    runtimePort.disconnect();
    return;
  }
  const channel = new MessageChannel();
  let closed = false;
  const worker = ensureWorker();
  const onWorkerError = () => {
    if (closed) return;
    closed = true;
    try { runtimePort.postMessage({ type: "failed", message: "model worker crashed" }); } catch {}
    try { runtimePort.disconnect(); } catch {}
    channel.port1.close();
  };
  worker.addEventListener("error", onWorkerError, { once: true });

  channel.port1.onmessage = ({ data }) => {
    if (closed || data?.type === "handshake-ok") return;
    if (data?.type === "result" && data.mask instanceof Float32Array) {
      runtimePort.postMessage({ type: "result", id: data.id, ms: data.ms, maskB64: float32ToBase64(data.mask) });
    } else {
      runtimePort.postMessage(data);
    }
  };
  runtimePort.onMessage.addListener((data) => {
    if (closed) return;
    if (data?.type === "run" && typeof data.magnitudeB64 === "string") {
      const magnitude = base64ToFloat32(data.magnitudeB64);
      channel.port1.postMessage({ type: "run", id: data.id, priority: data.priority, magnitude }, [magnitude.buffer]);
    } else {
      channel.port1.postMessage(data);
    }
  });
  runtimePort.onDisconnect.addListener(() => {
    if (closed) return;
    closed = true;
    worker.removeEventListener("error", onWorkerError);
    try { channel.port1.postMessage({ type: "disconnect" }); } catch {}
    channel.port1.close();
  });
  worker.postMessage({ type: "client" }, [channel.port2]);
});
