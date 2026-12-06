// First-run page: the disclosure and the one choice that turns Musicless on,
// then what to expect, where the control is, and the one thing left to do.
import { localizePage, localizeWithGlyph, t } from "./i18n.js";
import { loadSettings, onSettingsChanged } from "./settings.js";
import { IN_SAFARI, hasSiteAccess, onSiteAccessChanged, requestSiteAccess } from "./site-access.js";

const $ = (id) => document.getElementById(id);
localizePage();
$("privacy").href = t("link_privacy_url");
const brand = document.querySelector(".brand");
let currentConsent = null;
function hint(on) {
  $("step1Title").textContent = t(on ? "done_step1_title" : "done_step1_off_title");
  $("step3Title").textContent = t(on ? "done_step3_title" : "done_step3_off_title");
  if (on) {
    $("step1Text").textContent = t("done_step1_text");
    localizeWithGlyph($("step3Text"), "done_step3_text", { on: true });
  } else {
    localizeWithGlyph($("step1Text"), "done_step1_off_text");
    $("step3Text").textContent = t("done_step3_off_text");
  }
}

function show(consented) {
  if (consented === currentConsent) return;
  const celebrate = currentConsent === false && consented;
  currentConsent = consented;
  brand.classList.toggle("intact", !consented);
  brand.removeAttribute("hidden"); // SVG has no reflecting .hidden property
  $("setup").classList.toggle("off", consented);
  $("done").classList.toggle("off", !consented);
  document.querySelector("main").classList.toggle("celebrate", celebrate);
  if (celebrate) $("doneHeading").focus();
}

// Musicless is ready once the user turned it on and, in Safari, allowed it on
// YouTube. Until then the page keeps its one button, which does both.
let stored = null;
let access = !IN_SAFARI;
let denied = false; // Safari's prompt was declined
function render() {
  if (!stored) return;
  show(stored.consented && access);
  $("accessHint").hidden = access || denied;
  $("accessDenied").hidden = !denied;
}
function update(settings) {
  stored = settings;
  hint(settings.autoStart);
  render();
}
onSettingsChanged(update);
Promise.all([loadSettings(), hasSiteAccess()]).then(([settings, allowed]) => {
  access = allowed;
  update(settings);
});
onSiteAccessChanged((allowed) => {
  access = allowed;
  if (allowed) denied = false;
  render();
});
$("accept").addEventListener("click", async () => {
  const allowed = requestSiteAccess(); // first: Safari only prompts during the click
  await chrome.storage.sync.set({ consented: true });
  stored = { ...stored, consented: true };
  access = await allowed;
  denied = !access;
  render();
});

// Opened from a video's button: return to its tab and ask that same document
// to reload where it was. A different page later in the tab must be left alone.
let videoTab = null;
function offerBack(tab) {
  videoTab = Number.isInteger(tab?.id) && Number.isInteger(tab.frameId) && typeof tab.documentId === "string" ? tab : null;
  $("back").hidden = videoTab === null;
  $("open").hidden = videoTab !== null;
  $("doneText").hidden = videoTab !== null; // the one tab that matters is reloaded by the button
}
chrome.storage.session.get("videoTab").then(({ videoTab: tab }) => {
  if (Number.isInteger(tab?.id)) chrome.tabs.get(tab.id).then(() => offerBack(tab), () => offerBack(null));
});
// Another video's button may request this same setup page.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session" && "videoTab" in changes) offerBack(changes.videoTab.newValue);
});
$("back").addEventListener("click", async () => {
  const target = videoTab;
  chrome.storage.session.remove("videoTab");
  try {
    const tab = await chrome.tabs.update(target.id, { active: true });
    await chrome.windows?.update?.(tab.windowId, { focused: true });
    // Both IDs matter on Chrome/Firefox: a document alone can still be in the
    // Back/Forward cache. Safari rejects specifying both frameId and documentId.
    const targetOptions = IN_SAFARI
      ? { documentId: target.documentId }
      : { frameId: target.frameId, documentId: target.documentId };
    await chrome.tabs.sendMessage(target.id, { type: "reload" }, targetOptions).catch(() => {});
  } catch {
    location.href = $("open").href; // the tab is gone: YouTube, here
    return;
  }
  const self = await chrome.tabs.getCurrent();
  if (self) chrome.tabs.remove(self.id);
});
