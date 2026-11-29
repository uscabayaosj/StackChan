import Foundation

struct BusWatchResponse: Decodable {
    let watch: BusWatch?
}

struct BusWatch: Decodable, Identifiable {
    enum Stop: String, Decodable { case C, J }
    enum Status: String, Decodable { case active, notified, expired, cancelled, failed }

    struct Arrival: Decodable {
        let line: String
        let destination: String
        let expectedAt: Date
    }

    let id: String
    let stopLetter: Stop
    let line: String?
    let leadMinutes: Int
    let createdAt: Date
    let expiresAt: Date
    var status: Status
    let arrival: Arrival?

    func status(at date: Date) -> Status {
        status == .active && expiresAt <= date ? .expired : status
    }
}
