import Charts
import SwiftUI

struct RoomMonitorView: View {
    let device: CompanionState
    var notifiedRuleID: String? = nil

    @Environment(\.scenePhase) private var scenePhase
    @State private var resource = CompanionResource<RoomMonitor>("room-monitor")
    @State private var editRule = false
    @State private var stoppingRule: RoomRule?
    @State private var operationError: String?

    var body: some View {
        List {
            if device.client == nil {
                Section { Text("Pair Saoirse to see room readings.") }.listRowBackground(SaoirseTheme.surface)
            } else if let room = resource.value {
                latestReading(room.samples.max { $0.at < $1.at })
                temperatureHistory(room.samples)
                Section {
                    NavigationLink { RoomHistoryView(device: device) } label: {
                        Label("Room History", systemImage: "chart.xyaxis.line")
                    }
                }
                .listRowBackground(SaoirseTheme.surface)
                alertSection(room.rule)
            } else if resource.problem == nil {
                Section { ProgressView("Loading room readings…") }.listRowBackground(SaoirseTheme.surface)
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
        .navigationTitle("Room Monitoring")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await refresh() }
        .task(id: scenePhase == .active ? device.pairing : nil) {
            guard scenePhase == .active else { return }
            await refresh()
            guard device.client != nil else { return }
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(30)) } catch { return }
                await resource.refresh(using: device.client)
            }
        }
        .sheet(isPresented: $editRule) {
            RoomRuleEditor(rule: resource.value?.rule) { direction, threshold, duration in
                try await saveRule(direction, threshold: threshold, duration: duration)
            }
        }
        .confirmationDialog("Stop this temperature alert?", isPresented: Binding(get: { stoppingRule != nil }, set: { shown in
            if !shown { stoppingRule = nil }
        }), titleVisibility: .visible, presenting: stoppingRule) { rule in
            Button("Stop watching", role: .destructive) { Task { await stop(rule) } }
        }
    }

    private func latestReading(_ sample: RoomSample?) -> some View {
        Section("Latest reading") {
            if let sample {
                LabeledContent("Measured", value: sample.at.formatted(date: .abbreviated, time: .shortened))
                if let temperature = sample.temperatureC { LabeledContent("Temperature", value: measurement(temperature) + " °C") }
                if let humidity = sample.humidityPercent { LabeledContent("Humidity", value: measurement(humidity) + "%") }
                if let pressure = sample.pressureHpa { LabeledContent("Pressure", value: measurement(pressure) + " hPa") }
            } else {
                Text("Waiting for Saoirse’s room sensor to report a reading.").foregroundStyle(.secondary)
            }
        }
        .listRowBackground(SaoirseTheme.surface)
    }

    @ViewBuilder
    private func temperatureHistory(_ samples: [RoomSample]) -> some View {
        let readings = samples.filter { $0.temperatureC != nil }.sorted { $0.at < $1.at }
        if readings.count >= 2 {
            Section("Temperature over time") {
                Chart(readings) { sample in
                    if let temperature = sample.temperatureC {
                        LineMark(x: .value("Time", sample.at), y: .value("Temperature (°C)", temperature))
                            .foregroundStyle(SaoirseTheme.action)
                    }
                }
                .chartYScale(domain: .automatic(includesZero: false))
                .frame(height: 160)
                .padding(.vertical, 8)
            }
            .listRowBackground(SaoirseTheme.surface)
        }
    }

    private func alertSection(_ rule: RoomRule?) -> some View {
        Section("Temperature alert") {
            if let notifiedRuleID, notifiedRuleID != rule?.id {
                Text("This alert was for an earlier rule.").foregroundStyle(.secondary)
            }
            if let rule {
                Label(rule.status.label, systemImage: "thermometer.medium")
                Text("\(rule.direction.label) \(measurement(rule.thresholdC)) °C for \(rule.durationMinutes) min")
                    .font(.subheadline).foregroundStyle(.secondary)
                if let since = rule.since, rule.status == .watching {
                    LabeledContent("Condition met since", value: since.formatted(date: .abbreviated, time: .shortened))
                }
            }
            Button(rule?.status == .watching ? "Edit alert" : "Set temperature alert", systemImage: "bell") { editRule = true }
                .disabled(resource.updating)
            if let rule, rule.status == .watching {
                Button("Stop watching", role: .destructive) { stoppingRule = rule }
                    .disabled(resource.updating)
            }
        }
        .listRowBackground(SaoirseTheme.surface)
    }

    private func measurement(_ value: Double) -> String { value.formatted(.number.precision(.fractionLength(0...1))) }

    private func refresh() async {
        operationError = nil
        await resource.refresh(using: device.client)
    }

    private func saveRule(_ direction: RoomRule.Direction, threshold: Double, duration: Int) async throws {
        operationError = nil
        try await resource.perform(using: device.client) { client in
            struct RuleSettings: Encodable { let direction: RoomRule.Direction; let thresholdC: Double; let durationMinutes: Int }
            _ = try await client.send(resource.path, method: "PUT", body: RuleSettings(direction: direction, thresholdC: threshold, durationMinutes: duration))
        }
    }

    private func stop(_ rule: RoomRule) async {
        operationError = nil
        do {
            try await resource.perform(using: device.client) { client in
                try await client.delete(resource.path, query: [URLQueryItem(name: "id", value: rule.id)])
            }
        } catch {
            operationError = error.localizedDescription
            await resource.refresh(using: device.client)
        }
    }
}

