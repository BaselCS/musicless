import test from "node:test";
import assert from "node:assert/strict";
import { flush, load, plain } from "./sandbox.mjs";

function makeFakeOrt({ onCreate, onRun } = {}) {
  const created = [];
  const disposedTensors = [];
  class FakeTensor {
    constructor(type, data, dims) {
      this.type = type;
      this.data = data;
      this.dims = dims;
      this.location = "cpu";
      this.disposed = false;
    }
    dispose() {
      this.disposed = true;
      disposedTensors.push(this);
    }
  }
  const ort = {
    env: { wasm: {}, logLevel: "" },
    Tensor: FakeTensor,
    InferenceSession: {
      async create(url, options) {
        if (onCreate) await onCreate(url, options);
        let released = false;
        const session = {
          options,
          get released() { return released; },
          async run(feeds) {
            if (onRun) return onRun(feeds, options);
            const len = feeds.x.data.length;
            const out = new FakeTensor("float32", new Float32Array(len).fill(0.5), feeds.x.dims);
            return { mask: out };
          },
          async release() {
            released = true;
          },
        };
        created.push(session);
        return session;
      },
    },
  };
  return { ort, created, disposedTensors };
}

function makeFakeGpu({ oomOnRun = false } = {}) {
  let destroyed = false;
  let errorQueue = [];
  const device = {
    queue: { onSubmittedWorkDone: async () => {} },
    lost: new Promise(() => {}),
    addEventListener() {},
    pushErrorScope() {
      errorQueue.push(null);
    },
    async popErrorScope() {
      return errorQueue.pop() ?? null;
    },
    destroy() {
      destroyed = true;
    },
    triggerOom() {
      if (errorQueue.length) errorQueue[0] = { message: "vkAllocateMemory failed with VK_ERROR_OUT_OF_DEVICE_MEMORY" };
    },
  };
  const navigator = {
    hardwareConcurrency: 4,
    gpu: {
      async requestAdapter() {
        return {
          limits: { maxBufferSize: 256 * 1024 * 1024 },
          async requestDevice() { return device; },
        };
      },
    },
  };
  return {
    navigator,
    device,
    isDestroyed: () => destroyed,
    oomOnRun,
  };
}

const rewriteModel = (source) => source.replace(/import\.meta\.url/g, '"chrome-extension://test/model.js"');

test("model uses WebGPU when available, disposes tensors, and releases session", async () => {
  const { ort, created, disposedTensors } = makeFakeOrt();
  const { navigator, isDestroyed } = makeFakeGpu();
  const { createModel, INPUT_SHAPE } = load("model.js", {
    ort,
    BINS: 1024,
    FRAMES: 512,
    navigator,
    MessageChannel,
    URL,
    setTimeout,
    clearTimeout,
    performance,
  }, { rewrite: rewriteModel });

  const model = createModel();
  await model.load();
  assert.equal(model.backend, "webgpu");
  assert.equal(created.length, 1);
  assert.equal(created[0].options.executionProviders[0].name, "webgpu");
  assert.equal(created[0].options.executionProviders[0].storageBufferCacheMode, "simple");

  const size = INPUT_SHAPE.reduce((a, b) => a * b, 1);
  const res = await model.run(new Float32Array(size), 0);
  assert.equal(res.mask.length, size);
  assert.equal(disposedTensors.length, 2, "both input and output tensors must be disposed");

  await model.release();
  assert.equal(created[0].released, true);
  assert.equal(isDestroyed(), true);
  assert.equal(model.backend, null);
});

test("model falls back to WASM and retries job when WebGPU fails with OOM", async () => {
  let runs = 0;
  const { navigator, device, isDestroyed } = makeFakeGpu();
  const { ort, created } = makeFakeOrt({
    async onRun(feeds, options) {
      runs++;
      const ep = typeof options.executionProviders[0] === "string"
        ? options.executionProviders[0]
        : options.executionProviders[0].name;
      if (ep === "webgpu") {
        device.triggerOom();
      }
      return { mask: new ort.Tensor("float32", new Float32Array(feeds.x.data.length).fill(0.25), feeds.x.dims) };
    },
  });

  const { createModel, INPUT_SHAPE } = load("model.js", {
    ort,
    BINS: 1024,
    FRAMES: 512,
    navigator,
    MessageChannel,
    URL,
    setTimeout,
    clearTimeout,
    performance,
  }, { rewrite: rewriteModel });

  const model = createModel();
  const size = INPUT_SHAPE.reduce((a, b) => a * b, 1);
  const res = await model.run(new Float32Array(size), 0);

  assert.equal(runs, 2, "should retry once on WASM after WebGPU OOM");
  assert.equal(model.backend, "wasm");
  assert.equal(isDestroyed(), true, "failed WebGPU device must be destroyed");
  assert.equal(created[0].released, true);
  assert.equal(res.mask[0], 0.25);
  await model.release();
});

test("background gpu-status and offscreen creation handle absent and active clients", async () => {
  let onMessage;
  let offscreenCreated = 0;
  let clientList = [];
  const sentMessages = [];

  load("background.js", {
    self: {
      clients: {
        matchAll: async () => clientList,
      },
      addEventListener() {},
    },
    setTimeout,
    chrome: {
      runtime: {
        getURL: (file) => `chrome-extension://test/${file}`,
        onInstalled: { addListener() {} },
        onMessage: { addListener: (fn) => { onMessage = fn; } },
        sendMessage: async (msg) => {
          sentMessages.push(msg);
          return { loaded: true, backend: "webgpu" };
        },
      },
      offscreen: {
        createDocument: async () => {
          offscreenCreated++;
          clientList = [{ url: "chrome-extension://test/offscreen.html", postMessage() {} }];
        },
      },
      storage: { local: { get: async () => ({ engineToken: "tok" }), set: async () => {} } },
    },
  });

  const idleReply = await new Promise((resolve) => {
    assert.equal(onMessage({ type: "gpu-status" }, {}, resolve), true);
  });
  assert.deepEqual(plain(idleReply), { loaded: false, backend: null });

  const ensureReply = await new Promise((resolve) => {
    assert.equal(onMessage({ type: "ensure-offscreen" }, {}, resolve), true);
  });
  assert.deepEqual(plain(ensureReply), { ok: true });
  assert.equal(offscreenCreated, 1);

  const activeReply = await new Promise((resolve) => {
    assert.equal(onMessage({ type: "gpu-status" }, {}, resolve), true);
  });
  await flush();
  assert.deepEqual(plain(activeReply), { loaded: true, backend: "webgpu" });
  assert.deepEqual(plain(sentMessages), [{ type: "offscreen-gpu-status" }]);
});
