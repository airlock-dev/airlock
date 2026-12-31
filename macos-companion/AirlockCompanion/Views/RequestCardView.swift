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
    @State private var clipped = false
    @State private var acted = false

    private var toolAction: String? {
        guard !request.isPlan, !request.isUserQuestion, !request.isResultReview,
              let name = request.tool.split(separator: "/").last,
              !name.isEmpty else { return nil }
        return ApprovalArgumentSummary.label(for: String(name))
    }

    private var subtitle: String {
        guard toolAction != nil else { return request.displaySubtitle }
        return [request.tool, request.agentId].filter { !$0.isEmpty }.joined(separator: " · ")
    }

    private var detailsTitle: String {
        request.isResultReview ? "Review result" : "View Details"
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

                    Text(subtitle)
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
                let summary = argumentSummary(expanded: isEffectivelyExpanded)
                let canExpand = !isEffectivelyExpanded && (
                    clipped || (summary.isTruncated && summary.rows != argumentSummary(expanded: true).rows)
                )
                VStack(alignment: .leading, spacing: 6) {
                    ApprovalArgumentRows(summary: summary, valueLines: isEffectivelyExpanded ? 6 : 2)
                        .onPreferenceChange(ClippedArgument.self) { clipped = $0 }

                    if (summary.isTruncated || clipped) && (isEffectivelyExpanded || !canExpand) {
                        Text("More in \(detailsTitle)")
                            .font(.system(size: 10))
                            .foregroundStyle(.secondary)
                    }

                    if showsExpandToggle && (canExpand || isExpanded) {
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
                Label(detailsTitle, systemImage: "doc.text.magnifyingglass")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
            .focusable(false)
            .focusEffectDisabled()

            // Action buttons
            ApproveRejectButtons(
                onApprove: request.isResultReview || request.risk?.confirm == true ? nil : { acted = true; onApprove() },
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

    private func argumentSummary(expanded: Bool) -> ApprovalArgumentSummary {
        ApprovalArgumentSummary(
            request.args,
            maxRows: expanded ? 8 : 5,
            maxCharacters: expanded ? 320 : 120,
            maxLines: expanded ? 6 : 2
        )
    }
}

struct ClippedArgument: PreferenceKey {
    static let defaultValue = false

    static func reduce(value: inout Bool, nextValue: () -> Bool) {
        value = nextValue() || value
    }
}

struct ApprovalArgumentRows: View {
    let summary: ApprovalArgumentSummary
    var valueLines = 2

    private var labelWidth: CGFloat {
        summary.rows.contains { $0.label.contains(" · ") } ? 120 : 76
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(summary.rows.enumerated()), id: \.offset) { _, row in
                HStack(alignment: .firstTextBaseline, spacing: 12) {
                    Text(verbatim: row.label)
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                        .truncationMode(.middle)
                        .frame(width: labelWidth, alignment: .leading)
                    let value = Text(verbatim: row.value)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(.primary)
                    value
                        .lineLimit(valueLines)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                        .background {
                            // Wrapping can clip values below the formatter's character limit.
                            GeometryReader { visible in
                                value.fixedSize(horizontal: false, vertical: true)
                                    .background {
                                        GeometryReader { full in
                                            Color.clear.preference(
                                                key: ClippedArgument.self,
                                                value: full.size.height > visible.size.height + 0.5
                                            )
                                        }
                                    }
                                    .hidden()
                            }
                        }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