private struct RoomRuleEditor: View {
    let save: (RoomRule.Direction, Double, Int) async throws -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var direction: RoomRule.Direction
    @State private var threshold: Double
    @State private var duration: Int
    @State private var saving = false
    @State private var problem: String?

    init(rule: RoomRule?, save: @escaping (RoomRule.Direction, Double, Int) async throws -> Void) {
        self.save = save
        _direction = State(initialValue: rule?.direction ?? .below)
        _threshold = State(initialValue: rule?.thresholdC ?? 18)
        _duration = State(initialValue: rule?.durationMinutes ?? 15)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("Temperature goes", selection: $direction) {
                        ForEach(RoomRule.Direction.allCases, id: \.self) { value in Text(value.label).tag(value) }
                    }
                    LabeledContent("Threshold (°C)") {
                        TextField("Threshold", value: $threshold, format: .number)
                            .accessibilityLabel("Temperature threshold in Celsius")
                            .multilineTextAlignment(.trailing).keyboardType(.numbersAndPunctuation)
                    }
                    LabeledContent("Duration (min)") {
                        TextField("Duration", value: $duration, format: .number)
                            .accessibilityLabel("Duration in minutes")
                            .multilineTextAlignment(.trailing).keyboardType(.numberPad)
                    }
                } footer: {
                    Text("Use −30 to 60 °C and 1 to 120 minutes. Saoirse alerts when the temperature stays past the threshold for the chosen duration.")
                }
                .listRowBackground(SaoirseTheme.surface)
                if let problem { Section { Text(problem).foregroundStyle(.red) }.listRowBackground(SaoirseTheme.surface) }
            }
            .saoirseGroupedCanvas()
            .navigationTitle("Temperature alert")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(saving) }
                ToolbarItem(placement: .confirmationAction) {
                    Button(saving ? "Saving…" : "Save") { Task { await submit() } }
                        .disabled(saving || !(-30...60).contains(threshold) || !(1...120).contains(duration))
                }
            }
        }
        .interactiveDismissDisabled(saving)
    }

    private func submit() async {
        guard !saving else { return }
        saving = true
        defer { saving = false }
        problem = nil
        do { try await save(direction, threshold, duration); dismiss() }
        catch { problem = error.localizedDescription }
    }
}
