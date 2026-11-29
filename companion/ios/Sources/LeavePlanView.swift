import SwiftUI

struct LeavePlanView: View {
    let device: CompanionState
    var notifiedPlanID: String? = nil

    @Environment(\.scenePhase) private var scenePhase
    @State private var plan: LeavePlan?
    @State private var loaded = false
    @State private var problem: String?
    @State private var route: CompanionRoute?
    @State private var cancelling = false
    @State private var confirmationPlan: LeavePlan?
    @State private var revision = 0

    var body: some View {
        TimelineView(.periodic(from: .now, by: 15)) { context in
            List {
                if device.client == nil {
                    Section { Text("Pair Saoirse to see departure plans.") }
                        .listRowBackground(SaoirseTheme.surface)
                } else if let plan {
                    planDetails(plan, now: context.date)
                } else if loaded {
                    Section {
                        Text(notifiedPlanID == nil ? "No departure plan yet." : "This plan is no longer available.")
                        Text("Ask Saoirse “When should I leave for my next appointment?”")
                            .foregroundStyle(.secondary)
                    }
                    .listRowBackground(SaoirseTheme.surface)
                } else if problem == nil {
                    Section { ProgressView("Checking Leave on Time…") }
                        .listRowBackground(SaoirseTheme.surface)
                }
                if let problem {
                    Section {
                        Text(problem).foregroundStyle(.secondary)
                        Button("Refresh") { Task { await refresh() } }
                    }
                    .listRowBackground(SaoirseTheme.surface)
                }
            }
            .saoirseGroupedCanvas()
            .refreshable { await refresh() }
        }
        .navigationTitle("Leave on Time")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(item: $route) { current in RouteSheet(route: current) }
        .task(id: scenePhase == .active ? device.pairing : nil) {
            guard scenePhase == .active, device.client != nil else { return }
            while !Task.isCancelled {
                await refresh()
                try? await Task.sleep(for: .seconds(15))
            }
        }
        .onChange(of: device.pairing) {
            revision += 1
            plan = nil
            route = nil
            problem = nil
            loaded = false
        }
        .confirmationDialog("Cancel the departure reminder?", isPresented: Binding(get: { confirmationPlan != nil }, set: { isPresented in
            if !isPresented { confirmationPlan = nil }
        }), titleVisibility: .visible, presenting: confirmationPlan) { requestedPlan in
            Button("Cancel reminder", role: .destructive) {
                Task { await cancel(requestedPlan) }
            }
        }
    }

    private func planDetails(_ plan: LeavePlan, now: Date) -> some View {
        let status = plan.status(at: now)
        return Section {
            VStack(alignment: .leading, spacing: 6) {
                Text(plan.title).font(.headline)
                Label(status.label, systemImage: status.symbol)
                    .foregroundStyle(status == .scheduled ? SaoirseTheme.action : .secondary)
            }
            LabeledContent("Leave by", value: displayTime(plan.leaveAt))
                .font(.headline)
            LabeledContent("Expected arrival", value: displayTime(plan.arrivalAt))
            LabeledContent("Appointment", value: displayTime(plan.appointmentAt))
            LabeledContent("Route expiry", value: displayTime(plan.route.expiresAt))
            if plan.route(at: now) != nil {
                Button {
                    route = plan.route(at: .now)
                } label: {
                    Label("View route", systemImage: "map")
                }
            }
            if status == .scheduled {
                Button("Cancel reminder", role: .destructive) { confirmationPlan = plan }
                    .disabled(cancelling)
            }
        }
        .listRowBackground(SaoirseTheme.surface)
    }

    private func displayTime(_ date: Date) -> String {
        date.formatted(date: .abbreviated, time: .shortened)
    }

    private func refresh() async {
        guard let client = device.client, !cancelling else { return }
        revision += 1
        let requestRevision = revision
        let query = notifiedPlanID.map { [URLQueryItem(name: "id", value: $0)] } ?? []
        do {
            let response: LeavePlanResponse = try await client.get("leave-plan", query: query)
            guard !Task.isCancelled, device.client == client, revision == requestRevision else { return }
            if let notifiedPlanID, response.plan?.id != notifiedPlanID { plan = nil }
            else { plan = response.plan }
            loaded = true
            problem = nil
        } catch {
            guard !Task.isCancelled, device.client == client, revision == requestRevision else { return }
            problem = error.localizedDescription
        }
    }

    private func cancel(_ requestedPlan: LeavePlan) async {
        guard let client = device.client, let plan, plan.id == requestedPlan.id,
              plan.status(at: .now) == .scheduled, !cancelling else { return }
        revision += 1
        cancelling = true
        var cancelError: String?
        do {
            try await client.delete("leave-plan", query: [URLQueryItem(name: "id", value: plan.id)])
            if device.client == client { self.plan?.status = .cancelled }
        } catch {
            cancelError = error.localizedDescription
        }
        cancelling = false
        guard device.client == client else { return }
        await refresh()
        if let cancelError, self.plan?.id == plan.id, self.plan?.status(at: .now) == .scheduled {
            problem = cancelError
        }
    }
}

private extension LeavePlan.Status {
    var label: String {
        switch self {
        case .scheduled: "Reminder scheduled"
        case .reminded: "Reminder sent"
        case .cancelled: "Reminder cancelled"
        case .expired: "Reminder expired"
        case .failed: "Reminder failed"
        }
    }

    var symbol: String {
        switch self {
        case .scheduled: "clock"
        case .reminded: "bell.badge"
        case .cancelled: "xmark.circle"
        case .expired: "hourglass"
        case .failed: "exclamationmark.circle"
        }
    }
}
