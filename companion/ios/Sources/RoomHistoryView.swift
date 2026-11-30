import Charts
import SwiftUI

struct RoomHistoryView: View {
    let device: CompanionState
    @State private var days = 7
    @State private var metric = RoomHistoryMetric.temperature

    var body: some View {
        RoomHistoryPeriodView(device: device, days: $days, metric: $metric)
            .id(days)
    }
}

private enum RoomHistoryMetric: String, CaseIterable {
    case temperature = "Temperature"
    case humidity = "Humidity"
    case pressure = "Pressure"

    var unit: String {
        switch self { case .temperature: "°C"; case .humidity: "%"; case .pressure: "hPa" }
    }

    func measured(_ bucket: AssistantRoomHistory.Bucket) -> Double? {
        switch self {
        case .temperature: bucket.temperatureC
        case .humidity: bucket.humidityPercent
        case .pressure: bucket.pressureHpa
        }
    }

    func formatted(_ value: Double) -> String {
        value.formatted(.number.precision(.fractionLength(0...1))) + " " + unit
    }
}

private struct RoomHistoryPeriodView: View {
    let device: CompanionState
    @Binding var days: Int
    @Binding var metric: RoomHistoryMetric
    @Environment(\.scenePhase) private var scenePhase
    @State private var resource: CompanionResource<AssistantRoomHistory>

    init(device: CompanionState, days: Binding<Int>, metric: Binding<RoomHistoryMetric>) {
        self.device = device
        _days = days
        _metric = metric
        _resource = State(initialValue: CompanionResource("room-history", query: [.init(name: "days", value: String(days.wrappedValue))]))
    }

    var body: some View {
        List {
            if device.client == nil {
                Section { Text("Pair Saoirse to see room history.") }.listRowBackground(SaoirseTheme.surface)
            } else {
                Section {
                    Picker("Time range", selection: $days) {
                        Text("24 hours").tag(1)
                        Text("7 days").tag(7)
                        Text("30 days").tag(30)
                    }
                    .pickerStyle(.segmented)
                    Picker("Measurement", selection: $metric) {
                        ForEach(RoomHistoryMetric.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                    }
                }
                .listRowBackground(SaoirseTheme.surface)
                if let history = resource.value {
                    measurements(history.buckets)
                } else if let problem = resource.problem {
                    Section {
                        Text(problem).foregroundStyle(.secondary)
                        Button("Refresh") { Task { await resource.refresh(using: device.client) } }
                    }
                    .listRowBackground(SaoirseTheme.surface)
                } else {
                    Section { ProgressView("Loading readings…") }.listRowBackground(SaoirseTheme.surface)
                }
            }
        }
        .saoirseGroupedCanvas()
        .navigationTitle("Room History")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await resource.refresh(using: device.client) }
        .task(id: scenePhase == .active ? device.pairing : nil) {
            if scenePhase == .active { await resource.refresh(using: device.client) }
        }
    }

    private struct Reading: Identifiable {
        let at: Date
        let value: Double
        var id: Date { at }
    }

    private func measurements(_ buckets: [AssistantRoomHistory.Bucket]) -> some View {
        let readings = buckets.compactMap { bucket in
            metric.measured(bucket).map { Reading(at: bucket.at, value: $0) }
        }.sorted { $0.at < $1.at }
        return Section {
            if let latest = readings.last {
                Chart(readings) { reading in
                    PointMark(x: .value("Time", reading.at),
                              y: .value("\(metric.rawValue) (\(metric.unit))", reading.value))
                        .foregroundStyle(SaoirseTheme.action)
                        .accessibilityLabel(reading.at.formatted(date: .abbreviated, time: .shortened))
                        .accessibilityValue(metric.formatted(reading.value))
                }
                .chartXScale(domain: Date.now.addingTimeInterval(-Double(days) * 86_400)...Date.now)
                .chartYScale(domain: .automatic(includesZero: false))
                .frame(height: 200)
                LabeledContent("Latest average", value: metric.formatted(latest.value))
                LabeledContent("Measured", value: latest.at.formatted(date: .abbreviated, time: .shortened))
                LabeledContent("Samples recorded", value: buckets.reduce(0) { $0 + $1.sampleCount }.formatted())
            } else {
                Text("No \(metric.rawValue.lowercased()) readings in this period.").foregroundStyle(.secondary)
            }
        } header: {
            Text("Hourly averages")
        }
        .listRowBackground(SaoirseTheme.surface)
    }
}
