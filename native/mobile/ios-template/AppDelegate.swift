import UIKit
import UserNotifications
import Capacitor

/// Capacitor 9 SwiftUI `@UIApplicationDelegateAdaptor` delegate.
/// Handles APNs token registration, foreground banner presentation, and notification deep-links.
class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        let center = UNUserNotificationCenter.current()
        center.delegate = self

        // Register silently on every launch if notifications are already authorized
        center.getNotificationSettings { settings in
            if settings.authorizationStatus == .authorized {
                DispatchQueue.main.async {
                    application.registerForRemoteNotifications()
                }
            }
        }
        return true
    }

    func application(
        _ application: UIApplication,
        configurationForConnecting connectingSceneSession: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: connectingSceneSession.role)
        configuration.delegateClass = SceneDelegate.self
        return configuration
    }

    func application(
        _ application: UIApplication,
        supportedInterfaceOrientationsFor window: UIWindow?
    ) -> UIInterfaceOrientationMask {
        ApplicationDelegateProxy.shared.application(application, supportedInterfaceOrientationsFor: window)
    }

    // MARK: - APNs Remote Notifications

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
        DariPushStore.shared.setApnsToken(hex)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        NSLog("[Dari] APNs registration unavailable: %@", error.localizedDescription)
    }

    // MARK: - UNUserNotificationCenterDelegate

    /// Show rich banners with sound even when Dari is open in foreground
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .list, .sound, .badge])
    }

    /// Route notification taps (both remote APNs and local banners) directly into the event replay
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let userInfo = response.notification.request.content.userInfo
        var url: String?
        var homeId: String?

        if let dari = userInfo["dari"] as? [String: Any] {
            url = dari["url"] as? String
            homeId = dari["home_id"] as? String
        }
        if url == nil { url = userInfo["url"] as? String }
        if homeId == nil { homeId = userInfo["homeId"] as? String }

        DariPushStore.shared.enqueueDeepLink(url: url ?? "/#notifs", homeId: homeId)
        completionHandler()
    }
}
