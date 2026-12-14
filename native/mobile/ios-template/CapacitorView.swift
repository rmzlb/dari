import UIKit
import SwiftUI
import WebKit
import UserNotifications
import Capacitor

/// Root SwiftUI view mounted by Capacitor 9 (`App.swift`).
/// Coordinates First-Launch Onboarding, Interactive Offline Demo Mode, Biometric Lock,
/// and Dynamic Self-Hosted Server Capacitor WebView sessions.
public struct CapacitorView: View {
    @ObservedObject private var store = DariServerStore.shared
    @Environment(\.scenePhase) private var scenePhase

    public init() {}

    public var body: some View {
        ZStack {
            DariTheme.bg.ignoresSafeArea()

            switch store.mode {
            case .onboarding:
                OnboardingView(store: store)
                    .transition(.opacity)

            case .demo:
                DemoHomeView(store: store)
                    .transition(.opacity)

            case .live(let server):
                ZStack {
                    DariLiveWebRepresentable(server: server)
                        .id("\(server.id)-\(store.webReloadNonce)")
                        .ignoresSafeArea()

                    if let err = store.webLoadError {
                        offlineRecoveryOverlay(server: server, message: err)
                    }

                    if store.biometricLockEnabled && !store.isUnlocked {
                        BiometricLockOverlay(store: store)
                            .transition(.opacity)
                    }
                }
                .sheet(isPresented: $store.isPresentingNativeSettings) {
                    NativeSettingsSheet(store: store, showCloseButton: true)
                }
                .transition(.opacity)
            }
        }
        .preferredColorScheme(.dark)
        .onChange(of: scenePhase) { phase in
            if phase == .background {
                store.lockIfEnabled()
            }
        }
    }

    private func offlineRecoveryOverlay(server: DariServer, message: String) -> some View {
        ZStack {
            DariTheme.bg.opacity(0.96).ignoresSafeArea()
            VStack(spacing: 18) {
                DariArchMark(size: 56)
                Text("Serveur injoignable")
                    .font(.title3.weight(.semibold))
                    .foregroundColor(DariTheme.ink)
                Text(server.urlString)
                    .font(.caption.monospaced())
                    .foregroundColor(DariTheme.muted)
                Text(message)
                    .font(.subheadline)
                    .foregroundColor(DariTheme.muted)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 28)

                VStack(spacing: 10) {
                    Button {
                        DariHaptic.impact(.light)
                        store.reloadActiveWebView()
                    } label: {
                        Text("Réessayer")
                            .font(.subheadline.weight(.semibold))
                            .foregroundColor(DariTheme.bg)
                            .frame(maxWidth: 280)
                            .padding(.vertical, 13)
                            .background(DariTheme.ink)
                            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }

                    Button {
                        DariHaptic.impact(.light)
                        store.isPresentingNativeSettings = true
                    } label: {
                        Text("Changer de serveur")
                            .font(.subheadline.weight(.medium))
                            .foregroundColor(DariTheme.ink)
                            .frame(maxWidth: 280)
                            .padding(.vertical, 12)
                            .background(DariTheme.surface)
                            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(DariTheme.hairline, lineWidth: 1))
                            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }

                    Button {
                        DariHaptic.impact(.light)
                        store.enterDemoMode()
                    } label: {
                        Text("Explorer en mode démo hors-ligne")
                            .font(.caption.weight(.semibold))
                            .foregroundColor(DariTheme.amber)
                            .padding(.top, 4)
                    }
                }
                .padding(.top, 6)
            }
            .padding(24)
        }
    }
}

/// UIViewControllerRepresentable bridging a dynamically configured `DariBridgeViewController`.
private struct DariLiveWebRepresentable: UIViewControllerRepresentable {
    let server: DariServer

    func makeUIViewController(context: Context) -> CAPBridgeViewController {
        DariBridgeViewController(server: server)
    }

    func updateUIViewController(_ vc: CAPBridgeViewController, context: Context) {}
}

/// Shared bridge state between AppDelegate (APNs callbacks / cold launch taps) and DariBridgeViewController.
final class DariPushStore {
    static let shared = DariPushStore()
    private let lock = NSLock()

    private var _apnsToken: String?
    private var _apnsEnv: String = {
        #if DEBUG
        return "sandbox"
        #else
        return "production"
        #endif
    }()
    private var _pendingUrl: String?
    private var _pendingHomeId: String?

    weak var activeViewController: DariBridgeViewController?

