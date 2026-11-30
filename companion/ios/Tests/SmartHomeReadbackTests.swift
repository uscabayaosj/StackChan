import Foundation

// Run from companion/ios on macOS:
// xcrun swiftc Sources/CompanionClient.swift Sources/Protocol/SmartHome.swift Tests/SmartHomeReadbackTests.swift -o /tmp/smart-home-readback && /tmp/smart-home-readback
@main
enum SmartHomeReadbackTests {
    static func main() async throws {
        let on = SmartHomeDevice(id: "switch.bedroom_1", name: "Bedroom outlet 1", type: .switch,
                                 state: .on, brightnessPercent: nil)
        let off = SmartHomeDevice(id: on.id, name: on.name, type: on.type, state: .off, brightnessPercent: nil)
        let unavailable = SmartHomeDevice(id: on.id, name: on.name, type: on.type,
                                          state: .unavailable, brightnessPercent: nil)
        let other = SmartHomeDevice(id: "switch.bedroom_2", name: "Bedroom outlet 2", type: .switch,
                                    state: .on, brightnessPercent: nil)
        let initial = SmartHome(configured: true, devices: [off, other])
        let command = SmartHomeCommand(id: on.id, action: .on)

        let acknowledgement = try await command.perform(in: initial) {
            on
        } read: {
            preconditionFailure("A validated POST readback must not queue a second bridge request.")
        }
        precondition(acknowledgement.confirmed)
        precondition(acknowledgement.snapshot?.devices.map(\.id) == [on.id, other.id])
        precondition(acknowledgement.snapshot?.devices.map(\.state) == [.on, .on])

        var posts = 0
        var reads = 0
        let delayed = try await command.perform(in: initial) {
            posts += 1
            throw CompanionError.httpResponse(502, "The home bridge could not confirm the device state.")
        } read: {
            reads += 1
            return SmartHome(configured: true, devices: [on, other])
        }
        precondition(posts == 1 && reads == 1 && delayed.confirmed)
        precondition(delayed.snapshot?.devices.first?.state == .on)

        let turnOff = SmartHomeCommand(id: on.id, action: .off)
        let restored = try await turnOff.perform(in: delayed.snapshot) {
            nil
        } read: {
            initial
        }
        precondition(restored.confirmed && restored.snapshot?.devices.first?.state == .off)

        let mismatch = try await command.perform(in: initial) {
            throw CompanionError.httpResponse(504, "No reply from bridge.")
        } read: {
            SmartHome(configured: true, devices: [unavailable, other])
        }
        precondition(!mismatch.confirmed && mismatch.snapshot?.devices.first?.state == .unavailable)

        do {
            _ = try await command.perform(in: initial) {
                throw CompanionError.httpResponse(409, "The home bridge is finishing another request.")
            } read: {
                preconditionFailure("A rejected POST must not turn into a claimed success.")
            }
            preconditionFailure("The actual rejection must reach the user.")
        } catch let error as CompanionError {
            precondition(error.statusCode == 409)
        }

        posts = 0
        reads = 0
        let disconnected = try await command.perform(in: initial) {
            posts += 1
            throw URLError(.networkConnectionLost)
        } read: {
            reads += 1
            if reads == 1 { throw CompanionError.httpResponse(409, "Bridge busy.") }
            return SmartHome(configured: true, devices: [on, other])
        }
        precondition(posts == 1 && reads == 2 && disconnected.confirmed)

        let lamp = SmartHomeDevice(id: "light.desk", name: "Desk lamp", type: .light,
                                   state: .on, brightnessPercent: 31)
        let brightness = SmartHomeCommand(id: lamp.id, action: .brightness, brightnessPercent: 30)
        let rounded = try await brightness.perform(in: SmartHome(configured: true, devices: [lamp])) {
            lamp
        } read: {
            preconditionFailure("Home Assistant brightness can round by one percentage point.")
        }
        precondition(rounded.confirmed)
        print("Smart Home command readback regression checks passed.")
    }
}
