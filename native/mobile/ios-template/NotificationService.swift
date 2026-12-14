import UserNotifications
import Foundation

/// UNNotificationServiceExtension attaching signed Dari camera snapshots (#22c55e AI reticles)
/// onto remote APNs push banners on the iPhone lock screen and Apple Watch.
final class NotificationService: UNNotificationServiceExtension {

    private let lock = NSLock()
    private var delivered = false
    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var bestAttemptContent: UNMutableNotificationContent?

    private func deliverOnce(_ content: UNNotificationContent) {
        lock.lock()
        guard !delivered else {
            lock.unlock()
            return
        }
        delivered = true
        let handler = contentHandler
        contentHandler = nil
        lock.unlock()
        handler?(content)
    }

    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        lock.lock()
        self.delivered = false
        self.contentHandler = contentHandler
        let mutable = request.content.mutableCopy() as? UNMutableNotificationContent
        self.bestAttemptContent = mutable
        lock.unlock()

        guard let content = mutable else {
            deliverOnce(request.content)
            return
        }

        guard let dari = content.userInfo["dari"] as? [String: Any],
              let rawUrl = dari["image_url"] as? String,
              let url = URL(string: rawUrl),
              url.scheme?.lowercased() == "https"
        else {
            deliverOnce(content)
            return
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 6
        cfg.timeoutIntervalForResource = 8
        let session = URLSession(configuration: cfg)

        session.downloadTask(with: url) { [weak self] tmpUrl, response, error in
            defer { session.finishTasksAndInvalidate() }
            guard error == nil,
                  let tmpUrl = tmpUrl,
                  let http = response as? HTTPURLResponse,
                  (200...299).contains(http.statusCode)
            else {
                self?.deliverOnce(content)
                return
            }

            let ctype = http.value(forHTTPHeaderField: "Content-Type")?.lowercased() ?? ""
            let ext = ctype.contains("png") ? "png" : "jpg"
            let dest = FileManager.default.temporaryDirectory
                .appendingPathComponent("dari-push-\(UUID().uuidString).\(ext)")
            do {
                try FileManager.default.moveItem(at: tmpUrl, to: dest)
                let attachment = try UNNotificationAttachment(identifier: "dari-snapshot", url: dest, options: nil)
                content.attachments = [attachment]
            } catch {
                // Deliver text banner cleanly even if attachment fails
            }
            self?.deliverOnce(content)
        }.resume()
    }

    override func serviceExtensionTimeWillExpire() {
        lock.lock()
        let fallback = bestAttemptContent
        lock.unlock()
        if let content = fallback {
            deliverOnce(content)
        }
    }
}
