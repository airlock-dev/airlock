import Combine
import Foundation
import XCTest
@testable import AirlockCompanion

@MainActor
final class IdleEfficiencyTests: XCTestCase {
    func testApplyGrantsDoesNotPublishWhenUnchanged() {
        let viewModel = AppViewModel()
        var changeCount = 0
        let cancellable = viewModel.objectWillChange.sink {
            changeCount += 1
        }
        defer { cancellable.cancel() }

        let now = Date(timeIntervalSince1970: 1_000)
        // Applying an empty list when already empty must not emit objectWillChange.
        viewModel.applyGrants([], now: now)
        XCTAssertEqual(changeCount, 0)

        let grant = ApprovalGrant(
            id: "g1",
            agentId: "agent",
            scope: ["kind": .string("tool"), "tool": .string("git/status")],
            expiresAt: now.addingTimeInterval(3600)
        )
        viewModel.applyGrants([grant], now: now)
        XCTAssertEqual(changeCount, 1)

        // Re-applying identical active grants must not emit objectWillChange.
        viewModel.applyGrants([grant], now: now)
        XCTAssertEqual(changeCount, 1)
    }

    func testNextExpirationDateIgnoresNoTimeoutRequests() {
        let base = Date(timeIntervalSince1970: 1_000)
        let noTimeout = ApprovalRequest(id: "a", code: "A", agentId: "ag", tool: "t", args: [:], timeoutMs: 0, receivedAt: base)
        XCTAssertNil(AppViewModel.nextExpirationDate(for: []))
        XCTAssertNil(AppViewModel.nextExpirationDate(for: [noTimeout]))

        let later = ApprovalRequest(id: "b", code: "B", agentId: "ag", tool: "t", args: [:], timeoutMs: 60_000, receivedAt: base)
        let sooner = ApprovalRequest(id: "c", code: "C", agentId: "ag", tool: "t", args: [:], timeoutMs: 15_000, receivedAt: base)
        XCTAssertEqual(
            AppViewModel.nextExpirationDate(for: [noTimeout, later, sooner]),
            sooner.deadline
        )
    }

    func testReconcileIntervalRelaxesOnlyWhenConnectedIdleAndHidden() {
        XCTAssertEqual(
            AppViewModel.reconcileInterval(connectionState: .connected, hasPending: false, isPanelVisible: false),
            Constants.PendingMaintenance.idleReconcileInterval
        )
        XCTAssertEqual(
            AppViewModel.reconcileInterval(connectionState: .connected, hasPending: true, isPanelVisible: false),
            Constants.PendingMaintenance.activeReconcileInterval
        )
        XCTAssertEqual(
            AppViewModel.reconcileInterval(connectionState: .connected, hasPending: false, isPanelVisible: true),
            Constants.PendingMaintenance.activeReconcileInterval
        )
        XCTAssertEqual(
            AppViewModel.reconcileInterval(connectionState: .disconnected("offline"), hasPending: false, isPanelVisible: false),
            Constants.PendingMaintenance.activeReconcileInterval
        )
    }

    func testCountdownTimelineScheduleStopsAtDeadline() {
        let start = Date(timeIntervalSince1970: 1_000)
        let deadline = start.addingTimeInterval(3)
        let schedule = CountdownTimelineSchedule(deadline: deadline)
        let entries = Array(schedule.entries(from: start, mode: .normal))

        XCTAssertEqual(entries, [
            start,
            start.addingTimeInterval(1),
            start.addingTimeInterval(2),
            deadline,
        ])
    }

    func testEphemeralSessionDisablesDiskCacheAndCookies() {
        let config = DashboardConnection.ephemeralSession.configuration
        XCTAssertNil(config.urlCache)
        XCTAssertNil(config.httpCookieStorage)
        XCTAssertFalse(config.httpShouldSetCookies)
    }

    func testParseDateSupportsFractionalStandardAndOffsetFormats() {
        XCTAssertNotNil(ApprovalRequest.parseDate("2026-06-25T00:00:00.000Z"))
        XCTAssertNotNil(ApprovalRequest.parseDate("2026-10-14T10:00:00Z"))
        XCTAssertNotNil(ApprovalRequest.parseDate("2026-10-14T12:00:00+02:00"))
        XCTAssertNil(ApprovalRequest.parseDate(nil))
        XCTAssertNil(ApprovalRequest.parseDate(""))
    }
}
