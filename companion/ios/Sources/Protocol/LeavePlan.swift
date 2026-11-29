import Foundation

struct LeavePlanResponse: Decodable {
    let plan: LeavePlan?
}

struct LeavePlan: Decodable, Identifiable {
    enum Status: String, Decodable { case scheduled, reminded, cancelled, expired, failed }

    let id: String
    let title: String
    let appointmentAt: Date
    let leaveAt: Date
    let arrivalAt: Date
    let createdAt: Date
    var status: Status
    let route: CompanionRoute

    func status(at date: Date) -> Status {
        status == .scheduled && appointmentAt <= date ? .expired : status
    }

    func route(at date: Date) -> CompanionRoute? {
        route.id == id && date < route.expiresAt ? route : nil
    }
}
