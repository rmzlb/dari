import SwiftUI
import UserNotifications

/// Native iOS sheet for managing servers, Face ID biometric lock, APNs status, privacy links & 5.1.1 local data purge.
struct NativeSettingsSheet: View {
    @ObservedObject var store: DariServerStore
    var showCloseButton: Bool = true
    @Environment(\.dismiss) private var dismiss

    @State private var notifStatus = "Inconnu"
    @State private var testResult: String?
    @State private var confirmWipe = false

    var body: some View {
        NavigationStack {
            List {
                // Active server section
                Section("Serveur connecté") {
                    if let srv = store.activeServer {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(srv.name)
                                .font(.headline)
                                .foregroundColor(DariTheme.ink)
                            Text(srv.urlString)
                                .font(.caption.monospaced())
                                .foregroundColor(DariTheme.muted)
                        }
                        .padding(.vertical, 2)
                    }
                    Button {
                        dismiss()
                        store.showOnboarding()
                    } label: {
                        Label("Ajouter ou changer de serveur", systemImage: "server.rack")
                    }
                    if store.activeServer != nil {
                        Button {
                            DariHaptic.impact(.medium)
                            Task {
                                await store.logoutCurrentSession(returnToOnboarding: false)
                                dismiss()
                            }
                        } label: {
                            Label("Se déconnecter de cette session", systemImage: "rectangle.portrait.and.arrow.right")
                                .foregroundColor(DariTheme.amber)
                        }
                    }
                    if store.mode != .demo {
                        Button {
                            dismiss()
                            store.enterDemoMode()
                        } label: {
                            Label("Ouvrir le mode démo hors-ligne", systemImage: "sparkles")
                        }
                    }
                }

                // Native biometric security (Guideline 4.2)
                Section("Sécurité de l'appareil") {
                    Toggle(isOn: Binding(
                        get: { store.biometricLockEnabled },
                        set: { newVal in
                            Task {
                                if newVal {
                                    let ok = await AppLockManager.shared.authenticate(reason: "Activer le verrouillage biométrique pour Dari.")
                                    if ok {
                                        store.biometricLockEnabled = true
                                        DariHaptic.notify(.success)
                                    }
                                } else {
                                    store.biometricLockEnabled = false
                                    store.isUnlocked = true
                                }
                            }
                        }
                    )) {
                        Label("Verrouiller avec \(AppLockManager.shared.biometryLabel)", systemImage: AppLockManager.shared.biometrySymbol)
                    }
                }

                // Native notifications & APNs diagnostics
                Section("Notifications iOS") {
                    HStack {
                        Label("Autorisation", systemImage: "bell.badge")
                        Spacer()
                        Text(notifStatus)
                            .font(.subheadline)
                            .foregroundColor(notifStatus == "Activées" ? DariTheme.green : DariTheme.muted)
                    }

                    HStack {
                        Label("APNs", systemImage: "antenna.radiowaves.left.and.right")
                        Spacer()
                        Text(DariPushStore.shared.apnsToken != nil ? "Enregistré" : "Local uniquement")
                            .font(.subheadline)
                            .foregroundColor(DariPushStore.shared.apnsToken != nil ? DariTheme.green : DariTheme.muted)
                    }

                    Button {
                        Task { await sendLocalTestNotification() }
                    } label: {
                        Label("Tester une alerte iOS", systemImage: "bell.and.waves.left.and.right")
                    }

                    if let testResult {
                        Text(testResult)
                            .font(.caption)
                            .foregroundColor(DariTheme.green)
                    }

                    Button {
                        let target: String
                        if #available(iOS 16.0, *) {
                            target = UIApplication.openNotificationSettingsURLString
                        } else {
                            target = UIApplication.openSettingsURLString
                        }
                        if let u = URL(string: target) {
                            UIApplication.shared.open(u)
                        }
                    } label: {
                        Label("Ouvrir les réglages iOS", systemImage: "gear")
                    }
                }

                // Legal, Support & Privacy (Guideline 5.1.1)
                Section("Confidentialité & Support") {
                    Link(destination: DariServerStore.privacyURL) {
                        Label("Politique de confidentialité", systemImage: "hand.raised")
                    }
                    Link(destination: DariServerStore.supportURL) {
                        Label("Centre d'aide & Support", systemImage: "questionmark.circle")
                    }
                    Link(destination: DariServerStore.repoURL) {
                        Label("Code source ouvert (GitHub)", systemImage: "chevron.left.forwardslash.chevron.right")
                    }
                }

                // Data deletion / disconnect (Guideline 5.1.1)
                Section {
                    Button(role: .destructive) {
                        confirmWipe = true
                    } label: {
                        Label("Déconnecter et effacer les données locales", systemImage: "trash")
                    }
                } footer: {
                    Text("Dari est auto-hébergé et ne collecte aucune donnée personnelle. Cette action supprime les cookies, le cache local et les serveurs enregistrés sur cet iPhone.")
                }
            }
            .navigationTitle("Application Dari")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if showCloseButton {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Fermer") { dismiss() }
                    }
                }
            }
            .confirmationDialog(
                "Effacer toutes les données locales ?",
                isPresented: $confirmWipe,
                titleVisibility: .visible
            ) {
                Button("Effacer et déconnecter", role: .destructive) {
                    Task {
                        await store.wipeAllLocalData()
                        dismiss()
                    }
                }
                Button("Annuler", role: .cancel) {}
            } message: {
                Text("Vos sessions, cookies et adresses de serveurs seront supprimés de cet appareil.")
            }
            .task {
                await refreshNotifStatus()
            }
        }
        .preferredColorScheme(.dark)
    }

    private func refreshNotifStatus() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        switch settings.authorizationStatus {
        case .authorized, .provisional, .ephemeral: notifStatus = "Activées"
        case .denied: notifStatus = "Refusées"
        default: notifStatus = "Non configurées"
        }
    }

    private func sendLocalTestNotification() async {
        let center = UNUserNotificationCenter.current()
        let granted = (try? await center.requestAuthorization(options: [.alert, .badge, .sound])) ?? false
        await refreshNotifStatus()
        guard granted else {
            testResult = "Autorisez les notifications dans Réglages iOS."
            return
        }
        await MainActor.run {
            UIApplication.shared.registerForRemoteNotifications()
        }
        let content = UNMutableNotificationContent()
        content.title = "Dari · Alerte caméra"
        content.subtitle = "Façade · IA locale"
        content.body = "Personne détectée devant le portail (94 %)."
        content.sound = .default
        content.userInfo = ["url": "/#cameras"]

        let req = UNNotificationRequest(identifier: "dari-demo-\(UUID().uuidString)", content: content, trigger: nil)
        try? await center.add(req)
        DariHaptic.notify(.success)
        testResult = "Notification envoyée ✓"
    }
}
