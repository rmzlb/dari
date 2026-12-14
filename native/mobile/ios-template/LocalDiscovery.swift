import Foundation
import Network

struct DiscoveredDariServer: Identifiable, Equatable {
    let id: String
    let name: String
    let host: String
    let port: Int

    var suggestedURLString: String {
        if port == 443 { return "https://\(host)" }
        if port == 80 { return "http://\(host)" }
        return "http://\(host):\(port)"
    }
}

/// Native iOS Bonjour / mDNS scanner (`Network.framework`) for discovering local Dari servers on Wi-Fi.
@MainActor
final class LocalDiscovery: ObservableObject {
    @Published var discovered: [DiscoveredDariServer] = []
    @Published var isScanning = false
    @Published var statusNote: String?

    private var browsers: [NWBrowser] = []
    private var resolvers: [String: NWConnection] = [:]

    func startScan() {
        stopScan()
        discovered = []
        isScanning = true
        statusNote = "Recherche sur le réseau Wi-Fi local…"

        let serviceTypes = ["_dari._tcp", "_http._tcp"]
        for svc in serviceTypes {
            let params = NWParameters()
            params.includePeerToPeer = false
            let browser = NWBrowser(for: .bonjour(type: svc, domain: "local."), using: params)
            browser.stateUpdateHandler = { [weak self] state in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    switch state {
                    case .failed:
                        if self.discovered.isEmpty {
                            self.statusNote = "Accès réseau local indisponible — saisissez votre adresse manuellement."
                        }
                    default:
                        break
                    }
                }
            }
            browser.browseResultsChangedHandler = { [weak self] results, _ in
                Task { @MainActor [weak self] in
                    self?.handleResults(results, serviceType: svc)
                }
            }
            browser.start(queue: .main)
            browsers.append(browser)
        }

        // Stop auto-scanning cleanly after 10 seconds to save battery
        Task { [weak self] in
            try? await Task.sleep(nanoseconds: 10_000_000_000)
            guard let self, self.isScanning else { return }
            self.stopScan()
            if self.discovered.isEmpty {
                self.statusNote = "Aucun serveur détecté automatiquement sur ce Wi-Fi."
            } else {
                self.statusNote = nil
            }
        }
    }

    func stopScan() {
        for b in browsers { b.cancel() }
        browsers.removeAll()
        for (_, c) in resolvers { c.cancel() }
        resolvers.removeAll()
        isScanning = false
    }

    private func handleResults(_ results: Set<NWBrowser.Result>, serviceType: String) {
        for result in results {
            guard case let .service(name, type, domain, _) = result.endpoint else { continue }
            let lower = name.lowercased()
            // For generic _http._tcp only surface Dari / Maison instances so we don't spam printers
            if serviceType == "_http._tcp" && !lower.contains("dari") && !lower.contains("maison") {
                continue
            }
            let key = "\(name).\(type).\(domain)"
            if discovered.contains(where: { $0.id == key }) || resolvers[key] != nil { continue }

            let conn = NWConnection(to: result.endpoint, using: .tcp)
            resolvers[key] = conn
            conn.stateUpdateHandler = { [weak self] state in
                guard case .ready = state else { return }
                let endpoint = conn.currentPath?.remoteEndpoint
                conn.cancel()
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    self.resolvers.removeValue(forKey: key)
                    if case let .hostPort(host, port) = endpoint {
                        let rawHost = "\(host)".split(separator: "%").first.map(String.init) ?? "\(host)"
                        let entry = DiscoveredDariServer(
                            id: key,
                            name: name,
                            host: rawHost,
                            port: Int(port.rawValue)
                        )
                        if !self.discovered.contains(entry) {
                            self.discovered.append(entry)
                            self.statusNote = nil
                        }
                    }
                }
            }
            conn.start(queue: .main)
        }
    }
}
