import Foundation

// Run from companion/ios:
// swiftc Sources/CompanionClient.swift Sources/Protocol/{CompanionNotice,Directions,LeavePlan}.swift Tests/LeavePlanTests.swift -o /tmp/leave-plan-test && /tmp/leave-plan-test
@main
enum LeavePlanTests {
    static func main() throws {
        let id = "734ba933-4908-46c0-b4e3-9edbdce30a8c"
        let json = """
        {"plan":{"id":"\(id)","title":"Dentist","appointmentAt":1795966200000,
          "leaveAt":1795964700000,"arrivalAt":1795965900000,"createdAt":1795964400000,
          "status":"scheduled","route":{"id":"\(id)","createdAt":1795964400000,"expiresAt":1795968000000,
          "origin":"Waterloo","destination":"Borough Market","mode":"walk","durationMinutes":20,
          "steps":[{"instruction":"Walk east"}],"source":"OpenStreetMap"}}}
        """
        let response: LeavePlanResponse = try CompanionClient.decode(Data(json.utf8))
        guard var plan = response.plan else { preconditionFailure("Missing plan") }
        precondition(plan.id == id && plan.title == "Dentist")
        precondition(plan.arrivalAt.timeIntervalSince(plan.leaveAt) == 20 * 60)
        precondition(plan.appointmentAt.timeIntervalSince(plan.arrivalAt) == 5 * 60)
        precondition(plan.status(at: plan.leaveAt) == .scheduled)
        precondition(plan.status(at: plan.appointmentAt) == .expired)
        plan.status = .reminded
        precondition(plan.status(at: plan.appointmentAt) == .reminded)
        precondition(plan.route(at: plan.appointmentAt)?.mapLink(unifiedAppleMaps: true)?.url.host == "maps.apple.com")
        precondition(plan.route(at: plan.route.expiresAt) == nil)

        let wrongRoute = json.replacingOccurrences(of: #""route":{"id":""# + id, with: #""route":{"id":"another"#)
        let mismatch: LeavePlanResponse = try CompanionClient.decode(Data(wrongRoute.utf8))
        precondition(mismatch.plan != nil && mismatch.plan?.route(at: plan.leaveAt) == nil)
        let empty: LeavePlanResponse = try CompanionClient.decode(Data(#"{"plan":null}"#.utf8))
        precondition(empty.plan == nil)

        precondition(CompanionNotice(userInfo: ["kind": "leave-plan", "planId": id])?.destination == .leavePlan(id))
        precondition(CompanionNotice(userInfo: ["kind": "leave-plan", "watchId": id]) == nil)
        precondition(CompanionNotice(userInfo: ["kind": "leave-plan", "planId": "invalid"]) == nil)
        print("Leave on Time date, status, route and notification regressions passed.")
    }
}
