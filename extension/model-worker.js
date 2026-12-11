// Single worker holding one copy of the model for every tab (hosted inside
// offscreen.html, or a SharedWorker fallback). Each tab's worker gets its own
// MessagePort here and sends separation requests with a priority: the chunk a
// playing video needs now goes before look-ahead work from any tab.

import { createModel } from "./model.js";

const model = createModel();
const clients = new Set();

function serve(port) {
  clients.add(port);
  port.onmessage = async ({ data }) => {
    if (data?.type === "disconnect") {
      clients.delete(port);
      port.close();
      return;
    }
    if (data?.type === "load") {
      model.load().then(
        (seconds) => port.postMessage({ type: "ready", seconds }),
        (error) => port.postMessage({ type: "failed", message: error.message }),
      );
    } else if (data?.type === "ping") {
      port.postMessage({ type: "pong" });
    } else if (data?.type === "status") {
      port.postMessage({ type: "status", backend: model.backend });
    } else if (data?.type === "run") {
      try {
        const { mask, ms } = await model.run(data.magnitude, data.priority);
        port.postMessage({ type: "result", id: data.id, mask, ms }, [mask.buffer]);
      } catch (error) {
        port.postMessage({ type: "error", id: data.id, message: error.message });
      }
    }
  };
  port.onmessageerror = () => {
    clients.delete(port);
    port.close();
  };
  port.postMessage({ type: "handshake-ok" });
}

self.onmessage = ({ data, ports }) => {
  if (data?.type === "client" && ports[0]) serve(ports[0]);
};

self.onconnect = (event) => {
  const connection = event.ports[0];
  connection.onmessage = ({ data, ports }) => {
    if (data?.type === "client" && ports[0]) serve(ports[0]);
  };
};
