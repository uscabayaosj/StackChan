import Foundation

struct CompanionNotice: Identifiable, Sendable {
    enum Destination: Equatable, Sendable {
        case directions(String)
        case busWatch(String)
        case leavePlan(String)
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
        default:
            return nil
        }
    }
}
