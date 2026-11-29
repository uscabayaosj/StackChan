import SwiftUI

struct PersonalItemsView: View {
    let device: CompanionState
    var notifiedReminderID: String? = nil

    @State private var resource = CompanionResource<PersonalItems>("personal-items")
    @State private var editor: Draft?
    @State private var removal: Removal?
    @State private var operationError: String?

    var body: some View {
        ScrollViewReader { scroll in
            List {
                if device.client == nil {
                    Section { Text("Pair Saoirse to see your reminders and notes.") }
                        .listRowBackground(SaoirseTheme.surface)
                } else if let items = resource.value {
                    Section("Reminders") {
                        if let notifiedReminderID, !items.reminders.contains(where: { $0.id == notifiedReminderID }) {
                            Text("This reminder is no longer available.").foregroundStyle(.secondary)
                        }
                        if items.reminders.isEmpty { Text("No reminders yet.").foregroundStyle(.secondary) }
                        ForEach(items.reminders) { reminder in
                            reminderRow(reminder)
                                .id(reminder.id)
                                .listRowBackground(reminder.id == notifiedReminderID ? SaoirseTheme.action.opacity(0.12) : SaoirseTheme.surface)
                        }
                        Button("New reminder", systemImage: "plus") { editor = Draft(kind: .reminder) }
                            .disabled(resource.updating)
                    }
                    .listRowBackground(SaoirseTheme.surface)
                    Section("Notes") {
                        if items.notes.isEmpty { Text("No notes yet.").foregroundStyle(.secondary) }
                        ForEach(items.notes) { note in noteRow(note) }
                        Button("New note", systemImage: "square.and.pencil") { editor = Draft(kind: .note) }
                            .disabled(resource.updating)
                    }
                    .listRowBackground(SaoirseTheme.surface)
                } else if resource.problem == nil {
                    Section { ProgressView("Loading reminders and notes…") }
                        .listRowBackground(SaoirseTheme.surface)
                }
                if let problem = operationError ?? resource.problem {
                    Section {
                        Text(problem).foregroundStyle(.secondary)
                        Button("Refresh") { Task { await refresh() } }
                    }
                    .listRowBackground(SaoirseTheme.surface)
                }
            }
            .saoirseGroupedCanvas()
            .refreshable { await refresh() }
            .onChange(of: resource.value?.reminders.contains { $0.id == notifiedReminderID } == true, initial: true) { _, matching in
                if matching, let notifiedReminderID { scroll.scrollTo(notifiedReminderID, anchor: .top) }
            }
        }
        .navigationTitle("Reminders & Notes")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: device.pairing) { await refresh() }
        .sheet(item: $editor) { draft in
            PersonalItemEditor(draft: draft) { text, dueAt in try await save(draft, text: text, dueAt: dueAt) }
        }
        .confirmationDialog("Remove this item?", isPresented: Binding(get: { removal != nil }, set: { shown in
            if !shown { removal = nil }
        }), titleVisibility: .visible, presenting: removal) { item in
            Button(item.title, role: .destructive) {
                perform { client in try await client.delete(resource.path, query: [URLQueryItem(name: "id", value: item.id)]) }
            }
        }
    }

    private func reminderRow(_ reminder: SaoirseReminder) -> some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 5) {
                Text(reminder.text).foregroundStyle(.primary)
                Text(reminder.dueAt.formatted(date: .abbreviated, time: .shortened))
                    .font(.subheadline).foregroundStyle(.secondary)
                Text(reminder.status.label).font(.caption).foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            Menu {
                if reminder.status.canComplete {
                    Button("Mark complete", systemImage: "checkmark") { changeReminder(reminder.id, to: "completed") }
                }
                if reminder.status == .scheduled {
                    Button("Cancel reminder", systemImage: "bell.slash") { changeReminder(reminder.id, to: "cancelled") }
                }
                Button("Delete reminder", systemImage: "trash", role: .destructive) {
                    removal = Removal(id: reminder.id, title: "Delete reminder")
                }
            } label: {
                Image(systemName: "ellipsis.circle").frame(minWidth: 44, minHeight: 44, alignment: .topTrailing)
                    .accessibilityLabel("Reminder actions")
            }
            .disabled(resource.updating)
        }
        .padding(.vertical, 4)
    }

    private func noteRow(_ note: SaoirseNote) -> some View {
        Button {
            editor = Draft(kind: .note, note: note)
        } label: {
            VStack(alignment: .leading, spacing: 5) {
                Text(note.text).foregroundStyle(.primary)
                Text(note.updatedAt.formatted(date: .abbreviated, time: .shortened))
                    .font(.subheadline).foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .disabled(resource.updating)
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button("Delete", systemImage: "trash", role: .destructive) {
                removal = Removal(id: note.id, title: "Delete note")
            }
        }
    }

    private func refresh() async {
        operationError = nil
        await resource.refresh(using: device.client)
    }

    private func save(_ draft: Draft, text: String, dueAt: Date) async throws {
        operationError = nil
        try await resource.perform(using: device.client) { client in
            if let note = draft.note {
                struct Update: Encodable { let text: String }
                _ = try await client.send(resource.path, method: "PATCH", query: [URLQueryItem(name: "id", value: note.id)], body: Update(text: text))
            } else {
                struct Create: Encodable { let kind: String; let text: String; let dueAt: Int64? }
                let due = draft.kind == .reminder ? Int64(dueAt.timeIntervalSince1970 * 1000) : nil
                _ = try await client.send(resource.path, method: "POST", body: Create(kind: draft.kind.rawValue, text: text, dueAt: due))
            }
        }
    }

    private func changeReminder(_ id: String, to status: String) {
        perform { client in
            struct Update: Encodable { let status: String }
            _ = try await client.send(resource.path, method: "PATCH", query: [URLQueryItem(name: "id", value: id)], body: Update(status: status))
        }
    }

    private func perform(_ operation: @escaping (CompanionClient) async throws -> Void) {
        Task {
            operationError = nil
            do { try await resource.perform(using: device.client, operation) }
            catch { operationError = error.localizedDescription }
        }
    }

    private struct Removal {
        let id: String
        let title: String
    }

    fileprivate struct Draft: Identifiable {
        enum Kind: String { case reminder, note }
        let id = UUID()
        let kind: Kind
        var note: SaoirseNote? = nil
    }
}

