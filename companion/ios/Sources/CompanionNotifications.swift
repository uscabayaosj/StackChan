import Observation
import UIKit
import UserNotifications

@MainActor @Observable
final class CompanionNotifications {
    enum Status: Equatable {
        case off, checking, blocked, foreground, registered, failed(String)
    }

    static let shared = CompanionNotifications()
    var openedNotice: CompanionNotice?
    private(set) var enabled: Bool
    private(set) var status: Status = .off
    private(set) var changing = false

    private let defaults = UserDefaults.standard
    private let center = UNUserNotificationCenter.current()
    private let installationID: String
    private let environment: String?
    private var token: String?
    private var client: CompanionClient?
    private var update: Task<Void, Never>?
    private var changingPairing = false

    private var mayBeRegistered: Bool {
        get { defaults.bool(forKey: "route-alerts.registered") }
        set { defaults.set(newValue, forKey: "route-alerts.registered") }
    }

    private init() {
        enabled = defaults.bool(forKey: "route-alerts.enabled")
        let savedID = defaults.string(forKey: "route-alerts.installation").flatMap(UUID.init(uuidString:))
        installationID = (savedID ?? UUID()).uuidString.lowercased()
        defaults.set(installationID, forKey: "route-alerts.installation")
        let signedEnvironment = Bundle.main.object(forInfoDictionaryKey: "SaoirseAPNSEnvironment") as? String
        environment = ["development", "production"].contains(signedEnvironment ?? "") ? signedEnvironment : nil
    }

    func refresh(using client: CompanionClient?) async {
        guard !changingPairing else { return }
        self.client = client
        await enqueueUpdate()
    }

    func setEnabled(_ value: Bool, using client: CompanionClient) async {
        guard !changing, !changingPairing else { return }
        changing = true
        defer { changing = false }
        enabled = value
        defaults.set(value, forKey: "route-alerts.enabled")
        if !value { center.removeAllPendingNotificationRequests() }
        let authorization = await center.notificationSettings()
        if value && authorization.authorizationStatus == .notDetermined {
            do {
                _ = try await center.requestAuthorization(options: [.alert, .sound])
            } catch {
                status = .failed("iPhone couldn’t request notification permission. Please try again.")
                return
            }
        }
        await refresh(using: client)
    }

    func clearRegistration(using client: CompanionClient) async throws {
        changingPairing = true
        defer { changingPairing = false }
        await update?.value
        if mayBeRegistered { try await removeRegistration(using: client) }
        self.client = nil
        status = .off
        openedNotice = nil
        center.removeAllPendingNotificationRequests()
        center.removeAllDeliveredNotifications()
    }

    func didRegister(_ deviceToken: Data) async {
        token = deviceToken.map { String(format: "%02x", $0) }.joined()
        await enqueueUpdate()
    }

    func didFailToRegister() {
        if enabled && token == nil {
            status = .failed("iPhone couldn’t register for push alerts. Try again.")
        }
    }

    func alertForNewRoute(_ routeID: String) async {
        guard enabled, !changingPairing, status == .foreground, UUID(uuidString: routeID) != nil else { return }
        let content = UNMutableNotificationContent()
        content.title = "Saoirse"
        content.body = "Directions are ready."
        content.sound = .default
        content.userInfo = ["kind": "directions", "routeId": routeID]
        do {
            try await center.add(UNNotificationRequest(identifier: "directions-\(routeID)", content: content, trigger: nil))
        } catch {
            status = .failed("iPhone couldn’t show the route alert. Try again.")
        }
    }

    private func enqueueUpdate() async {
        guard !changingPairing else { return }
        let previous = update
        let next = Task { @MainActor in
            await previous?.value
            guard !changingPairing else { return }
            await updateRegistration()
        }
        update = next
        await next.value
    }

    private func updateRegistration() async {
        guard let client else { status = .off; return }
        do {
            let allowed = if enabled {
                switch (await center.notificationSettings()).authorizationStatus {
                case .authorized, .provisional, .ephemeral: true
                default: false
                }
            } else { false }
            if !allowed {
                if mayBeRegistered { try await removeRegistration(using: client) }
                status = enabled ? .blocked : .off
                return
            }

            if let environment {
                struct Availability: Decodable { let environments: [String] }
                let supported: Availability = try await client.get("notifications")
                if supported.environments.contains(environment) {
                    if let token {
                        mayBeRegistered = true
                        let input = Registration(installationId: installationID, enabled: true, token: token, environment: environment)
                        _ = try await client.send("notifications", method: "POST", body: input)
                        status = .registered
                    } else {
                        status = .checking
                        UIApplication.shared.registerForRemoteNotifications()
                    }
                    return
                }
            }

            if mayBeRegistered { try await removeRegistration(using: client) }
            status = .foreground
        } catch {
            status = .failed(error.localizedDescription)
        }
    }

    private func removeRegistration(using client: CompanionClient) async throws {
        let input = Registration(installationId: installationID, enabled: false, token: nil, environment: nil)
        _ = try await client.send("notifications", method: "POST", body: input)
        mayBeRegistered = false
    }

    private struct Registration: Encodable {
        let installationId: String
        let enabled: Bool
        let token: String?
        let environment: String?
    }
}

final class SaoirseAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
        Task { await CompanionNotifications.shared.didRegister(token) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
        CompanionNotifications.shared.didFailToRegister()
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
                                            willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        guard CompanionNotice(userInfo: notification.request.content.userInfo) != nil,
              await CompanionNotifications.shared.enabled else { return [] }
        return [.banner, .list, .sound]
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
              let notice = CompanionNotice(userInfo: response.notification.request.content.userInfo) else { return }
        await MainActor.run { CompanionNotifications.shared.openedNotice = notice }
    }
}
