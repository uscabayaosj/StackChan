import Foundation
import Observation

@MainActor @Observable
final class CompanionResource<Value: Decodable> {
    let path: String
    private let query: [URLQueryItem]
    private(set) var value: Value?
    private(set) var problem: String?
    var updating: Bool { updateID != nil }
    private var client: CompanionClient?
    private var revision = 0
    private var updateID: UUID?

    init(_ path: String, query: [URLQueryItem] = []) {
        self.path = path
        self.query = query
    }

    func refresh(using client: CompanionClient?) async {
        if self.client != client {
            revision += 1
            value = nil
            problem = nil
            updateID = nil
            self.client = client
        }
        guard let client, !updating else { return }
        await read(using: client)
    }

    func perform(using client: CompanionClient?, _ operation: (CompanionClient) async throws -> Void) async throws {
        try await perform(using: client, readAfter: true) { client, _ in
            try await operation(client)
            return nil
        }
    }

    func perform(using client: CompanionClient?, replacing operation: (CompanionClient, Value?) async throws -> Value?) async throws {
        try await perform(using: client, readAfter: false, operation)
    }

    private func perform(using client: CompanionClient?, readAfter: Bool,
                         _ operation: (CompanionClient, Value?) async throws -> Value?) async throws {
        guard let client, client == self.client else { throw CompanionError.message("Open this page again to connect to Saoirse.") }
        guard !updating else { throw CompanionError.message("Wait for the current update to finish.") }
        let update = UUID()
        updateID = update
        revision += 1
        problem = nil
        defer { if updateID == update { updateID = nil } }
        let replacement = try await operation(client, value)
        guard updateID == update, !Task.isCancelled else { throw CancellationError() }
        if let replacement {
            value = replacement
        } else if readAfter {
            await read(using: client)
        }
    }

    private func read(using client: CompanionClient) async {
        revision += 1
        let requestedAt = revision
        do {
            let response = try await client.getData(path, query: query)
            guard !Task.isCancelled, client == self.client, requestedAt == revision else { return }
            value = try CompanionClient.decode(response)
            problem = nil
        } catch {
            guard !Task.isCancelled, client == self.client, requestedAt == revision else { return }
            problem = error.localizedDescription
        }
    }
}
