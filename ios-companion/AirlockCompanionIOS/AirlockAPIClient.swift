import Foundation

struct AirlockAPIClient: Sendable {
    var baseURL: URL
    var bearerToken: String?

    /// The gateway URL, only when it uses HTTPS: every request carries a bearer secret.
    static func secureBaseURL(from string: String) -> URL? {
        guard let url = URL(string: string.trimmingCharacters(in: .whitespacesAndNewlines)),
              url.scheme?.lowercased() == "https",
              url.host?.isEmpty == false
        else { return nil }
        return url
    }

    /// `path` appended to the base URL, keeping any path prefix (a gateway behind a reverse proxy
    /// at `https://host/airlock`). Resolving `/mobile/…` relative to the base would drop it.
    func url(for path: String) -> URL? {
        var base = baseURL.absoluteString
        while base.hasSuffix("/") {
            base.removeLast()
        }
        return URL(string: base + path)
    }

    func registerDevice(name: String, pushToken: String, adminSecret: String) async throws -> DeviceRegistrationResponse {
        struct Body: Encodable {
            let name: String
            let platform: String
            let pushToken: String
        }

        var client = self
        client.bearerToken = adminSecret
        return try await client.request(
            path: "/mobile/devices/register",
            method: "POST",
            body: Body(name: name, platform: "ios", pushToken: pushToken),
            response: DeviceRegistrationResponse.self
        )
    }

    func updateDevicePushToken(_ pushToken: String) async throws {
        struct Body: Encodable {
            let pushToken: String
        }

        let _: EmptyResponse = try await request(
            path: "/mobile/device",
            method: "PUT",
            body: Body(pushToken: pushToken),
            response: EmptyResponse.self
        )
    }

    func unregisterCurrentDevice() async throws {
        let _: EmptyResponse = try await request(
            path: "/mobile/device",
            method: "DELETE",
            body: Optional<EmptyBody>.none,
            response: EmptyResponse.self
        )
    }

    func pendingApprovals(timeoutInterval: TimeInterval = 60) async throws -> [ApprovalRequest] {
        let response = try await request(
            path: "/mobile/approvals",
            method: "GET",
            body: Optional<EmptyBody>.none,
            response: ApprovalListResponse.self,
            timeoutInterval: timeoutInterval
        )
        return response.approvals
    }

    func approvalHistory(limit: Int = 50) async throws -> [ApprovalRequest] {
        let response = try await request(
            path: "/mobile/approvals/history?limit=\(limit)",
            method: "GET",
            body: Optional<EmptyBody>.none,
            response: ApprovalListResponse.self
        )
        return response.approvals
    }

    func approvalPreview(id: String, confirm: Bool = false) async throws -> ApprovalPreview {
        do {
            return try await request(
                path: "/mobile/approvals/\(id)/preview",
                method: "POST",
                body: confirm ? ["confirm": true] : nil,
                response: ApprovalPreview.self
            )
        } catch AirlockAPIError.unsupportedPreview {
            return ApprovalPreview(status: "unavailable")
        }
    }

    func activityEvents() async throws -> [ActivityEvent] {
        let response = try await request(
            path: "/mobile/activity",
            method: "GET",
            body: Optional<EmptyBody>.none,
            response: ActivityListResponse.self
        )
        return response.events
    }

    @discardableResult
    func decide(
        id: String,
        decision: ApprovalDecision,
        remember: RememberMode? = nil,
        durationMs: Int? = nil,
        reason: String? = nil,
        grant: GrantRequest? = nil,
        reviewToken: String? = nil
    ) async throws -> DecisionResponse {
        let body = DecisionRequest(
            decision: decision,
            remember: remember,
            durationMs: durationMs,
            reason: reason,
            grant: grant,
            reviewToken: reviewToken
        )
        return try await request(
            path: "/mobile/approvals/\(id)/decision",
            method: "POST",
            body: body,
            response: DecisionResponse.self
        )
    }

    /// Approve one request and also allow similar calls for a while.
    @discardableResult
    func approve(id: String, grant: GrantRequest?) async throws -> DecisionResponse {
        try await decide(id: id, decision: .approved, grant: grant)
    }

    /// Decide an explicit list of approvals. Escalated requests are skipped on approve.
    @discardableResult
    func decideMany(ids: [String], decision: ApprovalDecision, reason: String? = nil) async throws -> DecisionResponse {
        try await request(
            path: "/mobile/approvals/decisions",
            method: "POST",
            body: BulkDecisionRequest(ids: ids, decision: decision, reason: reason),
            response: DecisionResponse.self
        )
    }

