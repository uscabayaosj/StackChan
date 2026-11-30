import SwiftUI

struct AssistantView: View {
    let device: CompanionState

    var body: some View {
        List {
            Section {
                NavigationLink { MorningBriefView(device: device) } label: {
                    Label("Morning Brief", systemImage: "sun.horizon")
                }
                NavigationLink { RoutinesView(device: device) } label: {
                    Label("Routines", systemImage: "list.bullet.rectangle")
                }
                NavigationLink { VoiceShortcutsView(device: device) } label: {
                    Label("Voice Shortcuts", systemImage: "waveform")
                }
            }
            .listRowBackground(SaoirseTheme.surface)
            Section {
                NavigationLink { RoomHistoryView(device: device) } label: {
                    Label("Room History", systemImage: "chart.xyaxis.line")
                }
                NavigationLink { FollowUpsView(device: device) } label: {
                    Label("Follow-ups", systemImage: "checklist")
                }
                NavigationLink { AssistantActivityView(device: device) } label: {
                    Label("Activity", systemImage: "clock.arrow.circlepath")
                }
            }
            .listRowBackground(SaoirseTheme.surface)
        }
        .saoirseGroupedCanvas()
        .navigationTitle("Assistant")
        .navigationBarTitleDisplayMode(.inline)
    }
}

struct AssistantPage<Value: Decodable, Content: View>: View {
    let title: String
    let device: CompanionState
    let resource: CompanionResource<Value>
    @Binding var operationError: String?
    @ViewBuilder let content: (Value) -> Content
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        List {
            if device.client == nil {
                Section { Text("Pair Saoirse to use \(title).") }
                    .listRowBackground(SaoirseTheme.surface)
            } else {
                if let problem = operationError ?? resource.problem {
                    Section {
                        Label(problem, systemImage: "exclamationmark.circle")
                            .foregroundStyle(.secondary)
                        Button("Refresh") { Task { await refresh() } }
                    }
                    .listRowBackground(SaoirseTheme.surface)
                }
                if let value = resource.value {
                    content(value)
                } else if resource.problem == nil {
                    Section { ProgressView("Loading…") }
                        .listRowBackground(SaoirseTheme.surface)
                }
            }
        }
        .saoirseGroupedCanvas()
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await refresh() }
        .task(id: scenePhase == .active ? device.pairing : nil) {
            if scenePhase == .active { await refresh() }
        }
    }

    private func refresh() async {
        operationError = nil
        await resource.refresh(using: device.client)
    }
}

struct AssistantEditor<Fields: View>: View {
    let title: String
    let canSave: Bool
    let save: () async throws -> Void
    @ViewBuilder let fields: () -> Fields
    @Environment(\.dismiss) private var dismiss
    @State private var saving = false
    @State private var problem: String?

    var body: some View {
        NavigationStack {
            Form {
                if let problem {
                    Section { Label(problem, systemImage: "exclamationmark.circle").foregroundStyle(.red) }
                        .listRowBackground(SaoirseTheme.surface)
                }
                fields().disabled(saving)
            }
            .saoirseGroupedCanvas()
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(saving) }
                ToolbarItem(placement: .confirmationAction) {
                    Button(saving ? "Saving…" : "Save") { Task { await submit() } }
                        .disabled(saving || !canSave)
                }
            }
        }
        .interactiveDismissDisabled(saving)
    }

    private func submit() async {
        guard !saving, canSave else { return }
        saving = true
        problem = nil
        defer { saving = false }
        do {
            try await save()
            dismiss()
        } catch is CancellationError {
            return
        } catch {
            problem = error.localizedDescription
        }
    }
}

struct AssistantOutcomeRows: View {
    let outcomes: [AssistantOutcome]

    var body: some View {
        ForEach(Array(outcomes.enumerated()), id: \.offset) { _, outcome in
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: outcome.icon).foregroundStyle(SaoirseTheme.action).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(outcome.target)
                    Text("\(outcome.action.capitalized) · \(outcome.label)")
                        .font(.subheadline).foregroundStyle(.secondary)
                }
            }
            .accessibilityElement(children: .combine)
        }
    }
}
