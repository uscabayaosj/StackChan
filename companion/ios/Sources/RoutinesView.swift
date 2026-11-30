import SwiftUI

struct RoutinesView: View {
    let device: CompanionState
    @State private var resource = CompanionResource<AssistantRoutines>("routines")
    @State private var editor: RoutineEditRequest?
    @State private var removal: AssistantRoutine?
    @State private var operationError: String?
    @State private var running: String?
    @State private var result: AssistantRoutineRun?

    var body: some View {
        AssistantPage(title: "Routines", device: device, resource: resource, operationError: $operationError) { data in
            if let running {
                Section { ProgressView("Running \(running)…") }.listRowBackground(SaoirseTheme.surface)
            } else if let result {
                Section("Last run") {
                    Text(result.reply)
                    AssistantOutcomeRows(outcomes: result.outcomes)
                }
                .listRowBackground(SaoirseTheme.surface)
            }

            Section {
                if data.routines.isEmpty { Text("No routines yet.").foregroundStyle(.secondary) }
                ForEach(data.routines) { routine in
                    DisclosureGroup(routine.name) {
                        ForEach(Array(routine.steps.enumerated()), id: \.offset) { index, step in
                            LabeledContent("Step \(index + 1)", value: step.summary)
                        }
                        Button("Run", systemImage: "play") { Task { await run(routine) } }
                            .accessibilityLabel("Run \(routine.name)")
                        Button("Edit", systemImage: "pencil") {
                            editor = RoutineEditRequest(routine: routine)
                        }
                        .accessibilityLabel("Edit \(routine.name)")
                        Button("Delete", systemImage: "trash", role: .destructive) { removal = routine }
                            .accessibilityLabel("Delete \(routine.name)")
                    }
                    .disabled(resource.updating)
                }
                if data.routines.count < 32 {
                    Button("New routine", systemImage: "plus") { editor = RoutineEditRequest() }
                        .disabled(resource.updating)
                }
            }
            .listRowBackground(SaoirseTheme.surface)
        }
        .sheet(item: $editor) { request in
            RoutineEditor(device: device, routine: request.routine) { settings in
                try await resource.perform(using: device.client) { client in
                    let query = request.routine.map { [URLQueryItem(name: "id", value: $0.id)] } ?? []
                    _ = try await client.send(resource.path, method: query.isEmpty ? "POST" : "PATCH", query: query, body: settings)
                }
            }
        }
        .confirmationDialog("Delete this routine?", isPresented: Binding(get: { removal != nil }, set: { if !$0 { removal = nil } }),
                            titleVisibility: .visible, presenting: removal) { routine in
            Button("Delete routine", role: .destructive) { Task { await delete(routine) } }
        }
        .onChange(of: device.pairing) {
            editor = nil
            removal = nil
            running = nil
            result = nil
        }
    }

    private func delete(_ routine: AssistantRoutine) async {
        await perform { client in
            try await client.delete(resource.path, query: [URLQueryItem(name: "id", value: routine.id)])
        }
    }

    private func perform(_ operation: (CompanionClient) async throws -> Void) async {
        operationError = nil
        do {
            try await resource.perform(using: device.client, operation)
        } catch is CancellationError {
            return
        } catch {
            operationError = error.localizedDescription
        }
    }

    private func run(_ routine: AssistantRoutine) async {
        guard running == nil else { return }
        struct Request: Encodable { let id: String }
        running = routine.name
        result = nil
        operationError = nil
        defer { running = nil }
        do {
            var confirmation: AssistantRoutineRun?
            try await resource.perform(using: device.client, replacing: { client, _ in
                let data = try await client.send("routines/run", method: "POST", body: Request(id: routine.id))
                confirmation = try CompanionClient.decode(data)
                return nil
            })
            result = confirmation
        } catch is CancellationError {
            return
        } catch {
            operationError = error.localizedDescription
        }
    }
}

private struct RoutineEditRequest: Identifiable {
    let id = UUID()
    var routine: AssistantRoutine? = nil
}

private struct RoutineStepDraft: Identifiable {
    let id = UUID()
    let kind: AssistantRoutineStep.Kind
    var name: String
    var action: AssistantRoutineStep.Action
    var brightness: Int
    var text: String
    var day: AssistantRoutineStep.Day
    var time: Date

    init(_ step: AssistantRoutineStep) {
        kind = step.kind
        name = step.name ?? ""
        action = step.action ?? .on
        brightness = step.brightnessPercent ?? 50
        text = step.text ?? ""
        day = step.day ?? .tomorrow
        let pieces = step.time?.split(separator: ":").compactMap { Int($0) } ?? []
        let hour = pieces.first ?? 9
        let minute = pieces.dropFirst().first ?? 0
        time = Calendar.current.date(from: DateComponents(hour: hour, minute: minute)) ?? .now
    }

    var valid: Bool {
        if kind == .device { return !name.isEmpty }
        return !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && text.utf16.count <= 500
    }

    var step: AssistantRoutineStep {
        if kind == .device {
            return .init(kind: .device, name: name, action: action,
                         brightnessPercent: action == .brightness ? brightness : nil)
        }
        let clock = Calendar.current.dateComponents([.hour, .minute], from: time)
        return .init(kind: .reminder, text: text.trimmingCharacters(in: .whitespacesAndNewlines), day: day,
                     time: String(format: "%02d:%02d", clock.hour ?? 9, clock.minute ?? 0))
    }
}