    var apnsToken: String? {
        lock.lock(); defer { lock.unlock() }
        return _apnsToken
    }

    var apnsEnv: String {
        lock.lock(); defer { lock.unlock() }
        return _apnsEnv
    }

    func setApnsToken(_ hex: String) {
        lock.lock()
        _apnsToken = hex
        let vc = activeViewController
        lock.unlock()
        DispatchQueue.main.async {
            vc?.notifyJsApnsTokenUpdated()
        }
    }

    func enqueueDeepLink(url: String?, homeId: String?) {
        lock.lock()
        _pendingUrl = url
        _pendingHomeId = homeId
        let vc = activeViewController
        lock.unlock()
        DispatchQueue.main.async {
            vc?.flushPendingDeepLink()
        }
    }

    func takePendingDeepLink() -> (url: String?, homeId: String?)? {
        lock.lock(); defer { lock.unlock() }
        guard _pendingUrl != nil || _pendingHomeId != nil else { return nil }
        let out = (_pendingUrl, _pendingHomeId)
        _pendingUrl = nil
        _pendingHomeId = nil
        return out
    }
}

private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

/// Custom CAPBridgeViewController pointing dynamically at the user's selected Dari server
/// and injecting an origin-locked native iOS notifications, APNs & settings bridge.
final class DariBridgeViewController: CAPBridgeViewController, WKScriptMessageHandler {
    private static let handlerName = "dariIos"

    private let server: DariServer
    private let allowedHost: String
    private let allowPlainHttpLocal: Bool

    init(server: DariServer) {
        self.server = server
        self.allowedHost = server.host.lowercased()
        self.allowPlainHttpLocal = (server.url?.scheme?.lowercased() == "http") && DariServerStore.isPrivateHost(self.allowedHost)
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) {
        self.server = DariServer(id: "fallback", name: "Dari", urlString: "", addedAt: Date())
        self.allowedHost = ""
        self.allowPlainHttpLocal = false
        super.init(coder: coder)
    }

    override var preferredStatusBarStyle: UIStatusBarStyle {
        return .lightContent
    }

    /// Dynamically binds Capacitor 9 to the user's selected self-hosted server URL.
    override func instanceDescriptor() -> InstanceDescriptor {
        let descriptor = super.instanceDescriptor()
        if !server.urlString.isEmpty {
            descriptor.serverURL = server.urlString
            var navHosts = descriptor.allowedNavigationHostnames
            if !allowedHost.isEmpty && !navHosts.contains(allowedHost) {
                navHosts.append(allowedHost)
            }
            if !navHosts.contains("*.cloudflareaccess.com") {
                navHosts.append("*.cloudflareaccess.com")
            }
            descriptor.allowedNavigationHostnames = navHosts
        }
        return descriptor
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        let bg = UIColor(red: 12.0 / 255.0, green: 12.0 / 255.0, blue: 13.0 / 255.0, alpha: 1.0)
        view.backgroundColor = bg
        webView?.isOpaque = false
        webView?.backgroundColor = bg
        webView?.scrollView.backgroundColor = bg
        webView?.scrollView.contentInsetAdjustmentBehavior = .never
        webView?.scrollView.showsHorizontalScrollIndicator = false
        webView?.scrollView.decelerationRate = .normal
        webView?.scrollView.keyboardDismissMode = .interactive
        webView?.allowsBackForwardNavigationGestures = true
        DariPushStore.shared.activeViewController = self

        // Non-blocking reachability check so an unreachable self-hosted server shows native recovery UI
        if let url = server.url {
            Task { @MainActor [weak self] in
                guard self != nil else { return }
                let probe = await DariServerStore.shared.probeServer(url)
                if !probe.reachable {
                    DariServerStore.shared.webLoadError = probe.message
                } else {
                    DariServerStore.shared.webLoadError = nil
                }
            }
        }
    }

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        guard let ucc = webView?.configuration.userContentController else { return }

        ucc.removeScriptMessageHandler(forName: Self.handlerName)
        ucc.add(WeakScriptMessageHandler(self), name: Self.handlerName)