    /// Decide a notification batch by batch id or code. Throws `batchNotFound` once it is gone.
    @discardableResult
    func decideBatch(_ batchIdOrCode: String, decision: ApprovalDecision, reason: String? = nil) async throws -> DecisionResponse {
        try await request(
            path: "/mobile/batches/\(pathComponent(batchIdOrCode))/decision",
            method: "POST",
            body: BatchDecisionRequest(decision: decision, reason: reason),
            response: DecisionResponse.self
        )
    }

    func grants() async throws -> [ApprovalGrant] {
        let response = try await request(
            path: "/mobile/grants",
            method: "GET",
            body: Optional<EmptyBody>.none,
            response: GrantListResponse.self
        )
        return response.grants
    }

    func revokeGrant(id: String) async throws {
        let _: EmptyResponse = try await request(
            path: "/mobile/grants/\(pathComponent(id))",
            method: "DELETE",
            body: Optional<EmptyBody>.none,
            response: EmptyResponse.self
        )
    }

    private func pathComponent(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? value
    }

    private func request<Body: Encodable, Response: Decodable>(
        path: String,
        method: String,
        body: Body?,
        response: Response.Type,
        timeoutInterval: TimeInterval = 60
    ) async throws -> Response {
        guard let url = url(for: path) else {
            throw URLError(.badURL)
        }

        var request = URLRequest(url: url)
        request.timeoutInterval = timeoutInterval
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let bearerToken {
            request.setValue("Bearer \(bearerToken)", forHTTPHeaderField: "Authorization")
        }
        if let body {
            request.httpBody = try JSONEncoder.airlock.encode(body)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }

        let (data, urlResponse) = try await URLSession.shared.data(for: request)
        guard let httpResponse = urlResponse as? HTTPURLResponse else {
            throw URLError(.badServerResponse)
        }
        guard (200...299).contains(httpResponse.statusCode) else {
            let serverError = try? JSONDecoder().decode(ServerErrorResponse.self, from: data)
            if httpResponse.statusCode == 409, serverError?.code == "approval_resolved" {
                throw AirlockAPIError.alreadyResolved
            }
            if httpResponse.statusCode == 404 && path.hasPrefix("/mobile/batches/") {
                throw AirlockAPIError.batchNotFound
            }
            // Checked before the generic error: Fastify's own 404 body carries `error: "Not Found"`.
            if httpResponse.statusCode == 404 && path.hasSuffix("/preview") {
                throw AirlockAPIError.unsupportedPreview
            }
            if let message = serverError?.error {
                throw AirlockAPIError.server(message)
            }
            let message = String(data: data, encoding: .utf8) ?? "HTTP \(httpResponse.statusCode)"
            throw AirlockAPIError.server(message)
        }
        if response == EmptyResponse.self, data.isEmpty || data == Data("{}".utf8) {
            return EmptyResponse() as! Response
        }
        return try JSONDecoder.airlock.decode(Response.self, from: data)
    }
}

enum AirlockAPIError: Error, LocalizedError {
    case alreadyResolved
    case batchNotFound
    case server(String)
    case unsupportedPreview

    var errorDescription: String? {
        switch self {
        case .alreadyResolved:
            return "Approval already resolved."
        case .batchNotFound:
            return "Batch already resolved."
        case .server(let message):
            return message
        case .unsupportedPreview:
            return "Approval previews are not supported by this gateway."
        }
    }
}

private struct ServerErrorResponse: Decodable {
    let error: String
    let code: String?
}

private struct EmptyBody: Encodable {}

struct EmptyResponse: Decodable {
    init() {}
}

extension JSONDecoder {
    static var airlock: JSONDecoder {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { decoder in
            let container = try decoder.singleValueContainer()
            let value = try container.decode(String.self)
            if let date = ISO8601DateFormatter.airlockWithFractionalSeconds.date(from: value) {
                return date
            }
            if let date = ISO8601DateFormatter.airlock.date(from: value) {
                return date
            }
            throw DecodingError.dataCorruptedError(
                in: container,
                debugDescription: "Invalid ISO8601 date: \(value)"
            )
        }
        return decoder
    }
}

extension JSONEncoder {
    static var airlock: JSONEncoder {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        return encoder
    }
}

private extension ISO8601DateFormatter {
    static let airlockWithFractionalSeconds: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    static let airlock: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()
}
