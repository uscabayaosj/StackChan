import Foundation

struct PersonalItems: Decodable {
    let notes: [SaoirseNote]
    let reminders: [SaoirseReminder]
}

struct SaoirseNote: Decodable, Identifiable {
    let id: String
    let text: String
    let createdAt: Date
    let updatedAt: Date
}

struct SaoirseReminder: Decodable, Identifiable {
    enum Status: String, Decodable {
        case scheduled, reminded, completed, cancelled, failed

        var label: String {
            switch self {
            case .scheduled: "Scheduled"
            case .reminded: "Reminder sent"
            case .completed: "Completed"
            case .cancelled: "Cancelled"
            case .failed: "Delivery failed"
            }
        }

        var canComplete: Bool { self == .scheduled || self == .reminded || self == .failed }
    }

    let id: String
    let text: String
    let dueAt: Date
    let createdAt: Date
    let status: Status
}
