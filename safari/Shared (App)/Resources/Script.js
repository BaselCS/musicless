// The setup screen. ViewController.swift calls window.musiclessInit(state) on
// load and whenever Safari reports a change:
//   platform        "ios" | "mac"
//   lang            "en" | "ar"
//   enabled         true | false | null (a check failed, and the app asks again)
//   settingsFailed  the last attempt to open Musicless in Safari's settings failed
//   safariFailed    the last attempt to open Safari failed
//   version         the app's version
// UI labels keep no-break spaces (U+00A0) so they never split across lines,
// and each › in a path stays with the word before it.
// Step 1 turns Musicless on in Safari's settings. Once Safari says it is on, the
// app sends the user on to Safari, where the Musicless page is step 2: it asks
// for YouTube, or says Musicless is ready. Only the extension knows which, so the
// screen here says nothing it cannot know.
const COPY = {
    en: {
        title: "Musicless",
        subtitle: "Removes most background music from YouTube videos and keeps the voices, all on your device.",
        stepCount: "Step 1 of 2",
        enableTitle: "Turn on Musicless in Safari",
        enableText: {
            ios: "Turn on Allow Extension, then come back here.",
            mac: "Select the checkbox next to Musicless."
        },
        enablePath: {
            ios: "Settings › Apps › Safari › Extensions › Musicless",
            mac: "Safari › Settings › Extensions"
        },
        openSettings: {
            ios: "Open Settings",
            mac: "Open Safari Settings"
        },
        settingsFailed: {
            ios: "Settings didn’t open. Follow the path above.",
            mac: "Safari Settings didn’t open. Follow the path above."
        },
        onTitle: "Musicless is on in Safari",
        onText: "Continue in Safari. The first time, Musicless asks you to allow it on YouTube.",
        continueInSafari: "Continue in Safari",
        linkFallback: "Open Safari and go to youtube.com.",
        version: version => `Version ${version}`
    },
    ar: {
        title: "بلا موسيقى",
        subtitle: "يزيل معظم موسيقى الخلفية من فيديوهات YouTube ويُبقي الأصوات البشرية، وكل ذلك على جهازك.",
        stepCount: "الخطوة الأولى من خطوتين",
        enableTitle: "فعّل «بلا موسيقى» في Safari",
        enableText: {
            ios: "فعّل «السماح بالملحق»، ثم عُد إلى هنا.",
            mac: "حدّد المربع بجانب «بلا موسيقى»."
        },
        enablePath: {
            ios: "الإعدادات › التطبيقات › Safari › الملحقات › بلا موسيقى",
            mac: "Safari › الإعدادات › الملحقات"
        },
        openSettings: {
            ios: "فتح الإعدادات",
            mac: "فتح إعدادات Safari"
        },
        settingsFailed: {
            ios: "لم تُفتح الإعدادات. اتبع المسار أعلاه.",
            mac: "لم تُفتح إعدادات Safari. اتبع المسار أعلاه."
        },
        onTitle: "تم تفعيل «بلا موسيقى» في Safari",
        onText: "تابع في Safari. في المرة الأولى، سيطلب منك «بلا موسيقى» السماح له بالعمل على YouTube.",
        continueInSafari: "المتابعة في Safari",
        linkFallback: "افتح Safari واذهب إلى youtube.com.",
        version: version => `الإصدار ${version}`
    }
};

const $ = id => document.getElementById(id);

function render({ platform, lang, enabled, settingsFailed, safariFailed, version }) {
    const strings = COPY[lang === "ar" ? "ar" : "en"];
    const os = platform === "mac" ? "mac" : "ios";

    document.documentElement.lang = lang === "ar" ? "ar" : "en";
    document.documentElement.dir = lang === "ar" ? "rtl" : "ltr";
    document.title = strings.title;
    document.body.classList.remove("platform-mac", "platform-ios");
    document.body.classList.add(`platform-${os}`);

    $("title").textContent = strings.title;
    $("subtitle").textContent = strings.subtitle;
    $("safari-link-fallback").textContent = strings.linkFallback;
    $("safari-link-fallback").hidden = !safariFailed;
    $("version").textContent = version ? strings.version(version) : "";
    $("version").hidden = !version;

    const on = enabled === true;

    // Step 1, until Safari says Musicless is on.
    $("step-enable").hidden = on;
    $("enable-count").textContent = strings.stepCount;
    $("enable-title").textContent = strings.enableTitle;
    $("enable-text").textContent = strings.enableText[os];
    $("enable-path").textContent = strings.enablePath[os];
    // The iPhone shortcut can land on the first page of Settings, so the path stays in view there.
    $("enable-path").hidden = os === "mac" && !settingsFailed;
    $("settings-failed").textContent = strings.settingsFailed[os];
    $("settings-failed").hidden = on || !settingsFailed;

    // Then on to Safari, for whatever is left there.
    $("step-on").hidden = !on;
    $("on-title").textContent = strings.onTitle;
    $("on-text").textContent = strings.onText;

    // One button: Settings for step 1, then Safari. Until setup is done, Safari
    // brings the Musicless page forward in place of YouTube, so the same Safari
    // button finishes setup and, after that, starts watching. While Safari cannot
    // say whether Musicless is on, both show.
    $("open-settings").textContent = strings.openSettings[os];
    $("open-settings").hidden = on;
    $("open-safari").textContent = strings.continueInSafari;
    $("open-safari").hidden = enabled === false;
}

window.musiclessInit = render;

document.addEventListener("DOMContentLoaded", () => {
    const send = message => window.webkit?.messageHandlers?.controller?.postMessage(message);
    $("open-settings").addEventListener("click", () => send("open-settings"));
    $("open-safari").addEventListener("click", () => send("open-safari"));
});
