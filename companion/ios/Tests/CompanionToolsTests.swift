import Foundation

// Run from companion/ios:
// swiftc Sources/CompanionClient.swift Sources/Protocol/{CompanionNotice,PersonalItems,RoomMonitor,SmartHome}.swift Tests/CompanionToolsTests.swift -o /tmp/companion-tools-test && /tmp/companion-tools-test
@main
enum CompanionToolsTests {
    static func main() throws {
        let id = "734ba933-4908-46c0-b4e3-9edbdce30a8c"
        let items: PersonalItems = try CompanionClient.decode(Data("""
        {"notes":[{"id":"\(id)","text":"Read the book","createdAt":1795964400000,"updatedAt":1795964700000}],
         "reminders":[{"id":"\(id)","text":"Check the room","dueAt":1795968000000,"createdAt":1795964400000,"status":"scheduled"}]}
        """.utf8))
        precondition(items.notes.first?.updatedAt.timeIntervalSince1970 == 1_795_964_700)
        precondition(items.reminders.first?.dueAt.timeIntervalSince1970 == 1_795_968_000)
        precondition(items.reminders.first?.status.canComplete == true)
        precondition(!SaoirseReminder.Status.cancelled.canComplete)

        let room: RoomMonitor = try CompanionClient.decode(Data("""
        {"samples":[{"at":1795964400000,"temperatureC":17.5,"humidityPercent":42},{"at":1795964700000,"pressureHpa":1013.1}],
         "rule":{"id":"\(id)","direction":"below","thresholdC":18,"durationMinutes":15,"status":"watching","since":1795964400000}}
        """.utf8))
        precondition(room.samples.last?.temperatureC == nil)
        precondition(room.samples.last?.pressureHpa == 1013.1)
        precondition(room.rule?.since?.timeIntervalSince1970 == 1_795_964_400)
        precondition(room.rule?.status == .watching && room.rule?.direction == .below)

        let disconnected: SmartHome = try CompanionClient.decode(Data(#"{"configured":false,"devices":[]}"#.utf8))
        precondition(!disconnected.configured && disconnected.devices.isEmpty)
        let connected: SmartHome = try CompanionClient.decode(Data("""
        {"configured":true,"devices":[{"id":"lamp","name":"Lamp","type":"light","state":"on","brightnessPercent":25},
          {"id":"plug","name":"Plug","type":"switch","state":"unavailable"}]}
        """.utf8))
        precondition(connected.devices.first?.brightnessPercent == 25)
        precondition(connected.devices.last?.state == .unavailable && connected.devices.last?.brightnessPercent == nil)

        precondition(CompanionNotice(userInfo: ["kind": "room-monitor", "ruleId": id])?.destination == .roomMonitor(id))
        precondition(CompanionNotice(userInfo: ["kind": "personal-reminder", "reminderId": id])?.destination == .personalReminder(id))
        precondition(CompanionNotice(userInfo: ["kind": "room-monitor", "reminderId": id]) == nil)
        print("Room Monitoring, reminders and notes, Smart Home, and alert routing regressions passed.")
    }
}
