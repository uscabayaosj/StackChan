import SwiftUI

struct SmartHomeView: View {
    let device: CompanionState

    @Environment(\.scenePhase) private var scenePhase
    @State private var resource = CompanionResource<SmartHome>("smart-home")
    @State private var operationError: String?
    @State private var brightnessDrafts: [String: Int] = [:]
    @State private var pending: (id: UUID, deviceID: String)?

    var body: some View {
        List {
            if device.client == nil {
                Section { Text("Pair Saoirse to see shared devices.") }.listRowBackground(SaoirseTheme.surface)
            } else if let home = resource.value {
                if !home.configured {
                    Section {
                        Label("Home Assistant setup needed", systemImage: "house")
                        Text("Connect Home Assistant to Saoirse’s relay and choose the lights and switches to share.")
                            .foregroundStyle(.secondary)
                    }
                    .listRowBackground(SaoirseTheme.surface)
                } else if home.devices.isEmpty {
                    Section { Text("No lights or switches are shared with Saoirse yet.") }
                        .listRowBackground(SaoirseTheme.surface)
                } else {
                    ForEach(home.devices) { item in controls(for: item) }
                }
            } else if resource.problem == nil {
                Section { ProgressView("Checking shared devices…") }.listRowBackground(SaoirseTheme.surface)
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
        .navigationTitle("Smart Home")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await refresh() }
        .task(id: scenePhase == .active ? device.pairing : nil) {
            if scenePhase == .active { await refresh() }
        }
        .onChange(of: device.pairing) {
            brightnessDrafts.removeAll()
            pending = nil
            operationError = nil
        }
    }

    private func controls(for item: SmartHomeDevice) -> some View {
        Section {
            LabeledContent("State", value: item.state.label)
            if pending?.deviceID == item.id {
                ProgressView("Confirming change…")
            }
            if item.state != .unavailable {
                Button(item.state == .on ? "Turn off" : "Turn on", systemImage: "power") {
                    Task { await apply(item, action: item.state == .on ? .off : .on) }
                }
                .disabled(resource.updating)
                if let level = item.brightnessPercent, item.type == .light, (0...100).contains(level) {
                    LabeledContent("Brightness", value: "\(level)%")
                    Slider(value: Binding(get: { Double(brightnessDrafts[item.id] ?? max(1, level)) },
                                          set: { brightnessDrafts[item.id] = Int($0) }), in: 1...100, step: 1) {
                        Text("\(item.name) target brightness")
                    }
                    .accessibilityValue("\(brightnessDrafts[item.id] ?? max(1, level))%")
                    .disabled(resource.updating)
                    if let proposed = brightnessDrafts[item.id] {
                        Button("Set brightness to \(proposed)%") { Task { await apply(item, action: .brightness, brightness: proposed) } }
                            .disabled(resource.updating)
                    }
                }
            }
        } header: {
            Label(item.name, systemImage: item.type == .light ? "lightbulb" : "switch.2")
        }
        .listRowBackground(SaoirseTheme.surface)
    }

    private func refresh() async {
        operationError = nil
        await resource.refresh(using: device.client)
    }

    private func apply(_ item: SmartHomeDevice, action: SmartHomeCommand.Action, brightness: Int? = nil) async {
        guard pending == nil, let client = device.client else { return }
        let requestID = UUID()
        pending = (requestID, item.id)
        defer { if pending?.id == requestID { pending = nil } }
        operationError = nil
        do {
            let command = SmartHomeCommand(id: item.id, action: action, brightnessPercent: brightness)
            var confirmed = false
            try await resource.perform(using: client, replacing: { client, snapshot in
                let result = try await command.perform(in: snapshot) {
                    let reply = try await client.send(resource.path, method: "POST", body: command, timeout: 20)
                    return try? CompanionClient.decode(reply)
                } read: {
                    try await client.get(resource.path, timeout: 9)
                }
                confirmed = result.confirmed
                return result.snapshot
            })
            guard pending?.id == requestID, device.client == client else { return }
            if confirmed {
                brightnessDrafts[item.id] = nil
            } else {
                operationError = "Saoirse couldn’t confirm the change to \(item.name). Check its state before trying again."
            }
        } catch is CancellationError {
            return
        } catch {
            guard pending?.id == requestID, device.client == client else { return }
            operationError = error.localizedDescription
        }
    }
}
