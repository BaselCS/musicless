// Toolbar popup: one-time consent, then the default for every video the user opens.
import { localizePage, localizeWithGlyph, t } from "./i18n.js";
import { loadSettings } from "./settings.js";

const $ = (id) => document.getElementById(id);
localizePage();
$("help").href = t("link_help_url");
$("privacy").href = t("link_privacy_url");

// The logo in the catalog's language: Arabic has its own, with «بلا موسيقى».
const logo = document.querySelector(".popup-header img");
if (document.documentElement.lang === "ar") {
  document.querySelector(".popup-header source").srcset = "icons/musicless-logo-ar-paper.svg";
  logo.src = "icons/musicless-logo-ar-ink.svg";
}
logo.alt = t("extension_name");

function show(consented) {
  $("consent").hidden = consented;
  $("settings").hidden = !consented;
}

// The switch sets the default for every video the user opens. The player button changes one video.
function hint() {
  const on = $("autoStart").checked;
  localizeWithGlyph($("oneVideo"), on ? "popup_default_on" : "popup_one_video", { on });
  $("autoStart").setAttribute("aria-describedby", "oneVideo");
}

// `consented` stays false until the user turns Musicless on, here or on the first-run page.
function render(stored) {
  $("autoStart").checked = stored.autoStart;
  hint();
  show(stored.consented);
}
loadSettings().then(render);
$("accept").addEventListener("click", async () => {
  await chrome.storage.sync.set({ consented: true });
  $("done").hidden = false;
  show(true);
  $("autoStart").focus();
});
$("autoStart").addEventListener("change", () => {
  hint();
  chrome.storage.sync.set({ autoStart: $("autoStart").checked });
});

async function detectGpu() {
  const btn = $("checkGpu");
  const statusEl = $("gpuStatus");
  const labelEl = $("gpuLabel");
  const deviceEl = $("gpuDevice");
  const backendEl = $("gpuBackend");

  btn.disabled = true;
  statusEl.dataset.state = "idle";
  labelEl.textContent = t("gpu_checking");
  deviceEl.hidden = true;
  backendEl.textContent = "";

  try {
    let adapter = null;
    if (typeof navigator !== "undefined" && navigator.gpu) {
      try {
        adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
      } catch {}
      if (!adapter) {
        try {
          adapter = await navigator.gpu.requestAdapter();
        } catch {}
      }
    }

    if (adapter) {
      const info = adapter.info || {};
      const parts = [info.vendor, info.architecture, info.description || info.device].filter(Boolean);
      const isFallback = !!adapter.isFallbackAdapter || !!info.isFallbackAdapter;
      statusEl.dataset.state = isFallback ? "warn" : "ok";
      labelEl.textContent = t(isFallback ? "gpu_fallback_adapter" : "gpu_available");
      if (parts.length) {
        deviceEl.textContent = parts.join(" · ");
        deviceEl.hidden = false;
      }
    } else {
      statusEl.dataset.state = "off";
      labelEl.textContent = t("gpu_unavailable");
    }

    let runtime = null;
    try {
      runtime = await chrome.runtime.sendMessage({ type: "gpu-status" });
    } catch {}
    if (runtime?.backend === "webgpu") backendEl.textContent = t("gpu_backend_webgpu");
    else if (runtime?.backend === "wasm") backendEl.textContent = t("gpu_backend_wasm");
    else backendEl.textContent = t("gpu_backend_idle");
  } finally {
    btn.disabled = false;
  }
}

$("checkGpu").addEventListener("click", detectGpu);
detectGpu();
