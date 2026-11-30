import Foundation

struct AssistantRoutines: Decodable {
    let routines: [AssistantRoutine]
}

struct AssistantRoutine: Decodable, Identifiable {
    let id: String
    let name: String
    let steps: [AssistantRoutineStep]
}

struct AssistantRoutineSettings: Encodable {
    let name: String
    let steps: [AssistantRoutineStep]
}

struct AssistantRoutineStep: Codable {
    enum Kind: String, Codable { case device, reminder }
    enum Action: String, Codable { case on, off, brightness }
    enum Day: String, Codable, CaseIterable { case today, tomorrow }

    let kind: Kind
    var name: String? = nil
    var action: Action? = nil
    var brightnessPercent: Int? = nil
    var text: String? = nil
    var day: Day? = nil
    var time: String? = nil

    var summary: String {
        if kind == .reminder {
            return "\(text ?? "Reminder") · \(day?.rawValue.capitalized ?? "") \(time ?? "")"
        }
        guard let name else { return "Device" }
        switch action {
        case .on: return "Turn on \(name)"
        case .off: return "Turn off \(name)"
        case .brightness: return "Set \(name) to \(brightnessPercent ?? 0)%"
        case nil: return name
        }
    }
}

struct AssistantOutcome: Decodable {
    let kind: String
    let target: String
    let action: String
    let status: String

    var label: String { status.capitalized }
    var icon: String {
        switch status {
        case "confirmed": "checkmark.circle"
        case "skipped": "minus.circle"
        default: "exclamationmark.circle"
        }
    }
}

struct AssistantRoutineRun: Decodable {
    let reply: String
    let outcomes: [AssistantOutcome]
}

struct AssistantShortcuts: Decodable {
    let shortcuts: [AssistantShortcut]
}

struct AssistantShortcut: Codable, Identifiable {
    enum Kind: String, Codable, CaseIterable {
        case bus, route
        var label: String { self == .bus ? "Bus arrivals" : "Directions" }
        var icon: String { self == .bus ? "bus" : "map" }
    }

    var id: String? = nil
    var name: String
    var kind: Kind
    var stop: String? = nil
    var origin: String? = nil
    var destination: String? = nil
    var mode: CompanionRoute.Mode? = nil

    var summary: String {
        switch kind {
        case .bus: "Elms Road, stop \(stop ?? "C")"
        case .route: "\(origin ?? "") to \(destination ?? "") · \(mode?.label ?? "Directions")"
        }
    }
}

struct AssistantMorningBrief: Decodable {
    struct Brief: Decodable {
        struct Appointment: Decodable {
            let title: String
            let startAt: Date
            let location: String?
        }

        struct Departure: Decodable {
            struct Route: Decodable {
                let origin: String
                let destination: String
                let mode: CompanionRoute.Mode
                let durationMinutes: Double
                let steps: [CompanionRoute.Step]?
            }

            let leaveAt: Date
            let arrivalAt: Date
            let route: Route
        }

        struct Reminder: Decodable {
            let text: String
            let dueAt: Date
        }

        let id: String
        let generatedAt: Date
        let appointment: Appointment?
        let departure: Departure?
        let reminders: [Reminder]
        let notices: [String]
    }

    let brief: Brief?
}

struct AssistantRoomHistory: Decodable {
    struct Bucket: Decodable, Identifiable {
        let at: Date
        let temperatureC: Double?
        let humidityPercent: Double?
        let pressureHpa: Double?
        let sampleCount: Int
        var id: Date { at }
    }

    let days: Int
    let buckets: [Bucket]
}

struct AssistantFollowUps: Decodable {
    let followUps: [AssistantFollowUp]
}

struct AssistantFollowUp: Decodable, Identifiable {
    enum Status: String, Decodable { case pending, overdue, completed }

    let id: String
    let text: String
    let dueAt: Date
    let createdAt: Date
    let status: Status
    let completedAt: Date?
}

struct AssistantActivity: Decodable {
    struct Event: Decodable, Identifiable {
        let id: String
        let at: Date
        let source: String
        let action: String
        let outcomes: [AssistantOutcome]
    }

    let activity: [Event]
}
