import Foundation
import Security
import UserNotifications

final class NotificationService: UNNotificationServiceExtension {
  private static let appGroupId = "group.com.nxinbox.mobile"
  private static let keychainService = "com.nxinbox.mobile"
  private static let keychainAccessGroup: String? = {
    let raw = (Bundle.main.object(forInfoDictionaryKey: "NxKeychainAccessGroup") as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    return raw?.isEmpty == false ? raw : nil
  }()
  private static let timeoutSec: TimeInterval = 4.0

  private let stateLock = NSLock()
  private var contentHandler: ((UNNotificationContent) -> Void)?
  private var bestAttemptContent: UNMutableNotificationContent?
  private var activeTask: URLSessionDataTask?

  private func deliverOnce(_ content: UNNotificationContent) {
    stateLock.lock()
    let handler = contentHandler
    contentHandler = nil
    activeTask = nil
    stateLock.unlock()
    handler?(content)
  }

  override func didReceive(
    _ request: UNNotificationRequest,
    withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
  ) {
    let mutable = (request.content.mutableCopy() as? UNMutableNotificationContent) ?? UNMutableNotificationContent()
    stateLock.lock()
    self.contentHandler = contentHandler
    self.bestAttemptContent = mutable
    stateLock.unlock()

    let payload = Self.extractPayload(from: request.content.userInfo)
    let event = payload["event"] ?? ""
    let resourceId = payload["resourceId"] ?? ""
    Self.applyFallback(to: mutable, event: event)

    let zeroBodyOnly = UserDefaults(suiteName: Self.appGroupId)?.object(forKey: "zeroBodyOnly") as? Bool ?? true
    guard !zeroBodyOnly, !event.isEmpty, event != "push.test", !resourceId.isEmpty,
          let baseUrl = Self.readKeychainString(account: "nx.active.baseUrl"),
          let token = Self.readKeychainString(account: "nx.active.sessionToken"), token.hasPrefix("nxs_"),
          let url = Self.previewUrl(baseUrl: baseUrl, event: event, resourceId: resourceId, mailboxId: payload["mailboxId"]) else {
      deliverOnce(mutable)
      return
    }

    var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: Self.timeoutSec)
    req.setValue("application/json", forHTTPHeaderField: "Accept")
    req.setValue(token, forHTTPHeaderField: "X-Nx-Session")

    let cfg = URLSessionConfiguration.ephemeral
    cfg.timeoutIntervalForRequest = Self.timeoutSec
    cfg.timeoutIntervalForResource = Self.timeoutSec
    cfg.urlCache = nil

    let session = URLSession(configuration: cfg)
    let task = session.dataTask(with: req) { [weak self] data, response, error in
      defer { session.finishTasksAndInvalidate() }
      guard let self else { return }
      if error == nil, let http = response as? HTTPURLResponse, http.statusCode == 200, let data,
         let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        if let title = json["title"] as? String, !title.isEmpty { mutable.title = title }
        let subtitle = (json["subtitle"] as? String) ?? ""
        let subject = (json["subjectPreview"] as? String) ?? ""
        if !subtitle.isEmpty { mutable.subtitle = subtitle }
        if !subject.isEmpty {
          mutable.body = subtitle.isEmpty ? subject : "\(subtitle) · \(subject)"
        } else if !subtitle.isEmpty {
          mutable.body = subtitle
        }
      }
      self.deliverOnce(mutable)
    }
    stateLock.lock()
    activeTask = task
    stateLock.unlock()
    task.resume()
  }

  override func serviceExtensionTimeWillExpire() {
    stateLock.lock()
    let task = activeTask
    let content = bestAttemptContent
    stateLock.unlock()
    task?.cancel()
    if let content { deliverOnce(content) }
  }

  private static func previewUrl(baseUrl: String, event: String, resourceId: String, mailboxId: String?) -> URL? {
    let base = baseUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    guard var comps = URLComponents(string: "\(base)/api/mobile/notify-preview") else { return nil }
    var items = [
      URLQueryItem(name: "event", value: event),
      URLQueryItem(name: "id", value: resourceId),
      URLQueryItem(name: "includeSubject", value: "1"),
    ]
    if let mailboxId, !mailboxId.isEmpty { items.append(URLQueryItem(name: "mailboxId", value: mailboxId)) }
    comps.queryItems = items
    return comps.url
  }

  private static func extractPayload(from userInfo: [AnyHashable: Any]) -> [String: String] {
    let source = (userInfo["event"] != nil ? userInfo : userInfo["data"] as? [AnyHashable: Any]) ?? [:]
    return ["event", "resourceId", "mailboxId"].reduce(into: [:]) { acc, key in
      if let val = source[key] as? String { acc[key] = val }
    }
  }

  private static func applyFallback(to content: UNMutableNotificationContent, event: String) {
    content.sound = .default
    switch event {
    case "draft.prepared":
      (content.title, content.body) = ("AI 已起草邮件", "有一封新的待确认外发草稿，点击前往发信闸门核对。")
    case "approval.requested":
      (content.title, content.body) = ("有邮件待你确认发送", "同事发来跨人外发审批请求，点击前往闸门审核。")
    case "draft.expiring":
      (content.title, content.body) = ("待确认草稿即将过期", "发信闸门草稿即将到期，请及时处理以免失效。")
    case "mail.received":
      (content.title, content.body) = ("收到新邮件", "你的邮箱有新邮件到达，打开应用查看详情。")
    default:
      (content.title, content.body) = ("Nx Inbox 提醒", "有一条新通知，请打开应用查看。")
    }
  }

  private static func readKeychainString(account: String) -> String? {
    guard let accessGroup = keychainAccessGroup else {
      return nil
    }
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: keychainService,
      kSecAttrAccessGroup as String: accessGroup,
      kSecAttrAccount as String: account,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var item: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
    return String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
  }
}
