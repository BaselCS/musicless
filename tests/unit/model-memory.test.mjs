import test from "node:test";
import assert from "node:assert/strict";
import { load } from "./sandbox.mjs";

test("model disposes input/output tensors and releases idle session", async () => {
  const created = [];
  const disposed = [];
  class FakeTensor {
    constructor(type, data, dims) {
      this.type = type;
      this.data = data;
      this.dims = dims;
    }
    dispose() {
      disposed.push(this);
    }
  }
  const ort = {
    env: { wasm: {}, logLevel: "" },
    Tensor: FakeTensor,
    InferenceSession: {
      async create() {
        let released = false;
        const session = {
          get released() { return released; },
          async run(feeds) {
            return { mask: new FakeTensor("float32", new Float32Array(feeds.x.data.length).fill(0.5), feeds.x.dims) };
          },
          async release() { released = true; },
        };
        created.push(session);
        return session;
      },
    },
  };

  const { createModel, INPUT_SHAPE } = load("model.js", {
    ort,
    BINS: 1024,
    FRAMES: 512,
    MessageChannel,
    URL,
    setTimeout,
    clearTimeout,
    performance,
  }, { rewrite: (source) => source.replace(/import\.meta\.url/g, '"chrome-extension://test/model.js"') });

  const model = createModel();
  const size = INPUT_SHAPE.reduce((a, b) => a * b, 1);
  const res = await model.run(new Float32Array(size), 0);
  assert.equal(res.mask.length, size);
  assert.equal(disposed.length, 2, "both input and output tensors must be disposed");

  await model.release();
  assert.equal(created[0].released, true);

  // Subsequent run reloads cleanly.
  await model.run(new Float32Array(size), 0);
  assert.equal(created.length, 2);
  await model.release();
});
