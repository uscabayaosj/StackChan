import Foundation

struct RoomMonitor: Decodable {
    let samples: [RoomSample]
    let rule: RoomRule?
}

struct RoomSample: Decodable, Identifiable {
    let at: Date
    let temperatureC: Double?
    let humidityPercent: Double?
    let pressureHpa: Double?

    var id: Date { at }
}

struct RoomRule: Decodable, Identifiable {
    enum Direction: String, Codable, CaseIterable {
        case below, above
        var label: String { rawValue.capitalized }
    }

    enum Status: String, Decodable {
        case watching, notified, cancelled, failed
        var label: String {
            switch self {
            case .watching: "Watching"
            case .notified: "Alert sent"
            case .cancelled: "Cancelled"
            case .failed: "Alert failed"
            }
        }
    }

    let id: String
    let direction: Direction
    let thresholdC: Double
    let durationMinutes: Int
    let status: Status
    let since: Date?
}
