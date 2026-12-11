// The Spleeter network on ONNX Runtime Web (WebAssembly, one CPU thread), with
// a priority queue in front of it. Loaded once, in a shared worker for every
// tab (model-worker.js).

import * as ort from "./vendor/ort.wasm.min.mjs";
import { BINS, FRAMES } from "./grid.js";

ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
ort.env.wasm.wasmPaths = new URL("./vendor/", import.meta.url).href;
ort.env.logLevel = "error";

const MODEL_URL = new URL("./model/spleeter-2stems.onnx", import.meta.url).href;
const IDLE_RELEASE_MS = 60 * 1000;
export const INPUT_SHAPE = [2, 1, FRAMES, BINS];

// Yield one macrotask so higher-priority jobs posted during a run can enter
// the queue before the next pick, without setTimeout clamping in hidden frames.
function yieldTurn() {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      port2.close();
      resolve();
    };
    port2.postMessage(null);
  });
}

// Lower priority values run first; equal priorities run in arrival order.
export function createModel() {
  let session = null;
  let loading = null;
  let releasing = null;
  let seconds = null;
  let busy = false;
  let idleTimer = null;
  const queue = []; // in arrival order

  function clearIdleTimer() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleRelease() {
    clearIdleTimer();
    if (!session) return;
    idleTimer = setTimeout(async () => {
      idleTimer = null;
      if (busy || queue.length || !session) return;
      busy = true;
      try {
        await releaseSession();
      } finally {
        busy = false;
        if (queue.length) pump();
      }
    }, IDLE_RELEASE_MS);
  }

  async function releaseSession() {
    clearIdleTimer();
    if (releasing) return releasing;
    const prevSession = session;
    session = null;
    loading = null;
    releasing = (async () => {
      if (prevSession) {
        try { await prevSession.release(); } catch {}
      }
    })().finally(() => {
      releasing = null;
    });
    return releasing;
  }

  function load() {
    clearIdleTimer();
    if (session) {
      scheduleIdleRelease();
      return Promise.resolve(seconds);
    }
    loading ??= (async () => {
      if (releasing) await releasing;
      const started = performance.now();
      session = await ort.InferenceSession.create(MODEL_URL, {
        executionProviders: ["wasm"],
        graphOptimizationLevel: "all",
        freeDimensionOverrides: { num_splits: 1 },
        // Still one thread; plans buffers differently: 48 MiB less WebAssembly
        // memory, the same masks (measured with ORT Web 1.30).
        executionMode: "parallel",
      });
      seconds = (performance.now() - started) / 1000;
      scheduleIdleRelease();
      return seconds;
    })().catch((error) => {
      loading = null; // a later request may try again
      throw error;
    });
    return loading;
  }

  async function pump() {
    if (busy) return;
    busy = true;
    clearIdleTimer();
    try {
      while (queue.length) {
        // A run holds this thread until it ends, so jobs posted meanwhile (from
        // any tab) are still waiting as messages: let them in, then pick.
        await yieldTurn();
        try {
          await load();
        } catch (error) {
          for (const job of queue.splice(0)) job.reject(error);
          return;
        }
        clearIdleTimer();
        let best = 0;
        for (let i = 1; i < queue.length; i++) if (queue[i].priority < queue[best].priority) best = i;
        const [job] = queue.splice(best, 1);
        const input = new ort.Tensor("float32", job.magnitude, INPUT_SHAPE);
        let output = null;
        try {
          const started = performance.now();
          output = await session.run({ x: input });
          // Copy out so the result can be transferred without touching runtime memory.
          job.resolve({ mask: new Float32Array(output.mask.data), ms: performance.now() - started });
        } catch (error) {
          job.reject(error);
        } finally {
          try { input.dispose(); } catch {}
          if (output) {
            for (const tensor of Object.values(output)) {
              try { tensor?.dispose?.(); } catch {}
            }
          }
        }
      }
    } finally {
      busy = false;
      if (queue.length) pump();
      else scheduleIdleRelease();
    }
  }

  return {
    load,
    release: releaseSession,
    get seconds() {
      return seconds;
    },
    // magnitude: Float32Array shaped INPUT_SHAPE. Resolves to { mask, ms }.
    run(magnitude, priority) {
      return new Promise((resolve, reject) => {
        queue.push({ magnitude, priority, resolve, reject });
        pump();
      });
    },
  };
}
