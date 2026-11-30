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

struct SmartHomeCommand: Encodable {
    enum Action: String, Encodable { case on, off, brightness }

    let id: String
    let action: Action
    var brightnessPercent: Int? = nil

    struct Result {
        let snapshot: SmartHome?
        let confirmed: Bool
    }

    func perform(in home: SmartHome?, send: () async throws -> SmartHomeDevice?,
                 read: () async throws -> SmartHome) async throws -> Result {
        do {
            if let acknowledgement = try await send(), matches(acknowledgement) {
                let updated = home.map { current in
                    SmartHome(configured: current.configured, devices: current.devices.map { item in
                        item.id == id ? acknowledgement : item
                    })
                }
                return Result(snapshot: updated, confirmed: true)
            }
        } catch {
            switch (error as? CompanionError)?.statusCode {
            case 502, 504: break
            default:
                let code = (error as? URLError)?.code
                guard code == .timedOut || code == .networkConnectionLost else { throw error }
            }
        }

        // The device may have switched before the bridge returned an error. Read its state without repeating the action.
        try Task.checkCancellation()
        let latest: SmartHome
        do {
            do {
                latest = try await read()
            } catch let error as CompanionError where error.statusCode == 409 {
                try await Task.sleep(for: .milliseconds(500))
                latest = try await read()
            }
        } catch {
            try Task.checkCancellation()
            return Result(snapshot: nil, confirmed: false)
        }
        return Result(snapshot: latest, confirmed: latest.devices.contains(where: matches))
    }

    private func matches(_ item: SmartHomeDevice) -> Bool {
        guard item.id == id else { return false }
        switch action {
        case .on: return item.state == .on
        case .off: return item.state == .off
        case .brightness:
            guard let requested = brightnessPercent, (0...100).contains(requested) else { return false }
            if requested == 0 { return item.state == .off }
            guard item.state == .on, let measured = item.brightnessPercent else { return false }
            return (0...100).contains(measured) && abs(measured - requested) <= 1
        }
    }
}
