import SwiftUI

struct BusWatchView: View {
    let device: CompanionState
    var notifiedWatchID: String? = nil

    @Environment(\.scenePhase) private var scenePhase
    @State private var watch: BusWatch?
    @State private var loaded = false
    @State private var problem: String?
    @State private var cancelling = false
    @State private var confirmationWatch: BusWatch?
    @State private var revision = 0

    var body: some View {
        TimelineView(.periodic(from: .now, by: 15)) { context in
            List {
                if device.client == nil {
                    Section { Text("Pair Saoirse to see Bus Watch.") }
                        .listRowBackground(SaoirseTheme.surface)
                } else if let watch {
                    if let notifiedWatchID, notifiedWatchID != watch.id {
                        Section { Text("This alert was for an earlier watch. Showing the current one.") }
                            .listRowBackground(SaoirseTheme.surface)
                    }
                    watchDetails(watch, now: context.date)
                } else if loaded {
                    Section {
                        if notifiedWatchID != nil { Text("This alert’s watch has ended or been replaced.") }
                        else { Text("No watch is running.") }
                    }
                    .listRowBackground(SaoirseTheme.surface)
                } else if problem == nil {
                    Section { ProgressView("Checking Bus Watch…") }
                        .listRowBackground(SaoirseTheme.surface)
                }
                if let problem {
                    Section {
                        Text(problem).foregroundStyle(.secondary)
                        Button("Refresh") { Task { await refresh() } }
                    }
                    .listRowBackground(SaoirseTheme.surface)
                }
                if loaded, watch?.status(at: context.date) != .active {
                    Section("Start a watch by voice") {
                        Text("“Watch Stop C at Elms Road and tell me when the next bus is five minutes away.”")
                    }
                    .listRowBackground(SaoirseTheme.surface)
                }
            }
            .saoirseGroupedCanvas()
            .refreshable { await refresh() }
        }
        .navigationTitle("Bus Watch")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: scenePhase == .active ? device.pairing : nil) {
            guard scenePhase == .active, device.client != nil else { return }
            while !Task.isCancelled {
                await refresh()
                try? await Task.sleep(for: .seconds(15))
            }
        }
        .onChange(of: device.pairing) {
            revision += 1
            watch = nil
            problem = nil
            loaded = false
        }
        .confirmationDialog("Cancel Bus Watch?", isPresented: Binding(get: { confirmationWatch != nil }, set: { isPresented in
            if !isPresented { confirmationWatch = nil }
        }), titleVisibility: .visible, presenting: confirmationWatch) { requestedWatch in
            Button("Cancel watch", role: .destructive) {
                Task { await cancel(requestedWatch) }
            }
        }
    }

    private func watchDetails(_ watch: BusWatch, now: Date) -> some View {
        let status = watch.status(at: now)
        return Section {
            Label(status.label, systemImage: status.symbol)
                .font(.headline)
                .foregroundStyle(status == .active ? SaoirseTheme.action : .primary)
            LabeledContent("Stop", value: "\(watch.stopLetter.rawValue) · Elms Road")
            LabeledContent("Bus", value: watch.line ?? "Any bus")
            LabeledContent("Notify before arrival", value: Duration.seconds(60 * watch.leadMinutes).formatted(.units(allowed: [.minutes], width: .abbreviated)))
            LabeledContent("Watch expiry", value: watch.expiresAt.formatted(date: .abbreviated, time: .shortened))
            if let arrival = watch.arrival {
                VStack(alignment: .leading, spacing: 4) {
                    Text("\(arrival.line) toward \(arrival.destination)").font(.headline)
                    Text("Expected at \(arrival.expectedAt.formatted(date: .omitted, time: .shortened))")
                        .foregroundStyle(.secondary)
                }
            }
            if status == .active {
                Button("Cancel watch", role: .destructive) { confirmationWatch = watch }
                    .disabled(cancelling)
            }
        }
        .listRowBackground(SaoirseTheme.surface)
    }

    private func refresh() async {
        guard let client = device.client, !cancelling else { return }
        revision += 1
        let requestRevision = revision
        do {
            let response: BusWatchResponse = try await client.get("bus-watch")
            guard !Task.isCancelled, device.client == client, revision == requestRevision else { return }
            watch = response.watch
            loaded = true
            problem = nil
        } catch {
            guard !Task.isCancelled, device.client == client, revision == requestRevision else { return }
            problem = error.localizedDescription
        }
    }

    private func cancel(_ requestedWatch: BusWatch) async {
        guard let client = device.client, let watch, watch.id == requestedWatch.id,
              watch.status(at: .now) == .active, !cancelling else { return }
        revision += 1
        cancelling = true
        var cancelError: String?
        do {
            try await client.delete("bus-watch", query: [URLQueryItem(name: "id", value: watch.id)])
            if device.client == client { self.watch?.status = .cancelled }
        } catch {
            cancelError = error.localizedDescription
        }
        cancelling = false
        guard device.client == client else { return }
        await refresh()
        if let cancelError, self.watch?.id == watch.id, self.watch?.status(at: .now) == .active {
            problem = cancelError
        }
    }
}

private extension BusWatch.Status {
    var label: String {
        switch self {
        case .active: "Watching"
        case .notified: "Alert sent"
        case .expired: "Expired"
        case .cancelled: "Cancelled"
        case .failed: "Watch ended early"
        }
    }

    var symbol: String {
        switch self {
        case .active: "clock"
        case .notified: "bell.badge"
        case .expired: "hourglass"
        case .cancelled: "xmark.circle"
        case .failed: "exclamationmark.circle"
        }
    }
}
