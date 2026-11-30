import SwiftUI

struct MorningBriefView: View {
    let device: CompanionState
    var notifiedBriefID: String? = nil
    @State private var resource = CompanionResource<AssistantMorningBrief>("morning-brief")
    @State private var operationError: String?
    @State private var origin = ""
    private var startingPoint: String { origin.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        AssistantPage(title: "Morning Brief", device: device, resource: resource, operationError: $operationError) { data in
            if let notifiedBriefID, data.brief?.id != notifiedBriefID {
                Section { Text("This brief has been replaced or is no longer available.").foregroundStyle(.secondary) }
                    .listRowBackground(SaoirseTheme.surface)
            }
            if let brief = data.brief {
                details(brief)
            } else if notifiedBriefID == nil {
                Section { Text("No brief yet.").foregroundStyle(.secondary) }.listRowBackground(SaoirseTheme.surface)
            }
            Section {
                TextField("Starting point for directions (optional)", text: $origin)
                    .textContentType(.fullStreetAddress)
                    .disabled(resource.updating)
                if resource.updating {
                    ProgressView("Preparing brief…")
                } else {
                    Button(data.brief == nil ? "Prepare brief" : "Update brief", systemImage: "sun.horizon") {
                        Task { await generate() }
                    }
                    .disabled(!startingPoint.isEmpty && !(2...160).contains(startingPoint.utf16.count))
                }
            }
            .listRowBackground(SaoirseTheme.surface)
        }
        .onChange(of: device.pairing) { origin = "" }
    }

    @ViewBuilder
    private func details(_ brief: AssistantMorningBrief.Brief) -> some View {
        Section("Next appointment") {
            if let appointment = brief.appointment {
                Text(appointment.title).font(.headline)
                LabeledContent("Starts", value: appointment.startAt.formatted(date: .abbreviated, time: .shortened))
                if let location = appointment.location { LabeledContent("Location", value: location) }
            } else {
                Text("No upcoming appointment in this brief.").foregroundStyle(.secondary)
            }
        }
        .listRowBackground(SaoirseTheme.surface)

        if let departure = brief.departure {
            Section("Departure") {
                LabeledContent("Leave", value: departure.leaveAt.formatted(date: .abbreviated, time: .shortened))
                LabeledContent("Arrive", value: departure.arrivalAt.formatted(date: .abbreviated, time: .shortened))
                LabeledContent("From", value: departure.route.origin)
                LabeledContent("To", value: departure.route.destination)
                Text("\(departure.route.mode.label) · \(departure.route.durationMinutes.formatted(.number.precision(.fractionLength(0)))) min")
                    .foregroundStyle(.secondary)
                if let steps = departure.route.steps, !steps.isEmpty {
                    DisclosureGroup("Route steps") {
                        ForEach(Array(steps.enumerated()), id: \.offset) { index, step in
                            LabeledContent("Step \(index + 1)", value: step.instruction)
                        }
                    }
                }
            }
            .listRowBackground(SaoirseTheme.surface)
        }

        Section("Reminders") {
            if brief.reminders.isEmpty { Text("No reminders in this brief.").foregroundStyle(.secondary) }
            ForEach(Array(brief.reminders.enumerated()), id: \.offset) { _, reminder in
                VStack(alignment: .leading, spacing: 4) {
                    Text(reminder.text)
                    Text(reminder.dueAt.formatted(date: .abbreviated, time: .shortened))
                        .font(.subheadline).foregroundStyle(.secondary)
                }
                .accessibilityElement(children: .combine)
            }
        }
        .listRowBackground(SaoirseTheme.surface)

        Section {
            ForEach(Array(brief.notices.enumerated()), id: \.offset) { _, notice in
                Text(notice).foregroundStyle(.secondary)
            }
            LabeledContent("Prepared", value: brief.generatedAt.formatted(date: .abbreviated, time: .shortened))
        }
        .listRowBackground(SaoirseTheme.surface)
    }

    private func generate() async {
        struct Request: Encodable { let origin: String? }
        let start = startingPoint
        operationError = nil
        do {
            try await resource.perform(using: device.client, replacing: { client, _ in
                let data = try await client.send(resource.path, method: "POST", body: Request(origin: start.isEmpty ? nil : start))
                return try CompanionClient.decode(data)
            })
        } catch is CancellationError {
            return
        } catch {
            operationError = error.localizedDescription
        }
    }
}