        let escapedHost = allowedHost.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "'", with: "\\'")
        let allowHttpJs = allowPlainHttpLocal ? "true" : "false"
        let js = """
        (function() {
          if (window.top !== window) return;
          var protoOk = location.protocol === 'https:' || (\(allowHttpJs) && location.protocol === 'http:');
          if (!protoOk) return;
          var expected = '\(escapedHost)';
          if (expected && location.hostname.toLowerCase() !== expected) return;
          if (window.__DARI_IOS__) return;

          var seq = 1;
          var pending = Object.create(null);
          window.__DARI_IOS_RESOLVE__ = function(id, ok, val) {
            var entry = pending[id];
            if (!entry) return;
            delete pending[id];
            if (ok) entry.resolve(val);
            else entry.reject(new Error(val || 'native error'));
          };

          function call(method, payload) {
            return new Promise(function(resolve, reject) {
              var id = seq++;
              pending[id] = { resolve: resolve, reject: reject };
              try {
                window.webkit.messageHandlers.\(Self.handlerName).postMessage({
                  id: id,
                  method: method,
                  payload: payload || {}
                });
              } catch (e) {
                delete pending[id];
                reject(e);
              }
            });
          }

          var bridge = Object.freeze({
            platform: 'ios',
            getPermission: function() { return call('getPermission'); },
            requestPermission: function() { return call('requestPermission'); },
            getApnsToken: function() { return call('getApnsToken'); },
            notify: function(p) { return call('notify', p); },
            setBadge: function(count) { return call('setBadge', { count: Number(count) || 0 }); },
            openSettings: function() { return call('openSettings'); },
            openNativeSettings: function() { return call('openNativeSettings'); },
            haptic: function(style) { void call('haptic', { style: style || 'light' }); }
          });

          Object.defineProperty(window, '__DARI_IOS__', { value: bridge, writable: false, configurable: false });
          Object.defineProperty(window, '__DARI_NATIVE_AUTH__', { value: 'ios', writable: false, configurable: false });
        })();
        """
        let script = WKUserScript(source: js, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        ucc.addUserScript(script)
    }

    deinit {
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: Self.handlerName)
    }

    // MARK: - WKScriptMessageHandler (strict active-server origin + main-frame check)
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == Self.handlerName else { return }
        guard message.frameInfo.isMainFrame,
              let frameUrl = message.frameInfo.request.url,
              let scheme = frameUrl.scheme?.lowercased(),
              (scheme == "https" || (allowPlainHttpLocal && scheme == "http")),
              let host = frameUrl.host?.lowercased(),
              !allowedHost.isEmpty,
              host == allowedHost
        else {
            return
        }
        guard let dict = message.body as? [String: Any],
              let id = dict["id"] as? Int,
              let method = dict["method"] as? String
        else {
            return
        }
        let payload = dict["payload"] as? [String: Any] ?? [:]

        switch method {
        case "getPermission":
            flushPendingDeepLink()
            UNUserNotificationCenter.current().getNotificationSettings { [weak self] settings in
                let status: String
                switch settings.authorizationStatus {
                case .authorized, .provisional, .ephemeral: status = "granted"
                case .denied: status = "denied"
                default: status = "prompt"
                }
                self?.resolveJs(id: id, ok: true, value: status)
            }

        case "requestPermission":
            UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound]) { [weak self] granted, _ in
                if granted {
                    DispatchQueue.main.async {
                        UIApplication.shared.registerForRemoteNotifications()
                    }
                    self?.resolveJs(id: id, ok: true, value: "granted")
                } else {
                    self?.resolveJs(id: id, ok: true, value: "denied")
                }
            }

        case "getApnsToken":
            if let tok = DariPushStore.shared.apnsToken, !tok.isEmpty {
                let info: [String: Any] = [
                    "token": tok,
                    "env": DariPushStore.shared.apnsEnv,
                    "deviceName": UIDevice.current.name
                ]
                resolveJs(id: id, ok: true, value: info)
            } else {
                UNUserNotificationCenter.current().getNotificationSettings { settings in
                    if settings.authorizationStatus == .authorized {
                        DispatchQueue.main.async {
                            UIApplication.shared.registerForRemoteNotifications()
                        }
                    }
                }
                resolveJs(id: id, ok: true, value: NSNull())
            }

        case "notify":
            let title = String((payload["title"] as? String ?? "Dari").prefix(120))
            let subtitle = String((payload["subtitle"] as? String ?? "").prefix(90))
            let body = String((payload["body"] as? String ?? "").prefix(240))
            let url = payload["url"] as? String ?? "#notifs"
            let homeId = payload["homeId"] as? String ?? ""

            let content = UNMutableNotificationContent()
            content.title = title
            if !subtitle.isEmpty { content.subtitle = subtitle }
            content.body = body
            content.sound = .default
            content.userInfo = ["url": url, "homeId": homeId]

            let req = UNNotificationRequest(
                identifier: "dari-local-\(UUID().uuidString)",
                content: content,
                trigger: nil
            )
            UNUserNotificationCenter.current().add(req) { [weak self] err in
                self?.resolveJs(id: id, ok: err == nil, value: err == nil)
            }

        case "setBadge":
            let count = max(0, min(999, payload["count"] as? Int ?? 0))
            if #available(iOS 16.0, *) {
                UNUserNotificationCenter.current().setBadgeCount(count) { [weak self] _ in
                    self?.resolveJs(id: id, ok: true, value: true)
                }
            } else {
                DispatchQueue.main.async {
                    UIApplication.shared.applicationIconBadgeNumber = count
                }
                resolveJs(id: id, ok: true, value: true)
            }

        case "openSettings":
            DispatchQueue.main.async {
                let target: String
                if #available(iOS 16.0, *) {
                    target = UIApplication.openNotificationSettingsURLString
                } else {
                    target = UIApplication.openSettingsURLString
                }
                if let url = URL(string: target) {
                    UIApplication.shared.open(url)
                }
            }
            resolveJs(id: id, ok: true, value: true)

        case "openNativeSettings":
            Task { @MainActor in
                DariServerStore.shared.isPresentingNativeSettings = true
            }
            resolveJs(id: id, ok: true, value: true)

        case "haptic":
            let styleRaw = payload["style"] as? String ?? "light"
            DispatchQueue.main.async {
                let style: UIImpactFeedbackGenerator.FeedbackStyle
                switch styleRaw {
                case "heavy": style = .heavy
                case "medium": style = .medium
                default: style = .light
                }
                UIImpactFeedbackGenerator(style: style).impactOccurred()
            }
            resolveJs(id: id, ok: true, value: true)

        default:
            resolveJs(id: id, ok: false, value: "unsupported method")
        }
    }

    private func resolveJs(id: Int, ok: Bool, value: Any) {
        let jsonStr: String
        if value is NSNull {
            jsonStr = "null"
        } else if let s = value as? String,
                  let data = try? JSONSerialization.data(withJSONObject: [s]),
                  let arr = String(data: data, encoding: .utf8),
                  arr.count >= 2 {
            jsonStr = String(arr.dropFirst().dropLast())
        } else if let b = value as? Bool {
            jsonStr = b ? "true" : "false"
        } else if JSONSerialization.isValidJSONObject(value),
                  let data = try? JSONSerialization.data(withJSONObject: value),
                  let raw = String(data: data, encoding: .utf8) {
            jsonStr = raw
        } else {
            jsonStr = "null"
        }
        let script = "window.__DARI_IOS_RESOLVE__ && window.__DARI_IOS_RESOLVE__(\(id), \(ok ? "true" : "false"), \(jsonStr));"
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(script, completionHandler: nil)
        }
    }

    func notifyJsApnsTokenUpdated() {
        let script = "window.dispatchEvent(new CustomEvent('dari:apns-token'));"
        webView?.evaluateJavaScript(script, completionHandler: nil)
    }

    func flushPendingDeepLink() {
        guard let webView = webView,
              let curHost = webView.url?.host?.lowercased(),
              !allowedHost.isEmpty,
              curHost == allowedHost
        else { return }
        guard let item = DariPushStore.shared.takePendingDeepLink() else { return }
        let safeUrl = sanitizeDeepLink(item.url)
        var obj: [String: String] = ["url": safeUrl]
        if let hid = item.homeId, !hid.isEmpty {
            obj["homeId"] = hid
        }
        guard let data = try? JSONSerialization.data(withJSONObject: obj),
              let json = String(data: data, encoding: .utf8)
        else { return }
        let script = """
        (function() {
          var p = \(json);
          if (typeof window.__DARI_OPEN_URL__ === 'function') {
            window.__DARI_OPEN_URL__(p);
          } else if (p.url) {
            var idx = p.url.indexOf('#');
            location.hash = idx >= 0 ? p.url.slice(idx) : '#notifs';
          }
        })();
        """
        webView.evaluateJavaScript(script, completionHandler: nil)
    }

    private func sanitizeDeepLink(_ raw: String?) -> String {
        let s = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if s.hasPrefix("/#") { return s }
        if s.hasPrefix("#") { return "/\(s)" }
        if s.hasPrefix("/") && !s.hasPrefix("//") { return s }
        return "/#notifs"
    }
}
