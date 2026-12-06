import SafariServices
import WebKit

#if os(iOS)
import UIKit
typealias PlatformViewController = UIViewController
#elseif os(macOS)
import Cocoa
typealias PlatformViewController = NSViewController
#endif

private let extensionBundleIdentifier = Bundle.main.bundleIdentifier! + ".Extension"

// Breaks the WKUserContentController -> handler retain cycle.
private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: ViewController?
    init(_ target: ViewController) { self.target = target }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.handleMessage(message)
    }
}

// The setup screen (Resources/Main.html, Script.js): step 1 turns Musicless on in
// Safari's settings, which Safari reports to this app. Then the app sends the user
// on to Safari, where the extension's own page finishes setup: it asks Safari for
// YouTube in one prompt, or says Musicless is ready. Only the extension can tell
// which, so the app does not try to.
class ViewController: PlatformViewController, WKNavigationDelegate {

    @IBOutlet var webView: WKWebView!

    private var didFinishLoading = false
    private var extensionEnabled: Bool?
    private var receivedState = false
    private var settingsFailed = false
    private var safariFailed = false
    private var stateTimer: Timer?

    override func viewDidLoad() {
        super.viewDidLoad()

        webView.navigationDelegate = self
        webView.configuration.userContentController.add(WeakScriptMessageHandler(self), name: "controller")

#if os(iOS)
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.scrollView.isScrollEnabled = true
        webView.scrollView.alwaysBounceVertical = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        view.backgroundColor = .systemBackground
        let activeNotification = UIApplication.didBecomeActiveNotification
#elseif os(macOS)
        webView.setValue(false, forKey: "drawsBackground")
        let activeNotification = NSApplication.didBecomeActiveNotification
#endif
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(applicationDidBecomeActive),
            name: activeNotification,
            object: nil
        )

        if let url = Bundle.main.url(forResource: "Main", withExtension: "html") {
            webView.loadFileURL(url, allowingReadAccessTo: Bundle.main.resourceURL!)
        }
    }

    deinit {
        stateTimer?.invalidate()
    }

    @objc private func applicationDidBecomeActive() {
        if didFinishLoading {
            refreshExtensionState()
        }
    }

    fileprivate func handleMessage(_ message: WKScriptMessage) {
        switch message.body as? String {
        case "open-settings": openSettings()
        case "open-safari": openSafari()
        default: break
        }
    }

    // Opens Musicless in Safari's extension settings. iOS allows two calls a
    // minute; a failure shows the path to it, and the button stays for a retry.
    private func openSettings() {
        settingsFailed = false
        pushState()
        let done: (Error?) -> Void = { [weak self] error in
            if error != nil { DispatchQueue.main.async { self?.settingsDidNotOpen() } }
        }
#if os(iOS)
        SFSafariSettings.openExtensionsSettings(forIdentifiers: [extensionBundleIdentifier], completionHandler: done)
#elseif os(macOS)
        SFSafariApplication.showPreferencesForExtension(withIdentifier: extensionBundleIdentifier, completionHandler: done)
#endif
    }

    // Opens YouTube in Safari. Until Musicless is set up, the extension brings its
    // own page forward in place of the new tab (background.js), so this one button
    // both finishes setup and, afterwards, starts watching.
    private func openSafari() {
        safariFailed = false
        pushState()
#if os(iOS)
        // Safari registers this scheme. An ordinary https link may open the YouTube app.
        UIApplication.shared.open(URL(string: "x-safari-https://m.youtube.com/")!) { [weak self] opened in
            if !opened { self?.safariDidNotOpen() }
        }
#elseif os(macOS)
        guard let safari = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.Safari") else {
            safariDidNotOpen()
            return
        }
        NSWorkspace.shared.open([URL(string: "https://www.youtube.com/")!], withApplicationAt: safari,
                                configuration: NSWorkspace.OpenConfiguration()) { [weak self] _, error in
            if error != nil {
                DispatchQueue.main.async { self?.safariDidNotOpen() }
            }
        }
#endif
    }

    private func settingsDidNotOpen() {
        settingsFailed = true
        pushState()
    }

    private func safariDidNotOpen() {
        safariFailed = true
        pushState()
    }

    // The page stays hidden until its first state: Safari's answer, not a guess.
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        didFinishLoading = true
        refreshExtensionState()
    }

    private func preferredLanguageCode() -> String {
        let primary = Locale.preferredLanguages.first?.lowercased() ?? "en"
        return primary.hasPrefix("ar") ? "ar" : "en"
    }

    private func platformName() -> String {
#if os(iOS)
        return "ios"
#elseif os(macOS)
        return "mac"
#endif
    }

    private func pushState() {
        guard didFinishLoading else { return }
        var payload: [String: Any] = [
            "platform": platformName(),
            "lang": preferredLanguageCode(),
            "settingsFailed": settingsFailed,
            "safariFailed": safariFailed,
            "version": (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "",
        ]
        payload["enabled"] = extensionEnabled ?? NSNull()
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.musiclessInit(\(json));", completionHandler: nil)
    }

    private func refreshExtensionState() {
        // The handler can run on a background thread; WebKit needs the main thread.
        let done: (Bool?) -> Void = { [weak self] enabled in
            DispatchQueue.main.async { self?.updateExtensionState(enabled) }
        }
#if os(iOS)
        SFSafariExtensionManager.getStateOfExtension(withIdentifier: extensionBundleIdentifier) { state, error in
            done(error == nil ? state?.isEnabled : nil)
        }
#else
        SFSafariExtensionManager.getStateOfSafariExtension(withIdentifier: extensionBundleIdentifier) { state, error in
            done(error == nil ? state?.isEnabled : nil)
        }
#endif
    }

    private func updateExtensionState(_ enabled: Bool?) {
        let changed = enabled != extensionEnabled || !receivedState
        extensionEnabled = enabled
        receivedState = true
        if changed { pushState() }
        watchUntilEnabled()
    }

    // While step 1 is open, check Safari every second: on a Mac the window stays
    // in view beside Safari Settings, so the step turns green as the box is ticked.
    // A check that failed is retried the same way: Safari can briefly not answer
    // (seen once on an iPhone), and step 1 shows until it does.
    private func watchUntilEnabled() {
        if extensionEnabled != true {
            guard stateTimer == nil else { return }
            stateTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
                self?.refreshExtensionState()
            }
        } else {
            stateTimer?.invalidate()
            stateTimer = nil
        }
    }
}
