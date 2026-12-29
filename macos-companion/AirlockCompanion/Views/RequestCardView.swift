import AppKit
import SwiftUI

struct RequestCardView: View {
    let request: ApprovalRequest
    var isSelected: Bool = false
    var autoExpandWhenSelected: Bool = false
    let onShowDetails: () -> Void
    let onApprove: () -> Void
    let onDeny: () -> Void
    var onApproveWithGrant: ((GrantSpec) -> Void)? = nil

    @State private var isExpanded = false
    @State private var acted = false

    private var toolAction: String? {
        guard !request.isPlan, !request.isUserQuestion, !request.isResultReview,
              let name = request.tool.split(separator: "/", maxSplits: 1).last,
              !name.isEmpty else { return nil }
        return ApprovalArgumentSummary.label(for: String(name))
    }

    private var contextItems: [(title: String, value: String)] {
        var items: [(title: String, value: String)] = []

        if request.isUserQuestion, let context = request.questionContext {
            items.append((title: "Context", value: context))
        }
        if let reason = request.requestReason {
            items.append((title: "Request reason", value: reason))
        }
        if let note = request.requestNote {
            items.append((title: "Request note", value: note))
        }

        return items
    }

    private var borderColor: Color {
        if isSelected { return .accentColor }
        if request.escalated { return .orange.opacity(0.7) }
        return Color(nsColor: .separatorColor)
    }

    private var isEffectivelyExpanded: Bool {
        isExpanded || (autoExpandWhenSelected && isSelected)
    }

    private var showsExpandToggle: Bool {
        !(autoExpandWhenSelected && isSelected)
    }

    var body: some View {
        if !acted {
            cardContent
        }
    }

    private var cardContent: some View {
        VStack(alignment: .leading, spacing: 8) {
            // Header row: request title + countdown
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(toolAction ?? request.displayTitle)
                        .font(.system(size: 14, weight: .bold))
                        .foregroundStyle(Color.accentColor)

                    Text(toolAction == nil ? request.displaySubtitle : "\(request.agentId) · \(request.tool)")
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                        .lineLimit(2)

                    RequestBadgesView(request: request)
                        .padding(.top, 2)
                }

                Spacer()

                if request.timeoutMs > 0 {
                    CountdownTimerView(
                        deadline: request.deadline,
                        totalDuration: TimeInterval(request.timeoutMs) / 1000.0
                    )
                } else {
                    Text("No timeout")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(Color(nsColor: .controlBackgroundColor))
                        .clipShape(Capsule())
                }
            }

            if isEffectivelyExpanded && !contextItems.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(contextItems, id: \.title) { item in
                        VStack(alignment: .leading, spacing: 3) {
                            Text(item.title)
                                .font(.system(size: 10, weight: .medium))
                                .foregroundStyle(.secondary)

                            Text(item.value)
                                .font(.system(size: 11))
                                .foregroundStyle(.secondary)
                                .textSelection(.enabled)
                                .lineLimit(4)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(.quaternary.opacity(0.5))
                .clipShape(RoundedRectangle(cornerRadius: 6))
            }

            if request.isPlan {
                PlanEntriesView(entries: request.planEntries, maxVisible: isEffectivelyExpanded ? 12 : 4)
                    .padding(8)
                    .background(.quaternary.opacity(0.5))
                    .clipShape(RoundedRectangle(cornerRadius: 6))
            } else if !request.args.isEmpty {
                let summary = ApprovalArgumentSummary(
                    request.args,
                    maxRows: isEffectivelyExpanded ? 8 : 5,
                    maxCharacters: isEffectivelyExpanded ? 320 : 120,
                    maxLines: isEffectivelyExpanded ? 4 : 2
                )
                VStack(alignment: .leading, spacing: 6) {
                    ApprovalArgumentRows(summary: summary, valueLines: isEffectivelyExpanded ? 4 : 2)

                    if showsExpandToggle && (summary.isTruncated || isExpanded) {
                        Button(action: { isExpanded.toggle() }) {
                            Text(isExpanded ? "Show less" : "Show more")
                                .font(.system(size: 10))
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                        .focusable(false)
                        .focusEffectDisabled()
                    }
                }
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(.quaternary.opacity(0.5))
                .clipShape(RoundedRectangle(cornerRadius: 6))
            }

            Button(action: onShowDetails) {
                Label(request.isResultReview ? "Review result" : "View Details", systemImage: "doc.text.magnifyingglass")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()

            // Action buttons
            ApproveRejectButtons(
                onApprove: request.isResultReview ? nil : { acted = true; onApprove() },
                onDeny:    { acted = true; onDeny() },
                approveLabel: request.approveLabel,
                denyLabel: request.isResultReview ? "Withhold" : "Deny",
                grantOptions: request.escalated ? [] : request.grantOptions,
                onApproveWithGrant: onApproveWithGrant.map { approve in
                    { spec in acted = true; approve(spec) }
                }
            )
        }
        .padding(12)
        .background(.ultraThinMaterial)
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .stroke(borderColor, lineWidth: isSelected || request.escalated ? 2 : 0.5)
        )
    }
}

struct ApprovalArgumentRows: View {
    let summary: ApprovalArgumentSummary
    var valueLines = 2

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(Array(summary.rows.enumerated()), id: \.offset) { _, row in
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: row.label)
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    Text(verbatim: row.value)
                        .font(.system(size: 11))
                        .textSelection(.enabled)
                        .lineLimit(valueLines)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            if summary.isTruncated {
                Text("More in View Details")
                    .font(.system(size: 10))
                    .foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