private struct RoutineEditor: View {
    let device: CompanionState
    let routine: AssistantRoutine?
    let save: (AssistantRoutineSettings) async throws -> Void
    @State private var name: String
    @State private var steps: [RoutineStepDraft]
    @State private var devices: [SmartHomeDevice]?
    @State private var deviceError: String?
    @State private var deviceAttempt = 0

    init(device: CompanionState, routine: AssistantRoutine?, save: @escaping (AssistantRoutineSettings) async throws -> Void) {
        self.device = device
        self.routine = routine
        self.save = save
        _name = State(initialValue: routine?.name ?? "")
        _steps = State(initialValue: routine?.steps.map(RoutineStepDraft.init) ?? [])
    }

    private var trimmedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var valid: Bool { (1...60).contains(trimmedName.utf16.count) && !steps.isEmpty && steps.allSatisfy(\.valid) }
    private var needsDevices: Bool { steps.contains { $0.kind == .device } }

    var body: some View {
        AssistantEditor(title: routine == nil ? "New routine" : "Edit routine", canSave: valid) {
            try await save(AssistantRoutineSettings(name: trimmedName, steps: steps.map(\.step)))
        } fields: {
            Section { TextField("Routine name", text: $name) }
                .listRowBackground(SaoirseTheme.surface)

            ForEach($steps) { $step in
                if let index = steps.firstIndex(where: { $0.id == step.id }) {
                    stepSection($step, index: index)
                }
            }

            if steps.count < 8 {
                Section {
                    Menu("Add step", systemImage: "plus") {
                        Button("Device", systemImage: "lightbulb") { steps.append(RoutineStepDraft(.init(kind: .device))) }
                        Button("Reminder", systemImage: "bell") { steps.append(RoutineStepDraft(.init(kind: .reminder))) }
                    }
                }
                .listRowBackground(SaoirseTheme.surface)
            }
        }
        .task(id: needsDevices ? deviceAttempt : nil) {
            guard needsDevices, let client = device.client else { return }
            deviceError = nil
            do {
                let home: SmartHome = try await client.get("smart-home")
                try Task.checkCancellation()
                guard client == device.client else { return }
                devices = home.devices
            } catch {
                if !Task.isCancelled { deviceError = error.localizedDescription }
            }
        }
    }

    private func stepSection(_ step: Binding<RoutineStepDraft>, index: Int) -> some View {
        Section("Step \(index + 1)") {
            if step.wrappedValue.kind == .device {
                deviceFields(step)
            } else {
                TextField("Reminder", text: step.text, axis: .vertical).lineLimit(2...5)
                Picker("Day", selection: step.day) {
                    ForEach(AssistantRoutineStep.Day.allCases, id: \.self) {
                        Text($0.rawValue.capitalized).tag($0)
                    }
                }
                DatePicker("Time", selection: step.time, displayedComponents: .hourAndMinute)
            }
            Menu("Step options", systemImage: "ellipsis.circle") {
                if index > 0 { Button("Move up", systemImage: "arrow.up") { move(step.wrappedValue.id, by: -1) } }
                if index < steps.count - 1 {
                    Button("Move down", systemImage: "arrow.down") { move(step.wrappedValue.id, by: 1) }
                }
                Button("Remove step", systemImage: "trash", role: .destructive) {
                    let id = step.wrappedValue.id
                    steps.removeAll { $0.id == id }
                }
            }
        }
        .listRowBackground(SaoirseTheme.surface)
    }

    @ViewBuilder
    private func deviceFields(_ step: Binding<RoutineStepDraft>) -> some View {
        let selected = step.wrappedValue.name
        let shared = devices ?? []
        let dimmable = shared.first { $0.name == selected && $0.type == .light }?.brightnessPercent != nil
        Picker("Device", selection: step.name) {
            Text("Choose a device").tag("")
            if !selected.isEmpty, !shared.contains(where: { $0.name == selected }) { Text(selected).tag(selected) }
            ForEach(shared) { Text($0.name).tag($0.name) }
        }
        if devices?.isEmpty == true { Text("No shared devices.").foregroundStyle(.secondary) }
        if let deviceError {
            Text(deviceError).foregroundStyle(.secondary)
            Button("Reload devices") { deviceAttempt += 1 }
        } else if devices == nil {
            ProgressView("Loading shared devices…")
        }

        Picker("Action", selection: step.action) {
            Text("Turn on").tag(AssistantRoutineStep.Action.on)
            Text("Turn off").tag(AssistantRoutineStep.Action.off)
            if dimmable || step.wrappedValue.action == .brightness {
                Text("Set brightness").tag(AssistantRoutineStep.Action.brightness)
            }
        }
        .onChange(of: selected) {
            if !dimmable, step.wrappedValue.action == .brightness { step.wrappedValue.action = .on }
        }
        if step.wrappedValue.action == .brightness {
            Stepper("Brightness: \(step.wrappedValue.brightness)%", value: step.brightness, in: 0...100, step: 5)
        }
    }

    private func move(_ id: UUID, by offset: Int) {
        guard let index = steps.firstIndex(where: { $0.id == id }), steps.indices.contains(index + offset) else { return }
        steps.swapAt(index, index + offset)
    }
}
