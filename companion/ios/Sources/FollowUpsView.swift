import SwiftUI

struct FollowUpsView: View {
    let device: CompanionState
    @State private var resource = CompanionResource<AssistantFollowUps>("follow-ups")
    @State private var editor: FollowUpEditRequest?
    @State private var operationError: String?

    var body: some View {
        AssistantPage(title: "Follow-ups", device: device, resource: resource, operationError: $operationError) { data in
            let open = data.followUps.filter { $0.status != .completed }
            let completed = data.followUps.filter { $0.status == .completed }
            Section("Open") {
                if open.isEmpty { Text("No open follow-ups.").foregroundStyle(.secondary) }
                ForEach(open) { item in
                    DisclosureGroup {
                        Button("Mark complete", systemImage: "checkmark.circle") { Task { await complete(item) } }
                            .disabled(resource.updating)
                    } label: {
                        summary(item)
                    }
                }
                Button("New follow-up", systemImage: "plus") { editor = FollowUpEditRequest() }
                    .disabled(resource.updating)
            }
            .listRowBackground(SaoirseTheme.surface)
            if !completed.isEmpty {
                Section("Completed") {
                    ForEach(completed) { summary($0) }
                }
                .listRowBackground(SaoirseTheme.surface)
            }
        }
        .sheet(item: $editor) { _ in
            FollowUpEditor { text, time in
                struct Request: Encodable { let text: String; let dueAt: Int64 }
                operationError = nil
                try await resource.perform(using: device.client) { client in
                    _ = try await client.send(resource.path, method: "POST",
                                              body: Request(text: text, dueAt: Int64(time.timeIntervalSince1970 * 1_000)))
                }
            }
        }
        .onChange(of: device.pairing) { editor = nil }
    }

    private func summary(_ item: AssistantFollowUp) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(item.text)
            if item.status == .overdue {
                Label("Overdue", systemImage: "clock.badge.exclamationmark")
                    .font(.subheadline).foregroundStyle(.red)
            }
            let date = item.completedAt ?? item.dueAt
            Text(date.formatted(date: .abbreviated, time: .shortened))
                .font(.subheadline).foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
    }

    private func complete(_ item: AssistantFollowUp) async {
        struct Completion: Encodable { let status = "completed" }
        operationError = nil
        do {
            try await resource.perform(using: device.client) { client in
                _ = try await client.send(resource.path, method: "PATCH",
                                          query: [.init(name: "id", value: item.id)], body: Completion())
            }
        } catch is CancellationError {
            return
        } catch {
            operationError = error.localizedDescription
        }
    }
}

private struct FollowUpEditRequest: Identifiable { let id = UUID() }

private struct FollowUpEditor: View {
    let save: (String, Date) async throws -> Void
    @State private var text = ""
    @State private var dueAt = Date.now.addingTimeInterval(3_600)
    private let dateRange = Date.now...Date.now.addingTimeInterval(90 * 86_400)

    private var content: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        AssistantEditor(title: "New follow-up", canSave: (1...500).contains(content.utf16.count)) {
            guard dueAt > .now else { throw CompanionError.message("Choose a future time.") }
            try await save(content, dueAt)
        } fields: {
            Section {
                TextField("Follow-up", text: $text, axis: .vertical).lineLimit(3...8)
                DatePicker("Due", selection: $dueAt, in: dateRange)
            }
            .listRowBackground(SaoirseTheme.surface)
        }
    }
}
