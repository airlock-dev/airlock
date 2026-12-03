import Foundation

enum Constants {
    static let defaultDashboardURL = "http://127.0.0.1:4113"
    static let sseEventsPath = "/mobile/approvals/stream"
    static let healthPath = "/health"
    static let pendingPath = "/mobile/approvals"

    static let bulkDecisionPath = "/mobile/approvals/decisions"
    static let grantsPath = "/mobile/grants"

    static func approvalDecisionPath(id: String) -> String {
        "/mobile/approvals/\(id)/decision"
    }

    static func batchDecisionPath(batch: String) -> String {
        "/mobile/batches/\(batch)/decision"
    }

    static func grantPath(id: String) -> String {
        "/mobile/grants/\(id)"
    }

    enum UserDefaultsKeys {
        static let dashboardURL = "dashboardURL"
        static let gatewayToken = "gatewayToken"
        static let soundEnabled = "soundEnabled"
        static let approveShortcutKey = "approveShortcutKey"
        static let denyShortcutKey = "denyShortcutKey"
        static let autoExpandSelectedRequest = "autoExpandSelectedRequest"
        static let displayDensity = "displayDensity"
        static let companionWindowWidth = "companionWindowWidth"
        static let companionWindowHeight = "companionWindowHeight"
        static let lastNotificationActionError = "lastNotificationActionError"
        static let lastNotificationDeliveryError = "lastNotificationDeliveryError"
    }

    enum LegacyDefaults {
        static let suiteNames = [
            "com.airlock.companion"
        ]
    }

    enum NotificationCategory {
        static let approvalRequest = "APPROVAL_REQUEST"
        /// Approve/Deny only: escalated requests, plans and questions get no "allow" shortcuts.
        static let approvalRequestPlain = "APPROVAL_REQUEST_PLAIN"
        static let resultReview = "APPROVAL_RESULT_REVIEW"
        static let reviewAction = "REVIEW_RESULT"
        static let approveAction = "APPROVE_ACTION"
        static let allowOneHourAction = "ALLOW_ONE_HOUR_ACTION"
        static let alwaysAllowAction = "ALWAYS_ALLOW_ACTION"
        static let denyAction = "DENY_ACTION"
    }

    static let maxResolvedRequests = 20

    enum Reconnect {
        static let initialDelay: TimeInterval = 1.0
        static let openTimeout: TimeInterval = 5.0
        static let maxDelay: TimeInterval = 30.0
        static let multiplier: Double = 2.0
    }

    enum Updates {
        static let repositoryOwner = "airlock-dev"
        static let repositoryName = "airlock"
        static let tagPrefix = "companion-v"
        static let checkInterval: TimeInterval = 3600
        static let releasesURL = URL(string: "https://api.github.com/repos/\(repositoryOwner)/\(repositoryName)/releases?per_page=20")!
    }

    enum PendingMaintenance {
        /// Safety-net reconciliation cadence while SSE is healthy, panel is closed, and nothing is pending.
        static let idleReconcileInterval: TimeInterval = 60.0
        /// Faster fallback cadence while requests are pending, panel is open, or SSE is disconnected.
        static let activeReconcileInterval: TimeInterval = 15.0
        /// Sleep tolerance so macOS can coalesce timer wakeups and allow App Nap.
        static let reconcileTolerance: TimeInterval = 5.0
    }
}
