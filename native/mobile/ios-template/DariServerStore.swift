import Foundation
import SwiftUI
import WebKit

struct DariServer: Codable, Identifiable, Equatable {
    let id: String
    var name: String
    var urlString: String
    var addedAt: Date

    var url: URL? { URL(string: urlString) }
    var host: String { url?.host?.lowercased() ?? urlString }
}

enum DariAppMode: Equatable {
    case onboarding
    case demo
    case live(DariServer)
}

enum AuthPageBanner: Equatable {
    case none
    case cloudflareOtp(host: String)
    case externalAuth(host: String)
    case invalidSession(host: String)
}

struct PendingIncomingServer: Identifiable, Equatable {
    let id = UUID()
    let url: URL
    let name: String
}

struct ServerProbeResult {
    let reachable: Bool
    let authRequired: Bool
    let latencyMs: Int
    let message: String
}

/// Persistent multi-server store, URL validator, health prober, and 5.1.1 local data wiper.
@MainActor
final class DariServerStore: ObservableObject {
    static let shared = DariServerStore()

    static let privacyURL = URL(string: "https://rmzlb.github.io/dari/privacy.html")!
    static let supportURL = URL(string: "https://rmzlb.github.io/dari/support.html")!
    static let repoURL = URL(string: "https://github.com/rmzlb/dari")!

    private let serversKey = "dari.servers.v1"
    private let activeIdKey = "dari.activeServerId.v1"
    private let lockKey = "dari.biometricLock.v1"

    @Published var servers: [DariServer] = []
    @Published var activeServerId: String?
    @Published var mode: DariAppMode = .onboarding
    @Published var isPresentingNativeSettings = false
    @Published var biometricLockEnabled: Bool = false {
        didSet {
            UserDefaults.standard.set(biometricLockEnabled, forKey: lockKey)
        }
    }
    @Published var isUnlocked: Bool = true
    @Published var webLoadError: String?
    @Published var webReloadNonce: Int = 0
    @Published var demoInitialTab: Int = 0
    @Published var authBanner: AuthPageBanner = .none
    @Published var isWebLoading: Bool = false
    @Published var pendingIncomingServer: PendingIncomingServer?
    var autoRecoveryAttempts: Int = 0

    private init() {
        loadPersistedState()
        #if DEBUG
        applyDebugLaunchArgs()
        #endif
    }

    #if DEBUG
    private func applyDebugLaunchArgs() {
        let args = ProcessInfo.processInfo.arguments
        guard let idx = args.firstIndex(of: "--screenshot-mode"), idx + 1 < args.count else { return }
        switch args[idx + 1] {
        case "onboarding":
            self.mode = .onboarding
            self.isUnlocked = true
        case "energy":
            self.demoInitialTab = 0
            self.mode = .demo
            self.isUnlocked = true
        case "cameras":
            self.demoInitialTab = 1
            self.mode = .demo
            self.isUnlocked = true
        case "domotics":
            self.demoInitialTab = 2
            self.mode = .demo
            self.isUnlocked = true
        case "settings":
            self.demoInitialTab = 3
            self.mode = .demo
            self.isUnlocked = true
        default:
            break
        }
    }
    #endif

    var activeServer: DariServer? {
        guard let id = activeServerId else { return nil }
        return servers.first { $0.id == id }
    }

    private func loadPersistedState() {
        let ud = UserDefaults.standard
        self.biometricLockEnabled = ud.bool(forKey: lockKey)

        if let data = ud.data(forKey: serversKey),
           let decoded = try? JSONDecoder().decode([DariServer].self, from: data) {
            self.servers = decoded
        }

        if let savedId = ud.string(forKey: activeIdKey),
           let match = servers.first(where: { $0.id == savedId }) {
            self.activeServerId = match.id
            self.mode = .live(match)
            self.isUnlocked = !biometricLockEnabled
        } else {
            self.mode = .onboarding
            self.isUnlocked = true
        }
    }

    private func persistServers() {
        let ud = UserDefaults.standard
        if let encoded = try? JSONEncoder().encode(servers) {
            ud.set(encoded, forKey: serversKey)
        }
        ud.set(activeServerId, forKey: activeIdKey)
    }

    /// Normalizes user input into a valid Dari server URL.
    /// Allows `http://` only for private LAN / Tailscale / `.local` addresses; enforces `https://` elsewhere.
    static func normalizeURL(_ raw: String) -> URL? {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty else { return nil }
        if !s.contains("://") {
            let lower = s.lowercased()
            let looksLocal = lower.hasPrefix("localhost")
                || lower.hasPrefix("127.")
                || lower.hasPrefix("10.")
                || lower.hasPrefix("192.168.")
                || lower.hasPrefix("100.")
                || lower.contains(".local")
            s = (looksLocal ? "http://" : "https://") + s
        }
        guard var comps = URLComponents(string: s),
              let scheme = comps.scheme?.lowercased(),
              (scheme == "https" || scheme == "http"),
              let host = comps.host?.lowercased(),
              !host.isEmpty
        else {
            return nil
        }
        if scheme == "http" && !isPrivateHost(host) {
            comps.scheme = "https"
        }
        comps.query = nil
        comps.fragment = nil
        if comps.path == "/" { comps.path = "" }
        return comps.url
    }