private struct PersonalItemEditor: View {
    let draft: PersonalItemsView.Draft
    let save: (String, Date) async throws -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var text: String
    @State private var dueAt = Date.now.addingTimeInterval(3600)
    @State private var saving = false
    @State private var problem: String?
    private let dateRange = Date.now...Date.now.addingTimeInterval(90 * 24 * 3600)

    init(draft: PersonalItemsView.Draft, save: @escaping (String, Date) async throws -> Void) {
        self.draft = draft
        self.save = save
        _text = State(initialValue: draft.note?.text ?? "")
    }

    private var content: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField(draft.kind == .note ? "Note" : "Reminder", text: $text, axis: .vertical)
                        .lineLimit(4...10)
                    if draft.kind == .reminder { DatePicker("Remind me", selection: $dueAt, in: dateRange) }
                    if content.utf16.count > 500 { Text("Use 500 characters or fewer.").foregroundStyle(.red) }
                }
                .listRowBackground(SaoirseTheme.surface)
                if let problem { Section { Text(problem).foregroundStyle(.red) }.listRowBackground(SaoirseTheme.surface) }
            }
            .saoirseGroupedCanvas()
            .navigationTitle(draft.note != nil ? "Edit note" : draft.kind == .note ? "New note" : "New reminder")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(saving) }
                ToolbarItem(placement: .confirmationAction) {
                    Button(saving ? "Saving…" : "Save") { Task { await submit() } }
                        .disabled(saving || content.isEmpty || content.utf16.count > 500)
                }
            }
        }
        .interactiveDismissDisabled(saving)
    }

    private func submit() async {
        guard !saving else { return }
        guard draft.kind != .reminder || dueAt > .now else { problem = "Choose a future time."; return }
        saving = true
        defer { saving = false }
        problem = nil
        do { try await save(content, dueAt); dismiss() }
        catch { problem = error.localizedDescription }
    }
}
