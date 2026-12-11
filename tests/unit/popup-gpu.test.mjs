import test from "node:test";
import assert from "node:assert/strict";
import { flush, load } from "./sandbox.mjs";

function runPopup({ adapter, runtimeStatus }) {
  const elements = new Map();
  const makeEl = (id) => ({
    id,
    hidden: false,
    disabled: false,
    checked: false,
    textContent: "",
    href: "",
    src: "",
    srcset: "",
    alt: "",
    dataset: {},
    listeners: {},
    setAttribute() {},
    focus() {},
    addEventListener(type, fn) {
      this.listeners[type] = fn;
    },
  });
  const document = {
    documentElement: { lang: "ar" },
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeEl(id));
      return elements.get(id);
    },
    querySelector(sel) {
      return this.getElementById(sel);
    },
  };

  load("popup.js", {
    document,
    navigator: {
      gpu: adapter === undefined ? undefined : {
        requestAdapter: async () => adapter,
      },
    },
    localizePage() {},
    localizeWithGlyph() {},
    t: (key) => key,
    loadSettings: async () => ({ consented: true, autoStart: false }),
    chrome: {
      storage: { sync: { set: async () => {} } },
      runtime: { sendMessage: async () => runtimeStatus },
    },
  });

  return elements;
}

test("popup GPU check reports hardware WebGPU adapter and active backend", async () => {
  const els = runPopup({
    adapter: {
      isFallbackAdapter: false,
      info: { vendor: "nvidia", architecture: "ampere", description: "RTX 3060" },
    },
    runtimeStatus: { loaded: true, backend: "webgpu" },
  });
  await flush();

  assert.equal(els.get("gpuStatus").dataset.state, "ok");
  assert.equal(els.get("gpuLabel").textContent, "gpu_available");
  assert.equal(els.get("gpuDevice").hidden, false);
  assert.equal(els.get("gpuDevice").textContent, "nvidia · ampere · RTX 3060");
  assert.equal(els.get("gpuBackend").textContent, "gpu_backend_webgpu");
  assert.equal(els.get("checkGpu").disabled, false);
});

test("popup GPU check reports software fallback adapter as warn", async () => {
  const els = runPopup({
    adapter: {
      isFallbackAdapter: true,
      info: { vendor: "google", architecture: "swiftshader" },
    },
    runtimeStatus: { loaded: true, backend: "wasm" },
  });
  await flush();

  assert.equal(els.get("gpuStatus").dataset.state, "warn");
  assert.equal(els.get("gpuLabel").textContent, "gpu_fallback_adapter");
  assert.equal(els.get("gpuBackend").textContent, "gpu_backend_wasm");
});

test("popup GPU check reports missing WebGPU adapter as off and supports re-check", async () => {
  const els = runPopup({
    adapter: null,
    runtimeStatus: { loaded: false, backend: null },
  });
  await flush();

  assert.equal(els.get("gpuStatus").dataset.state, "off");
  assert.equal(els.get("gpuLabel").textContent, "gpu_unavailable");
  assert.equal(els.get("gpuDevice").hidden, true);
  assert.equal(els.get("gpuBackend").textContent, "gpu_backend_idle");

  await els.get("checkGpu").listeners.click();
  assert.equal(els.get("checkGpu").disabled, false);
  assert.equal(els.get("gpuStatus").dataset.state, "off");
});
