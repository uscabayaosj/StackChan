import SwiftUI

struct VoiceShortcutsView: View {
    let device: CompanionState
    @State private var resource = CompanionResource<AssistantShortcuts>("shortcuts")
    @State private var editor: ShortcutEditRequest?
    @State private var removal: AssistantShortcut?
    @State private var operationError: String?

    var body: some View {
        AssistantPage(title: "Voice Shortcuts", device: device, resource: resource, operationError: $operationError) { data in
            Section {
                if data.shortcuts.count < 16 && !data.shortcuts.contains(where: { $0.name.lowercased() == "my bus" }) {
                    Button {
                        editor = ShortcutEditRequest(shortcut: .init(name: "My bus", kind: .bus, stop: "C"))
                    } label: {
                        Label("Customize My bus · Stop C", systemImage: "bus")
                    }
                    .disabled(resource.updating)
                }
                ForEach(data.shortcuts) { shortcut in
                    Button {
                        editor = ShortcutEditRequest(shortcut: shortcut)
                    } label: {
                        HStack(alignment: .top, spacing: 10) {
                            Image(systemName: shortcut.kind.icon).foregroundStyle(SaoirseTheme.action)
                                .accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 4) {
                                Text(shortcut.name).foregroundStyle(.primary)
                                Text(shortcut.summary).font(.subheadline).foregroundStyle(.secondary)
                            }
                        }
                        .accessibilityElement(children: .combine)
                    }
                    .disabled(resource.updating)
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                        Button("Delete", systemImage: "trash", role: .destructive) { removal = shortcut }
                            .disabled(resource.updating)
                    }
                }
                if data.shortcuts.count < 16 {
                    Button("New shortcut", systemImage: "plus") { editor = ShortcutEditRequest() }
                        .disabled(resource.updating)
                }
            } footer: {
                Text("Say “shortcut” followed by its name. “My bus” and a saved “heading home” route also work on their own.")
            }
            .listRowBackground(SaoirseTheme.surface)
        }
        .sheet(item: $editor) { request in
            ShortcutEditor(shortcut: request.shortcut) { shortcut in
                operationError = nil
                try await resource.perform(using: device.client) { client in
                    _ = try await client.send(resource.path, method: "POST", body: shortcut)
                }
            }
        }
        .confirmationDialog("Delete this shortcut?", isPresented: Binding(get: { removal != nil }, set: { if !$0 { removal = nil } }),
                            titleVisibility: .visible, presenting: removal) { shortcut in
            Button("Delete shortcut", role: .destructive) { Task { await delete(shortcut) } }
        }
        .onChange(of: device.pairing) { editor = nil; removal = nil }
    }

    private func delete(_ shortcut: AssistantShortcut) async {
        guard let id = shortcut.id else { return }
        operationError = nil
        do {
            try await resource.perform(using: device.client) { client in
                try await client.delete(resource.path, query: [URLQueryItem(name: "id", value: id)])
            }
        } catch is CancellationError {
            return
        } catch {
            operationError = error.localizedDescription
        }
    }
}

private struct ShortcutEditRequest: Identifiable {
    let id = UUID()
    var shortcut: AssistantShortcut? = nil
}

private struct ShortcutEditor: View {
    let id: String?
    let save: (AssistantShortcut) async throws -> Void
    @State private var name: String
    @State private var kind: AssistantShortcut.Kind
    @State private var stop: String
    @State private var origin: String
    @State private var destination: String
    @State private var mode: CompanionRoute.Mode

    init(shortcut: AssistantShortcut?, save: @escaping (AssistantShortcut) async throws -> Void) {
        id = shortcut?.id
        self.save = save
        _name = State(initialValue: shortcut?.name ?? "")
        _kind = State(initialValue: shortcut?.kind ?? .bus)
        _stop = State(initialValue: shortcut?.stop ?? "C")
        _origin = State(initialValue: shortcut?.origin ?? "")
        _destination = State(initialValue: shortcut?.destination ?? "")
        _mode = State(initialValue: shortcut?.mode ?? .walk)
    }

    private var settings: AssistantShortcut {
        let title = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return switch kind {
        case .bus:
            .init(id: id, name: title, kind: .bus, stop: stop)
        case .route:
            .init(id: id, name: title, kind: .route,
                  origin: origin.trimmingCharacters(in: .whitespacesAndNewlines),
                  destination: destination.trimmingCharacters(in: .whitespacesAndNewlines), mode: mode)
        }
    }

    private var valid: Bool {
        let value = settings
        return (2...50).contains(value.name.utf16.count) && (kind == .bus ||
            (2...160).contains(value.origin?.utf16.count ?? 0) &&
            (2...160).contains(value.destination?.utf16.count ?? 0))
    }

    var body: some View {
        AssistantEditor(title: id == nil ? "New shortcut" : "Edit shortcut", canSave: valid) {
            try await save(settings)
        } fields: {
            Section {
                TextField("Spoken name", text: $name)
                Picker("Action", selection: $kind) {
                    ForEach(AssistantShortcut.Kind.allCases, id: \.self) { Text($0.label).tag($0) }
                }
            }
            .listRowBackground(SaoirseTheme.surface)
            if kind == .bus {
                Section("Elms Road") {
                    Picker("Stop", selection: $stop) {
                        Text("Stop C").tag("C")
                        Text("Stop J").tag("J")
                    }
                }
                .listRowBackground(SaoirseTheme.surface)
            } else {
                Section("Directions") {
                    TextField("From", text: $origin)
                    TextField("To", text: $destination)
                    Picker("Travel mode", selection: $mode) {
                        ForEach(CompanionRoute.Mode.allCases, id: \.self) { Text($0.label).tag($0) }
                    }
                }
                .listRowBackground(SaoirseTheme.surface)
            }
        }
    }
}
