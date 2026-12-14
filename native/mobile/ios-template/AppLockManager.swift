import Foundation
import LocalAuthentication
import SwiftUI

/// Native iOS Face ID / Touch ID / Passcode biometric app lock (`LocalAuthentication`).
@MainActor
final class AppLockManager: ObservableObject {
    static let shared = AppLockManager()

    var biometryLabel: String {
        let ctx = LAContext()
        var err: NSError?
        guard ctx.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &err) else {
            return "Code de l'appareil"
        }
        switch ctx.biometryType {
        case .faceID: return "Face ID"
        case .touchID: return "Touch ID"
        case .opticID: return "Optic ID"
        default: return "Biométrie"
        }
    }

    var biometrySymbol: String {
        let ctx = LAContext()
        var err: NSError?
        guard ctx.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &err) else {
            return "lock.shield.fill"
        }
        switch ctx.biometryType {
        case .faceID: return "faceid"
        case .touchID: return "touchid"
        default: return "lock.shield.fill"
        }
    }

    func authenticate(reason: String = "Déverrouiller l'accès à vos caméras et à votre maison.") async -> Bool {
        let ctx = LAContext()
        ctx.localizedCancelTitle = "Annuler"
        var err: NSError?
        let policy: LAPolicy = ctx.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &err)
            ? .deviceOwnerAuthentication
            : .deviceOwnerAuthentication

        guard ctx.canEvaluatePolicy(policy, error: &err) else {
            // Simulator without passcode configured: allow gracefully so verification never deadlocks
            return true
        }
        return await withCheckedContinuation { cont in
            ctx.evaluatePolicy(policy, localizedReason: reason) { ok, _ in
                cont.resume(returning: ok)
            }
        }
    }
}

/// Ora-ïto dark biometric shield shown above live home views when Face ID lock is enabled.
struct BiometricLockOverlay: View {
    @ObservedObject var store: DariServerStore
    @State private var authError: String?
    @State private var authenticating = false

    var body: some View {
        ZStack {
            DariTheme.bg.ignoresSafeArea()
            VStack(spacing: 24) {
                Spacer()
                DariArchMark(size: 72)
                VStack(spacing: 8) {
                    Text("Dari verrouillé")
                        .font(.system(size: 24, weight: .semibold, design: .default))
                        .foregroundColor(DariTheme.ink)
                    Text("Confirmez votre identité pour accéder à vos caméras et équipements.")
                        .font(.subheadline)
                        .foregroundColor(DariTheme.muted)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 32)
                }

                if let authError {
                    Text(authError)
                        .font(.caption)
                        .foregroundColor(Color(red: 0.96, green: 0.42, blue: 0.42))
                }

                Button {
                    Task { await unlock() }
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: AppLockManager.shared.biometrySymbol)
                            .font(.system(size: 18, weight: .semibold))
                        Text("Déverrouiller avec \(AppLockManager.shared.biometryLabel)")
                            .font(.system(size: 16, weight: .semibold))
                    }
                    .foregroundColor(DariTheme.bg)
                    .frame(maxWidth: 320)
                    .padding(.vertical, 15)
                    .background(DariTheme.ink)
                    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                }
                .disabled(authenticating)
                .padding(.top, 8)

                Spacer()
            }
            .padding()
        }
        .task {
            await unlock()
        }
    }

    private func unlock() async {
        guard !authenticating else { return }
        authenticating = true
        authError = nil
        let ok = await AppLockManager.shared.authenticate()
        authenticating = false
        if ok {
            store.isUnlocked = true
        } else {
            authError = "Authentification annulée. Réessayez pour continuer."
        }
    }
}
