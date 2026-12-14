import SwiftUI

/// Native SwiftUI first-launch onboarding & multi-server connection screen.
/// Complies with App Store Guidelines 2.1 (immediate offline Demo Mode) & 4.2 (Bonjour LAN discovery + multi-server management).
struct OnboardingView: View {
    @ObservedObject var store: DariServerStore
    @StateObject private var discovery = LocalDiscovery()

    @State private var urlInput = ""
    @State private var nameInput = ""
    @State private var probing = false
    @State private var probeStatus: ServerProbeResult?
    @State private var errorMessage: String?

    var body: some View {
        ZStack {
            DariTheme.bg.ignoresSafeArea()

            ScrollView(showsIndicators: false) {
                VStack(spacing: 22) {
                    // Header brand mark
                    VStack(spacing: 12) {
                        DariArchMark(size: 68)
                        Text("Dari")
                            .font(.system(size: 32, weight: .bold))
                            .foregroundColor(DariTheme.ink)
                        Text("Votre maison, 100 % locale et souveraine.\nÉnergie solaire, caméras IA et domotique.")
                            .font(.subheadline)
                            .foregroundColor(DariTheme.muted)
                            .multilineTextAlignment(.center)
                    }
                    .padding(.top, 64)

                    // Primary 1-tap Demo Mode CTA (zero friction for App Store reviewers & newcomers)
                    Button {
                        DariHaptic.impact(.medium)
                        store.enterDemoMode()
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: "sparkles")
                                .font(.system(size: 18, weight: .semibold))
                                .foregroundColor(DariTheme.amber)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Explorer en mode démo")
                                    .font(.system(size: 16, weight: .semibold))
                                    .foregroundColor(DariTheme.ink)
                                Text("Tableau interactif complet · 100 % hors-ligne, sans compte")
                                    .font(.caption)
                                    .foregroundColor(DariTheme.muted)
                            }
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundColor(DariTheme.muted)
                        }
                        .padding(16)
                        .background(DariTheme.surface)
                        .overlay(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .stroke(DariTheme.amber.opacity(0.42), lineWidth: 1)
                        )
                        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                    }
                    .buttonStyle(.plain)

                    // Saved servers quick-connect list (when returning to onboarding)
                    if !store.servers.isEmpty {
                        DariCard {
                            VStack(alignment: .leading, spacing: 12) {
                                Text("SERVEURS ENREGISTRÉS")
                                    .font(.caption.weight(.semibold))
                                    .foregroundColor(DariTheme.muted)
                                    .tracking(0.8)

                                ForEach(store.servers) { srv in
                                    HStack(spacing: 12) {
                                        Button {
                                            DariHaptic.impact(.light)
                                            store.selectServer(srv)
                                        } label: {
                                            HStack(spacing: 10) {
                                                Circle()
                                                    .fill(DariTheme.green)
                                                    .frame(width: 8, height: 8)
                                                VStack(alignment: .leading, spacing: 2) {
                                                    Text(srv.name)
                                                        .font(.subheadline.weight(.semibold))
                                                        .foregroundColor(DariTheme.ink)
                                                    Text(srv.urlString)
                                                        .font(.caption.monospaced())
                                                        .foregroundColor(DariTheme.muted)
                                                        .lineLimit(1)
                                                }
                                                Spacer()
                                                Text("Ouvrir")
                                                    .font(.caption.weight(.semibold))
                                                    .foregroundColor(DariTheme.bg)
                                                    .padding(.horizontal, 10)
                                                    .padding(.vertical, 5)
                                                    .background(DariTheme.ink)
                                                    .clipShape(Capsule())
                                            }
                                        }
                                        .buttonStyle(.plain)
                                    }
                                    if srv.id != store.servers.last?.id {
                                        Divider().background(DariTheme.hairline)
                                    }
                                }
                            }
                        }
                    }

                    // Self-hosted server connection card
                    DariCard {
                        VStack(alignment: .leading, spacing: 14) {
                            HStack {
                                Text("CONNECTER VOTRE SERVEUR DARI")
                                    .font(.caption.weight(.semibold))
                                    .foregroundColor(DariTheme.muted)
                                    .tracking(0.8)
                                Spacer()
                                Image(systemName: "server.rack")
                                    .font(.caption)
                                    .foregroundColor(DariTheme.muted)
                            }

                            VStack(alignment: .leading, spacing: 8) {
                                Text("Adresse du serveur")
                                    .font(.caption)
                                    .foregroundColor(DariTheme.muted)
                                TextField(
                                    "",
                                    text: $urlInput,
                                    prompt: Text(verbatim: "https://maison.votre-domaine.fr").foregroundColor(DariTheme.muted)
                                )
                                    .keyboardType(.URL)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .font(.system(size: 16, design: .monospaced))
                                    .foregroundColor(DariTheme.ink)
                                    .padding(12)
                                    .background(DariTheme.surfaceRaised)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                                            .stroke(DariTheme.hairline, lineWidth: 1)
                                    )
                                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                            }

                            VStack(alignment: .leading, spacing: 8) {
                                Text("Nom de la maison (optionnel)")
                                    .font(.caption)
                                    .foregroundColor(DariTheme.muted)
                                TextField("Maison principale", text: $nameInput)
                                    .font(.system(size: 16))
                                    .foregroundColor(DariTheme.ink)
                                    .padding(12)
                                    .background(DariTheme.surfaceRaised)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                                            .stroke(DariTheme.hairline, lineWidth: 1)
                                    )
                                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                            }

                            if let status = probeStatus {
                                HStack(spacing: 8) {
                                    Image(systemName: status.reachable ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                                        .foregroundColor(status.reachable ? DariTheme.green : DariTheme.amber)
                                    Text(status.message)
                                        .font(.caption)
                                        .foregroundColor(status.reachable ? DariTheme.green : DariTheme.amber)
                                }
                            }
                            if let errorMessage {
                                Text(errorMessage)
                                    .font(.caption)
                                    .foregroundColor(DariTheme.red)
                            }

                            HStack(spacing: 10) {
                                Button {
                                    Task { await verifyAndConnect(connectImmediately: true) }
                                } label: {
                                    HStack(spacing: 8) {
                                        if probing {
                                            ProgressView().tint(DariTheme.bg)
                                        }
                                        Text(probing ? "Vérification…" : "Se connecter")
                                            .font(.system(size: 15, weight: .semibold))
                                    }
                                    .foregroundColor(urlInput.trimmingCharacters(in: .whitespaces).isEmpty ? DariTheme.muted : DariTheme.bg)
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 13)
                                    .background(urlInput.trimmingCharacters(in: .whitespaces).isEmpty ? DariTheme.surfaceRaised : DariTheme.ink)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                                            .stroke(DariTheme.hairline, lineWidth: urlInput.trimmingCharacters(in: .whitespaces).isEmpty ? 1 : 0)
                                    )
                                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                                }
                                .disabled(probing || urlInput.trimmingCharacters(in: .whitespaces).isEmpty)
                            }
                        }
                    }

                    // Native Bonjour / mDNS Local Network discovery card
                    DariCard {
                        VStack(alignment: .leading, spacing: 12) {
                            HStack {
                                Label("Découverte réseau local (Wi-Fi)", systemImage: "dot.radiowaves.left.and.right")
                                    .font(.subheadline.weight(.medium))
                                    .foregroundColor(DariTheme.ink)
                                Spacer()
                                Button {
                                    DariHaptic.impact(.light)
                                    if discovery.isScanning {
                                        discovery.stopScan()
                                    } else {
                                        discovery.startScan()
                                    }
                                } label: {
                                    Text(discovery.isScanning ? "Arrêter" : "Scanner")
                                        .font(.caption.weight(.semibold))
                                        .foregroundColor(DariTheme.ink)
                                        .padding(.horizontal, 12)
                                        .padding(.vertical, 6)
                                        .background(DariTheme.surfaceRaised)
                                        .overlay(Capsule().stroke(DariTheme.hairline, lineWidth: 1))
                                        .clipShape(Capsule())
                                }
                            }

                            if discovery.isScanning {
                                HStack(spacing: 8) {
                                    ProgressView().tint(DariTheme.amber)
                                    Text("Recherche Bonjour / mDNS en cours…")
                                        .font(.caption)
                                        .foregroundColor(DariTheme.muted)
                                }
                            } else if let note = discovery.statusNote {
                                Text(note)
                                    .font(.caption)
                                    .foregroundColor(DariTheme.muted)
                            } else {
                                Text("Détectez automatiquement une instance Dari auto-hébergée sur votre réseau local.")
                                    .font(.caption)
                                    .foregroundColor(DariTheme.muted)
                            }

                            ForEach(discovery.discovered) { item in
                                Button {
                                    DariHaptic.impact(.light)
                                    urlInput = item.suggestedURLString
                                    nameInput = item.name
                                } label: {
                                    HStack {
                                        Image(systemName: "wifi")
                                            .foregroundColor(DariTheme.green)
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(item.name)
                                                .font(.subheadline.weight(.medium))
                                                .foregroundColor(DariTheme.ink)
                                            Text(item.suggestedURLString)
                                                .font(.caption.monospaced())
                                                .foregroundColor(DariTheme.muted)
                                        }
                                        Spacer()
                                        Text("Utiliser")
                                            .font(.caption.weight(.semibold))
                                            .foregroundColor(DariTheme.amber)
                                    }
                                    .padding(10)
                                    .background(DariTheme.surfaceRaised)
                                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }

                    // Legal & open-source footer
                    HStack(spacing: 18) {
                        Link("Confidentialité", destination: DariServerStore.privacyURL)
                        Text("·").foregroundColor(DariTheme.muted)
                        Link("Support", destination: DariServerStore.supportURL)
                        Text("·").foregroundColor(DariTheme.muted)
                        Link("Open Source", destination: DariServerStore.repoURL)
                    }
                    .font(.caption)
                    .foregroundColor(DariTheme.muted)
                    .padding(.top, 4)
                    .padding(.bottom, 28)
                }
                .padding(.horizontal, 20)
                .frame(maxWidth: 560)
                .frame(maxWidth: .infinity)
            }
        }
        .preferredColorScheme(.dark)
        .onDisappear {
            discovery.stopScan()
        }
    }

    private func verifyAndConnect(connectImmediately: Bool) async {
        errorMessage = nil
        probeStatus = nil

        guard let url = DariServerStore.normalizeURL(urlInput) else {
            errorMessage = "Adresse invalide. Exemple : https://maison.exemple.fr"
            DariHaptic.notify(.error)
            return
        }

        probing = true
        let res = await store.probeServer(url)
        probing = false
        probeStatus = res

        if res.reachable {
            DariHaptic.notify(.success)
            if connectImmediately {
                store.connect(name: nameInput, url: url)
            }
        } else {
            DariHaptic.notify(.warning)
        }
    }
}
