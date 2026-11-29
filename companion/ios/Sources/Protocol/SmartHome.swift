import Foundation

struct SmartHome: Decodable {
    let configured: Bool
    let devices: [SmartHomeDevice]
}

struct SmartHomeDevice: Decodable, Identifiable {
    enum Kind: String, Decodable { case light, `switch` }
    enum State: String, Decodable {
        case on, off, unavailable
        var label: String { rawValue.capitalized }
    }

    let id: String
    let name: String
    let type: Kind
    let state: State
    let brightnessPercent: Int?
}
