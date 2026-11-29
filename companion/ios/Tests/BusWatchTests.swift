import Foundation

// Run from companion/ios with the existing companion client for millisecond date decoding.
// swiftc Sources/CompanionClient.swift Sources/Protocol/{BusWatch,CompanionNotice}.swift Tests/BusWatchTests.swift -o /tmp/bus-watch-test && /tmp/bus-watch-test
@main
enum BusWatchTests {
    static func main() throws {
        let watchID = "734ba933-4908-46c0-b4e3-9edbdce30a8c"
        let input = Data("""
        {"watch":{"id":"\(watchID)","stopLetter":"J","line":"137","leadMinutes":5,
          "createdAt":1795964400000,"expiresAt":1795966200000,"status":"active"}}
        """.utf8)
        let response: BusWatchResponse = try CompanionClient.decode(input)
        guard var watch = response.watch else { preconditionFailure("Missing Bus Watch") }
        precondition(watch.stopLetter == .J && watch.line == "137" && watch.leadMinutes == 5)
        precondition(watch.arrival == nil)
        precondition(watch.expiresAt.timeIntervalSince(watch.createdAt) == 30 * 60)
        precondition(watch.status(at: watch.expiresAt.addingTimeInterval(-1)) == .active)
        precondition(watch.status(at: watch.expiresAt) == .expired)
        watch.status = .notified
        precondition(watch.status(at: watch.expiresAt) == .notified)

        let completed = Data("""
        {"watch":{"id":"\(watchID)","stopLetter":"C","leadMinutes":5,
          "createdAt":1795964400000,"expiresAt":1795966200000,"status":"notified",
          "arrival":{"line":"137","destination":"Streatham Hill","expectedAt":1795964700000}}}
        """.utf8)
        let result: BusWatchResponse = try CompanionClient.decode(completed)
        precondition(result.watch?.stopLetter == .C && result.watch?.line == nil)
        precondition(result.watch?.arrival?.destination == "Streatham Hill")
        precondition(result.watch?.arrival?.expectedAt.timeIntervalSince1970 == 1_795_964_700)
        let empty: BusWatchResponse = try CompanionClient.decode(Data(#"{"watch":null}"#.utf8))
        precondition(empty.watch == nil)

        precondition(CompanionNotice(userInfo: ["kind": "bus-watch", "watchId": watchID])?.destination == .busWatch(watchID))
        precondition(CompanionNotice(userInfo: ["kind": "bus-watch", "routeId": watchID]) == nil)
        precondition(CompanionNotice(userInfo: ["kind": "bus-watch", "watchId": "invalid"]) == nil)
        print("Bus Watch date, status and notification regressions passed.")
    }
}
