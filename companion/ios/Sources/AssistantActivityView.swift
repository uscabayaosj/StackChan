import SwiftUI

struct AssistantActivityView: View {
    let device: CompanionState
    @State private var resource = CompanionResource<AssistantActivity>("activity")

    var body: some View {
        AssistantPage(title: "Activity", device: device, resource: resource, operationError: .constant(nil)) { data in
            Section {
                if data.activity.isEmpty { Text("No assistant activity yet.").foregroundStyle(.secondary) }
                ForEach(data.activity) { event in
                    if event.outcomes.isEmpty {
                        summary(for: event)
                    } else {
                        DisclosureGroup {
                            AssistantOutcomeRows(outcomes: event.outcomes)
                        } label: {
                            summary(for: event)
                        }
                    }
                }
            }
            .listRowBackground(SaoirseTheme.surface)
        }
    }

    private func summary(for event: AssistantActivity.Event) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(event.action).font(.headline)
            Text("\(event.source.capitalized) · \(event.at.formatted(date: .abbreviated, time: .shortened))")
                .font(.subheadline).foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
    }
}