    static func isPrivateHost(_ host: String) -> Bool {
        let h = host.lowercased()
        if h == "localhost" || h.hasSuffix(".local") || h.hasSuffix(".lan") || h.hasSuffix(".home") {
            return true
        }
        if h.hasPrefix("127.") || h.hasPrefix("10.") || h.hasPrefix("192.168.") {
            return true
        }
        let parts = h.split(separator: ".").compactMap { Int($0) }
        if parts.count == 4 {
            if parts[0] == 172 && (16...31).contains(parts[1]) { return true }
            if parts[0] == 100 && (64...127).contains(parts[1]) { return true }
        }
        return false
    }

    /// Parses either a `dari://connect?url=...&name=...` pairing URI or a direct `https://` / `http://` server URL.
    static func parsePairingPayload(_ raw: String) -> (url: URL, name: String?)? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let comps = URLComponents(string: trimmed), comps.scheme?.lowercased() == "dari" {
            let items = comps.queryItems ?? []
            guard let rawTarget = items.first(where: { $0.name == "url" })?.value,
                  let normalized = normalizeURL(rawTarget)
            else {
                return nil
            }
            let name = items.first(where: { $0.name == "name" })?.value?.trimmingCharacters(in: .whitespacesAndNewlines)
            return (normalized, (name?.isEmpty == false) ? name : nil)
        }
        guard let normalized = normalizeURL(trimmed) else { return nil }
        return (normalized, nil)
    }

    /// Handles incoming `dari://connect?url=...&name=...` deep links (e.g. scanned from iOS Camera).
    func handleIncomingURL(_ url: URL) {
        guard let parsed = Self.parsePairingPayload(url.absoluteString) else { return }
        let label = parsed.name ?? parsed.url.host ?? "Mon serveur Dari"
        let cleaned = parsed.url.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")).lowercased()

        // Connect immediately from onboarding/demo, or when reopening an already-trusted server.
        if case .live(let current) = mode,
           current.urlString.trimmingCharacters(in: CharacterSet(charactersIn: "/")).lowercased() != cleaned {
            pendingIncomingServer = PendingIncomingServer(url: parsed.url, name: label)
            return
        }
        connect(name: label, url: parsed.url)
    }

    func confirmPendingIncomingServer() {
        guard let pending = pendingIncomingServer else { return }
        pendingIncomingServer = nil
        connect(name: pending.name, url: pending.url)
    }

    /// Clears stale Cloudflare Access / proxy session cookies for a server and reloads cleanly.
    func clearAuthCookiesAndReload(for server: DariServer) async {
        let store = WKWebsiteDataStore.default().httpCookieStore
        let targetHost = server.host.lowercased()
        let cookies: [HTTPCookie] = await withCheckedContinuation { cont in
            store.getAllCookies { list in
                cont.resume(returning: list)
            }
        }
        for cookie in cookies {
            let domain = cookie.domain.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
            let isServerCookie = !targetHost.isEmpty && (domain == targetHost || targetHost.hasSuffix(".\(domain)"))
            let isCfCookie = domain.hasSuffix("cloudflareaccess.com") || cookie.name.hasPrefix("CF_")
            if isServerCookie || isCfCookie {
                await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                    store.delete(cookie) { cont.resume() }
                }
            }
        }
        authBanner = .none
        reloadActiveWebView()
    }

    func manualResetAuthAndReload(for server: DariServer) async {
        autoRecoveryAttempts = 0
        await clearAuthCookiesAndReload(for: server)
    }

    /// Logs out of the active server session (clears cookies & Cloudflare Access session) while preserving saved servers.
    func logoutCurrentSession(returnToOnboarding: Bool = false) async {
        let store = WKWebsiteDataStore.default().httpCookieStore
        let targetHost = activeServer?.host.lowercased() ?? ""
        let cookies: [HTTPCookie] = await withCheckedContinuation { cont in
            store.getAllCookies { list in
                cont.resume(returning: list)
            }
        }
        for cookie in cookies {
            let domain = cookie.domain.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
            let isServerCookie = !targetHost.isEmpty && (domain == targetHost || targetHost.hasSuffix(".\(domain)"))
            let isCfCookie = domain.hasSuffix("cloudflareaccess.com") || cookie.name.hasPrefix("CF_")
            if isServerCookie || isCfCookie {
                await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                    store.delete(cookie) { cont.resume() }
                }
            }
        }
        authBanner = .none
        autoRecoveryAttempts = 0
        isPresentingNativeSettings = false
        if returnToOnboarding {
            mode = .onboarding
        } else {
            reloadActiveWebView()
        }
    }

    /// Verifies server reachability via `/api/health` (accepting Cloudflare Access / reverse proxy redirects gracefully).
    func probeServer(_ url: URL) async -> ServerProbeResult {
        var healthUrl = url
        healthUrl.appendPathComponent("api")
        healthUrl.appendPathComponent("health")

        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 6
        cfg.timeoutIntervalForResource = 8
        let session = URLSession(configuration: cfg)
        defer { session.finishTasksAndInvalidate() }

        var req = URLRequest(url: healthUrl)
        req.httpMethod = "GET"
        req.setValue("Dari-iOS/1.0", forHTTPHeaderField: "User-Agent")

        let start = Date()
        do {
            let (data, response) = try await session.data(for: req)
            let ms = max(1, Int(Date().timeIntervalSince(start) * 1000))
            guard let http = response as? HTTPURLResponse else {
                return ServerProbeResult(reachable: false, authRequired: false, latencyMs: ms, message: "Réponse invalide du serveur.")
            }
            let code = http.statusCode
            let finalHost = http.url?.host?.lowercased() ?? ""
            let origHost = url.host?.lowercased() ?? ""

            if (200...299).contains(code) {
                let body = String(data: data, encoding: .utf8) ?? ""
                if body.contains("\"ok\"") {
                    return ServerProbeResult(reachable: true, authRequired: false, latencyMs: ms, message: "Serveur Dari prêt (\(ms) ms)")
                }
                if finalHost != origHost && (finalHost.contains("cloudflareaccess") || finalHost.contains("auth") || finalHost.contains("login")) {
                    return ServerProbeResult(reachable: true, authRequired: true, latencyMs: ms, message: "Serveur détecté · authentification requise (\(ms) ms)")
                }
                return ServerProbeResult(reachable: true, authRequired: false, latencyMs: ms, message: "Serveur joignable (\(ms) ms)")
            }
            if code == 302 || code == 401 || code == 403 {
                return ServerProbeResult(reachable: true, authRequired: true, latencyMs: ms, message: "Serveur protégé · connexion requise (\(ms) ms)")
            }
            return ServerProbeResult(reachable: false, authRequired: false, latencyMs: ms, message: "Le serveur a répondu HTTP \(code).")
        } catch {
            let ms = max(1, Int(Date().timeIntervalSince(start) * 1000))
            return ServerProbeResult(
                reachable: false,
                authRequired: false,
                latencyMs: ms,
                message: "Impossible de joindre \(url.host ?? url.absoluteString). Vérifiez l'adresse ou votre réseau."
            )
        }
    }

    func connect(name: String, url: URL) {
        let cleanedUrl = url.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let label = name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? (url.host ?? "Mon serveur Dari")
            : name.trimmingCharacters(in: .whitespacesAndNewlines)

        let server: DariServer
        if let idx = servers.firstIndex(where: { $0.urlString.lowercased() == cleanedUrl.lowercased() }) {
            servers[idx].name = label
            server = servers[idx]
        } else {
            server = DariServer(id: UUID().uuidString, name: label, urlString: cleanedUrl, addedAt: Date())
            servers.insert(server, at: 0)
        }

        activeServerId = server.id
        webLoadError = nil
        authBanner = .none
        autoRecoveryAttempts = 0
        persistServers()
        mode = .live(server)
        isPresentingNativeSettings = false
    }

    func selectServer(_ server: DariServer) {
        activeServerId = server.id
        webLoadError = nil
        authBanner = .none
        autoRecoveryAttempts = 0
        persistServers()
        mode = .live(server)
        isPresentingNativeSettings = false
    }

    func removeServer(_ server: DariServer) {
        servers.removeAll { $0.id == server.id }
        if activeServerId == server.id {
            activeServerId = servers.first?.id
            if let next = activeServer {
                mode = .live(next)
            } else {
                mode = .onboarding
            }
        }
        persistServers()
    }

    func enterDemoMode() {
        webLoadError = nil
        authBanner = .none
        isPresentingNativeSettings = false
        mode = .demo
    }

    func showOnboarding() {
        webLoadError = nil
        authBanner = .none
        isPresentingNativeSettings = false
        mode = .onboarding
    }

    func reloadActiveWebView() {
        webLoadError = nil
        webReloadNonce += 1
    }

    func lockIfEnabled() {
        if biometricLockEnabled, case .live = mode {
            isUnlocked = false
        }
    }

    /// Full local data purge (App Store Guideline 5.1.1).
    func wipeAllLocalData() async {
        let dataTypes = WKWebsiteDataStore.allWebsiteDataTypes()
        await withCheckedContinuation { cont in
            WKWebsiteDataStore.default().removeData(ofTypes: dataTypes, modifiedSince: .distantPast) {
                cont.resume()
            }
        }
        servers = []
        activeServerId = nil
        biometricLockEnabled = false
        isUnlocked = true
        webLoadError = nil
        authBanner = .none
        pendingIncomingServer = nil
        isPresentingNativeSettings = false
        let ud = UserDefaults.standard
        ud.removeObject(forKey: serversKey)
        ud.removeObject(forKey: activeIdKey)
        ud.removeObject(forKey: lockKey)
        mode = .onboarding
    }
}
