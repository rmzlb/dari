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
                    VStack(spacing: 0) {
                        if store.authBanner != .none {
                            authAssistBar(server: server, banner: store.authBanner)
                        }
                        ZStack {
                            DariLiveWebRepresentable(server: server)
                                .id("\(server.id)-\(store.webReloadNonce)")
                                .frame(maxWidth: .infinity, maxHeight: .infinity)
                                .ignoresSafeArea(edges: store.authBanner == .none ? .all : .bottom)

                            if store.isWebLoading && store.authBanner != .none {
                                ProgressView()
                                    .tint(DariTheme.amber)
                                    .scaleEffect(1.1)
                                    .allowsHitTesting(false)
                            }
                        }
                    }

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
        .onOpenURL { url in
            store.handleIncomingURL(url)
        }
        .alert(
            "Changer de serveur Dari ?",
            isPresented: Binding(
                get: { store.pendingIncomingServer != nil },
                set: { if !$0 { store.pendingIncomingServer = nil } }
            ),
            presenting: store.pendingIncomingServer
        ) { pending in
            Button("Se connecter à \(pending.name)") {
                store.confirmPendingIncomingServer()
            }
            Button("Annuler", role: .cancel) {
                store.pendingIncomingServer = nil
            }
        } message: { pending in
            Text("Voulez-vous ouvrir \(pending.url.absoluteString) dans Dari ?")
        }
        .onChange(of: scenePhase) { phase in
            if phase == .background {
                store.lockIfEnabled()
            } else if phase == .active {
                DariPushStore.shared.activeViewController?.flushPendingDeepLink()
            }
        }
    }

    private func authAssistBar(server: DariServer, banner: AuthPageBanner) -> some View {
        VStack(spacing: 10) {
            ZStack {
                VStack(spacing: 2) {
                    Text(server.name)
                        .font(.subheadline.weight(.semibold))
                        .foregroundColor(DariTheme.ink)
                        .lineLimit(1)
                    Text("Connexion sécurisée")
                        .font(.caption2)
                        .foregroundColor(DariTheme.muted)
                        .lineLimit(1)
                }
                .padding(.horizontal, 108)

                HStack {
                    Button {
                        DariHaptic.impact(.light)
                        store.showOnboarding()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "chevron.left")
                                .font(.system(size: 13, weight: .semibold))
                            Text("Serveurs")
                                .font(.subheadline.weight(.medium))
                                .lineLimit(1)
                        }
                        .foregroundColor(DariTheme.ink)
                        .padding(.horizontal, 12)
                        .frame(minHeight: 36)
                        .background(DariTheme.surfaceRaised)
                        .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)

                    Spacer()

                    Button {
                        DariHaptic.impact(.light)
                        Task { await store.manualResetAuthAndReload(for: server) }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundColor(DariTheme.ink)
                            .frame(width: 36, height: 36)
                            .background(DariTheme.surfaceRaised)
                            .clipShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Réinitialiser la connexion")
                }
            }

            switch banner {
            case .cloudflareOtp:
                HStack(spacing: 8) {
                    Image(systemName: "envelope.badge")
                        .font(.caption)
                        .foregroundColor(DariTheme.amber)
                    Text("Saisissez le code à 6 chiffres reçu par email ici — n'ouvrez pas le lien dans le mail.")
                        .font(.caption)
                        .foregroundColor(DariTheme.ink.opacity(0.9))
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(DariTheme.amber.opacity(0.14))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(DariTheme.amber.opacity(0.35), lineWidth: 1)
                )
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))

            case .invalidSession:
                HStack(spacing: 10) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.caption)
                        .foregroundColor(DariTheme.amber)
                    Text("Session expirée.")
                        .font(.caption.weight(.medium))
                        .foregroundColor(DariTheme.ink)
                    Spacer()
                    Button {
                        DariHaptic.impact(.medium)
                        Task { await store.manualResetAuthAndReload(for: server) }
                    } label: {
                        Text("Recommencer")
                            .font(.caption.weight(.semibold))
                            .foregroundColor(DariTheme.bg)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(DariTheme.ink)
                            .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(DariTheme.surfaceRaised)
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(DariTheme.amber.opacity(0.45), lineWidth: 1)
                )
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))

            case .externalAuth, .none:
                EmptyView()
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 8)
        .padding(.bottom, 10)
        .background(DariTheme.bg.opacity(0.96))
        .overlay(alignment: .bottom) {
            Rectangle().fill(DariTheme.hairline).frame(height: 1)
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

    func peekPendingDeepLink() -> (url: String?, homeId: String?)? {
        lock.lock(); defer { lock.unlock() }
        guard _pendingUrl != nil || _pendingHomeId != nil else { return nil }
        return (_pendingUrl, _pendingHomeId)
    }

    func clearPendingDeepLink() {
        lock.lock()
        _pendingUrl = nil
        _pendingHomeId = nil
        lock.unlock()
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

/// Forwarding WKNavigationDelegate that keeps ALL auth redirects, form submits, and server/Cloudflare hosts
/// strictly inside WKWebView (so Capacitor NEVER kicks Cloudflare Access or reverse-proxy SSO out to Chrome/Safari
/// where cookies like `CF_AppSession` do not exist). Only explicit user taps (`.linkActivated`) on third-party
/// external links are forwarded to Capacitor's default handler to open in the system browser.
private final class DariWebNavigationDelegateProxy: NSObject, WKNavigationDelegate {
    weak var fallback: WKNavigationDelegate?
    let allowedHost: String

    init(fallback: WKNavigationDelegate?, allowedHost: String) {
        self.fallback = fallback
        self.allowedHost = allowedHost.lowercased()
    }

    private func isFirstPartyOrAuthHost(_ url: URL) -> Bool {
        guard let host = url.host?.lowercased(), !host.isEmpty else { return false }
        if !allowedHost.isEmpty && (host == allowedHost || host.hasSuffix(".\(allowedHost)")) {
            return true
        }
        if host == "cloudflareaccess.com" || host.hasSuffix(".cloudflareaccess.com") {
            return true
        }
        if host == "cloudflare.com" || host.hasSuffix(".cloudflare.com") {
            return true
        }
        if url.path.lowercased().hasPrefix("/cdn-cgi/access") {
            return true
        }
        return false
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        if let url = navigationAction.request.url,
           let scheme = url.scheme?.lowercased(),
           (scheme == "https" || scheme == "http") {
            let navType = navigationAction.navigationType
            let isMain = navigationAction.targetFrame?.isMainFrame ?? true
            let keepInApp = (navType != .linkActivated) || isFirstPartyOrAuthHost(url)
            NSLog("[DariNav] policy keep=%@ type=%ld main=%@ host=%@ path=%@",
                  keepInApp ? "YES" : "NO",
                  navType.rawValue,
                  isMain ? "1" : "0",
                  url.host ?? "",
                  String(url.path.prefix(64)))
            if keepInApp {
                decisionHandler(.allow)
                return
            }
        }
        if let fb = fallback, fb.responds(to: #selector(WKNavigationDelegate.webView(_:decidePolicyFor:decisionHandler:) as (WKNavigationDelegate) -> ((WKWebView, WKNavigationAction, @escaping (WKNavigationActionPolicy) -> Void) -> Void)?)) {
            fb.webView?(webView, decidePolicyFor: navigationAction, decisionHandler: decisionHandler)
        } else {
            decisionHandler(.allow)
        }
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        fallback?.webView?(webView, didStartProvisionalNavigation: navigation)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        NSLog("[DariNav] didFinish host=%@ path=%@", webView.url?.host ?? "", String((webView.url?.path ?? "").prefix(64)))
        fallback?.webView?(webView, didFinish: navigation)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        NSLog("[DariNav] didFail error=%@", error.localizedDescription)
        fallback?.webView?(webView, didFail: navigation, withError: error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        NSLog("[DariNav] didFailProvisional error=%@", error.localizedDescription)
        fallback?.webView?(webView, didFailProvisionalNavigation: navigation, withError: error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        fallback?.webViewWebContentProcessDidTerminate?(webView)
    }

    func webView(
        _ webView: WKWebView,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        if let fb = fallback, fb.responds(to: #selector(WKNavigationDelegate.webView(_:didReceive:completionHandler:))) {
            fb.webView?(webView, didReceive: challenge, completionHandler: completionHandler)
        } else {
            completionHandler(.performDefaultHandling, nil)
        }
    }
}

/// Forwarding WKUIDelegate that keeps in-app auth/server `target="_blank"` navigations inside the same WKWebView
/// (preventing Cloudflare Access from popping out to Chrome/Safari and breaking `CF_AppSession`),
/// while delegating alerts/confirms/prompts and third-party external links to Capacitor's original delegate.
private final class DariWebUIDelegateProxy: NSObject, WKUIDelegate {
    weak var fallback: WKUIDelegate?
    let allowedHost: String

    init(fallback: WKUIDelegate?, allowedHost: String) {
        self.fallback = fallback
        self.allowedHost = allowedHost.lowercased()
    }

    private func shouldKeepInWebView(_ url: URL) -> Bool {
        guard let host = url.host?.lowercased() else { return false }
        if !allowedHost.isEmpty && (host == allowedHost || host.hasSuffix(".\(allowedHost)")) { return true }
        if host == "cloudflareaccess.com" || host.hasSuffix(".cloudflareaccess.com") || host == "cloudflare.com" || host.hasSuffix(".cloudflare.com") {
            return true
        }
        return false
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url, shouldKeepInWebView(url) {
            webView.load(navigationAction.request)
            return nil
        }
        return fallback?.webView?(webView, createWebViewWith: configuration, for: navigationAction, windowFeatures: windowFeatures)
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        if let fb = fallback, fb.responds(to: #selector(WKUIDelegate.webView(_:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:))) {
            fb.webView?(webView, runJavaScriptAlertPanelWithMessage: message, initiatedByFrame: frame, completionHandler: completionHandler)
        } else {
            completionHandler()
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        if let fb = fallback, fb.responds(to: #selector(WKUIDelegate.webView(_:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:))) {
            fb.webView?(webView, runJavaScriptConfirmPanelWithMessage: message, initiatedByFrame: frame, completionHandler: completionHandler)
        } else {
            completionHandler(false)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        if let fb = fallback, fb.responds(to: #selector(WKUIDelegate.webView(_:runJavaScriptTextInputPanelWithPrompt:defaultText:initiatedByFrame:completionHandler:))) {
            fb.webView?(webView, runJavaScriptTextInputPanelWithPrompt: prompt, defaultText: defaultText, initiatedByFrame: frame, completionHandler: completionHandler)
        } else {
            completionHandler(nil)
        }
    }

    @available(iOS 15.0, *)
    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        if let fb = fallback, fb.responds(to: #selector(WKUIDelegate.webView(_:requestMediaCapturePermissionFor:initiatedByFrame:type:decisionHandler:))) {
            fb.webView?(webView, requestMediaCapturePermissionFor: origin, initiatedByFrame: frame, type: type, decisionHandler: decisionHandler)
        } else {
            decisionHandler(.prompt)
        }
    }
}

/// Custom CAPBridgeViewController pointing dynamically at the user's selected Dari server
/// and injecting an origin-locked native iOS notifications, APNs & settings bridge.
final class DariBridgeViewController: CAPBridgeViewController, WKScriptMessageHandler {
    private static let handlerName = "dariIos"

    private let server: DariServer
    private let allowedHost: String
    private let allowPlainHttpLocal: Bool
    private var navDelegateProxy: DariWebNavigationDelegateProxy?
    private var uiDelegateProxy: DariWebUIDelegateProxy?
    private var urlObservation: NSKeyValueObservation?
    private var loadingObservation: NSKeyValueObservation?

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

    override func webViewConfiguration(for instanceConfiguration: InstanceConfiguration) -> WKWebViewConfiguration {
        let cfg = super.webViewConfiguration(for: instanceConfiguration)
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = []
        return cfg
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
            for extra in ["*.cloudflareaccess.com", "challenges.cloudflare.com", "*.cloudflare.com"] where !navHosts.contains(extra) {
                navHosts.append(extra)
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
        if let wv = webView {
            // Install navigation & UI delegate proxies BEFORE super.viewDidLoad() triggers loadWebView().
            let navProxy = DariWebNavigationDelegateProxy(fallback: wv.navigationDelegate, allowedHost: allowedHost)
            self.navDelegateProxy = navProxy
            wv.navigationDelegate = navProxy

            let uiProxy = DariWebUIDelegateProxy(fallback: wv.uiDelegate, allowedHost: allowedHost)
            self.uiDelegateProxy = uiProxy
            wv.uiDelegate = uiProxy

            self.urlObservation = wv.observe(\.url, options: [.new]) { [weak self] view, _ in
                self?.handleWebURLChange(view.url)
            }
            self.loadingObservation = wv.observe(\.isLoading, options: [.new]) { [weak self] view, _ in
                let loading = view.isLoading
                Task { @MainActor in
                    DariServerStore.shared.isWebLoading = loading
                }
                if !loading {
                    self?.inspectLoadedAuthPage(view)
                    self?.flushPendingDeepLink()
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
                        self?.flushPendingDeepLink()
                    }
                }
            }
        }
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
            logout: function() { return call('logout'); },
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
        urlObservation?.invalidate()
        loadingObservation?.invalidate()
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: Self.handlerName)
    }

    private func handleWebURLChange(_ url: URL?) {
        guard let url, let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http" else { return }
        let host = url.host?.lowercased() ?? ""
        let path = url.path.lowercased()
        let nextBanner: AuthPageBanner
        if host.hasSuffix(".cloudflareaccess.com") || path.hasPrefix("/cdn-cgi/access") {
            nextBanner = .cloudflareOtp(host: host)
        } else if !allowedHost.isEmpty && !host.isEmpty && host != allowedHost {
            nextBanner = .externalAuth(host: host)
        } else {
            nextBanner = .none
        }
        Task { @MainActor in
            if case .invalidSession = DariServerStore.shared.authBanner, nextBanner != .none {
                return
            }
            DariServerStore.shared.authBanner = nextBanner
        }
    }

    private func inspectLoadedAuthPage(_ webView: WKWebView) {
        guard let url = webView.url else { return }
        let host = url.host?.lowercased() ?? ""
        let path = url.path.lowercased()
        let isAuthLike = host.hasSuffix(".cloudflareaccess.com") || path.hasPrefix("/cdn-cgi/access") || (!allowedHost.isEmpty && host != allowedHost)
        guard isAuthLike else {
            Task { @MainActor in
                DariServerStore.shared.authBanner = .none
                DariServerStore.shared.autoRecoveryAttempts = 0
            }
            return
        }
        webView.evaluateJavaScript("(document.body && document.body.innerText || '').slice(0, 600)") { [weak self] res, _ in
            guard let self, let text = res as? String else { return }
            let lower = text.lowercased()
            if lower.contains("invalid login session") || lower.contains("url of your application") {
                Task { @MainActor in
                    if DariServerStore.shared.autoRecoveryAttempts < 1 {
                        DariServerStore.shared.autoRecoveryAttempts += 1
                        await DariServerStore.shared.clearAuthCookiesAndReload(for: self.server)
                    } else {
                        DariServerStore.shared.authBanner = .invalidSession(host: host)
                    }
                }
            }
        }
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

        case "logout":
            Task { @MainActor in
                await DariServerStore.shared.logoutCurrentSession(returnToOnboarding: false)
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
              !webView.isLoading,
              let curHost = webView.url?.host?.lowercased(),
              !allowedHost.isEmpty,
              curHost == allowedHost
        else { return }
        guard let item = DariPushStore.shared.peekPendingDeepLink() else { return }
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
            return 'handled';
          }
          return 'wait';
        })();
        """
        webView.evaluateJavaScript(script) { [weak self] result, _ in
            if (result as? String) == "handled" {
                DariPushStore.shared.clearPendingDeepLink()
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
                    self?.flushPendingDeepLink()
                }
            }
        }
    }

    private func sanitizeDeepLink(_ raw: String?) -> String {
        let s = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if s.hasPrefix("/#") { return s }
        if s.hasPrefix("#") { return "/\(s)" }
        if s.hasPrefix("/") && !s.hasPrefix("//") { return s }
        return "/#notifs"
    }
}
