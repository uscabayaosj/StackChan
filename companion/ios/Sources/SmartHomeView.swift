import SwiftUI

struct SmartHomeView: View {
    let device: CompanionState

    @Environment(\.scenePhase) private var scenePhase
    @State private var resource = CompanionResource<SmartHome>("smart-home")
    @State private var operationError: String?
    @State private var brightnessDrafts: [String: Int] = [:]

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
        .onChange(of: device.pairing) { brightnessDrafts.removeAll() }
    }

    private func controls(for item: SmartHomeDevice) -> some View {
        Section {
            LabeledContent("State", value: item.state.label)
            if item.state != .unavailable {
                Button(item.state == .on ? "Turn off" : "Turn on", systemImage: "power") {
                    Task { await apply(item, action: item.state == .on ? "off" : "on") }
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
                        Button("Set brightness to \(proposed)%") { Task { await apply(item, action: "brightness", brightness: proposed) } }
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

    private func apply(_ item: SmartHomeDevice, action: String, brightness: Int? = nil) async {
        operationError = nil
        do {
            try await resource.perform(using: device.client) { client in
                struct Command: Encodable { let id: String; let action: String; let brightnessPercent: Int? }
                _ = try await client.send(resource.path, method: "POST", body: Command(id: item.id, action: action, brightnessPercent: brightness))
            }
            brightnessDrafts[item.id] = nil
        } catch {
            operationError = error.localizedDescription
            await resource.refresh(using: device.client)
        }
    }
}
