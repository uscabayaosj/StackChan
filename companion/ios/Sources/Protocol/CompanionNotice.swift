import Foundation

struct CompanionNotice: Identifiable, Sendable {
    enum Destination: Equatable, Sendable {
        case directions(String)
        case busWatch(String)
        case leavePlan(String)
        case roomMonitor(String)
        case personalReminder(String)
        case morningBrief(String)
    }

    let id = UUID()
    let destination: Destination

    init?(userInfo: [AnyHashable: Any]) {
        switch userInfo["kind"] as? String {
        case "directions":
            guard let routeID = userInfo["routeId"] as? String, UUID(uuidString: routeID) != nil else { return nil }
            destination = .directions(routeID)
        case "bus-watch":
            guard let watchID = userInfo["watchId"] as? String, UUID(uuidString: watchID) != nil else { return nil }
            destination = .busWatch(watchID)
        case "leave-plan":
            guard let planID = userInfo["planId"] as? String, UUID(uuidString: planID) != nil else { return nil }
            destination = .leavePlan(planID)
        case "room-monitor":
            guard let ruleID = userInfo["ruleId"] as? String, UUID(uuidString: ruleID) != nil else { return nil }
            destination = .roomMonitor(ruleID)
        case "personal-reminder":
            guard let reminderID = userInfo["reminderId"] as? String, UUID(uuidString: reminderID) != nil else { return nil }
            destination = .personalReminder(reminderID)
        case "morning-brief":
            guard let briefID = userInfo["briefId"] as? String, UUID(uuidString: briefID) != nil else { return nil }
            destination = .morningBrief(briefID)
        default:
            return nil
        }
    }
}
