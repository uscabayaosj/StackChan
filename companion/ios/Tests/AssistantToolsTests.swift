import Foundation

// Run from companion/ios on macOS:
// xcrun swiftc Sources/CompanionClient.swift Sources/Protocol/{AssistantTools,CompanionNotice,Directions}.swift Tests/AssistantToolsTests.swift -o /tmp/assistant-tools && /tmp/assistant-tools
@main
enum AssistantToolsTests {
    static func main() throws {
        let routine: AssistantRoutines = try decode("""
            {"routines":[{"id":"routine-1","name":"Evening","steps":[
              {"kind":"device","name":"Desk lamp","action":"brightness","brightnessPercent":25},
              {"kind":"reminder","text":"Check the mail","day":"tomorrow","time":"09:30"}
            ]}]}
            """)
        let steps = routine.routines[0].steps
        precondition(steps.map(\.kind) == [.device, .reminder])
        let encoded = try JSONEncoder().encode(AssistantRoutineSettings(name: "Evening", steps: steps))
        let decoded = try JSONSerialization.jsonObject(with: encoded) as? [String: Any]
        let ordered = decoded?["steps"] as? [[String: Any]]
        precondition(ordered?.first?["brightnessPercent"] as? Int == 25)
        precondition(ordered?.last?["time"] as? String == "09:30")
        precondition(ordered?.last?["action"] == nil)

        let outcome: AssistantRoutineRun = try decode("""
            {"reply":"I confirmed one change.","outcomes":[
              {"kind":"device","target":"Desk lamp","action":"brightness","status":"confirmed"},
              {"kind":"reminder","target":"Check the mail","action":"save","status":"skipped"}
            ]}
            """)
        precondition(outcome.outcomes.map(\.label) == ["Confirmed", "Skipped"])

        let shortcuts: AssistantShortcuts = try decode("""
            {"shortcuts":[{"id":"1","name":"My bus","kind":"bus","stop":"J"},
              {"id":"2","name":"Heading home","kind":"route","origin":"Waterloo","destination":"Clapham",
              "mode":"transit"}]}
            """)
        precondition(shortcuts.shortcuts[0].stop == "J" && shortcuts.shortcuts[1].mode == .transit)
        let creation = try JSONEncoder().encode(AssistantShortcut(name: "My bus", kind: .bus, stop: "C"))
        let body = try JSONSerialization.jsonObject(with: creation) as? [String: Any]
        precondition(body?["id"] == nil && body?["origin"] == nil && body?["stop"] as? String == "C")

        let brief: AssistantMorningBrief = try decode("""
            {"brief":{"id":"brief-1","generatedAt":1000,"appointment":{"title":"Meeting","startAt":4000,"location":"Clapham"},
              "departure":{"leaveAt":2000,"arrivalAt":3000,
                "route":{"origin":"Waterloo","destination":"Clapham","mode":"transit","durationMinutes":20,
                "steps":[{"instruction":"Take the train"}]}},
              "reminders":[{"text":"Check the mail","dueAt":5000}],"notices":[]}}
            """)
        precondition(brief.brief?.appointment?.startAt == Date(timeIntervalSince1970: 4))
        precondition(brief.brief?.departure?.route.steps?.first?.instruction == "Take the train")
        let empty: AssistantMorningBrief = try decode(#"{"brief":null}"#)
        precondition(empty.brief == nil)
        let notificationID = UUID().uuidString
        precondition(CompanionNotice(userInfo: ["kind": "morning-brief", "briefId": notificationID])?.destination == .morningBrief(notificationID))
        precondition(CompanionNotice(userInfo: ["kind": "morning-brief", "briefId": "invalid"]) == nil)

        let history: AssistantRoomHistory = try decode("""
            {"days":7,"buckets":[{"at":3600000,"humidityPercent":49.8,"sampleCount":11}]}
            """)
        precondition(history.days == 7 && history.buckets.first?.sampleCount == 11 && history.buckets.first?.temperatureC == nil)

        let followUps: AssistantFollowUps = try decode("""
            {"followUps":[{"id":"1","text":"Reply to Sam","dueAt":2000,"createdAt":1000,"status":"overdue"},
              {"id":"2","text":"Check the mail","dueAt":2000,"createdAt":1000,"status":"completed","completedAt":3000}]}
            """)
        precondition(followUps.followUps.map(\.status) == [.overdue, .completed])
        precondition(followUps.followUps[1].completedAt == Date(timeIntervalSince1970: 3))

        let activity: AssistantActivity = try decode("""
            {"activity":[{"id":"1","at":1000,"source":"routine","action":"Evening","outcomes":[
              {"kind":"device","target":"Desk lamp","action":"brightness","status":"unconfirmed"}
            ]}]}
            """)
        precondition(activity.activity.first?.outcomes.first?.label == "Unconfirmed")
        print("Assistant companion contract checks passed.")
    }

    private static func decode<T: Decodable>(_ json: String) throws -> T {
        try CompanionClient.decode(Data(json.utf8))
    }
}
