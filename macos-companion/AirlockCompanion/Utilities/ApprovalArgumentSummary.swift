import Foundation

/// A bounded, display-only view of the arguments already supplied by the gateway.
struct ApprovalArgumentSummary {
    struct Row: Equatable {
        let label: String
        let value: String
    }

    private struct Argument {
        let label: String
        let value: JSONValue
        let priority: Int
        let depth: Int
        var encoded = false
    }

    private static let inspectionLimit = 128
    private static let arraySampleLimit = 16
    private static let listValueLimit = 4
    private static let payloadNames: Set<String> = [
        "attachment", "blob", "body", "bytes", "content", "data", "file", "image", "payload",
    ]

    private(set) var rows: [Row] = []
    private(set) var isTruncated = false
    private let maxCharacters: Int
    private let maxLines: Int

    init(_ args: [String: JSONValue], maxRows: Int = 5, maxCharacters: Int = 120, maxLines: Int = 2) {
        self.maxCharacters = maxCharacters
        self.maxLines = maxLines

        var queue: [Argument] = []
        enqueueFields(args, parent: nil, depth: 0, into: &queue)
        var candidates: [Argument] = []
        var next = 0
        // Visit siblings before descending so a large object cannot use the whole inspection budget.
        while next < queue.count {
            let argument = queue[next]
            next += 1
            switch argument.value {
            case .object(let fields) where !fields.isEmpty && argument.depth < 3:
                enqueueFields(fields, parent: argument.label, depth: argument.depth + 1, into: &queue)
            case .array(let items) where argument.depth < 3 && items.prefix(Self.arraySampleLimit).contains(where: Self.isContainer):
                let count = min(items.count, Self.arraySampleLimit, Self.inspectionLimit - queue.count)
                isTruncated = isTruncated || count < items.count
                for (index, item) in items.prefix(count).enumerated() {
                    queue.append(Argument(
                        label: "\(argument.label) \(index + 1)",
                        value: item,
                        priority: argument.priority,
                        depth: argument.depth + 1,
                        encoded: argument.encoded
                    ))
                }
            default:
                candidates.append(argument)
            }
        }

        let ordered = candidates.enumerated().sorted {
            ($0.element.priority, $0.offset) < ($1.element.priority, $1.offset)
        }
        isTruncated = isTruncated || ordered.count > maxRows
        for (_, field) in ordered.prefix(maxRows) {
            let value = displayValue(for: field.value, encoded: field.encoded)
            rows.append(Row(label: field.label, value: value))
        }
    }

    static func label(for key: String) -> String {
        let prefix = key.prefix(48)
        let words = prefix
            .replacingOccurrences(of: "([A-Z]+)([A-Z][a-z])", with: "$1 $2", options: .regularExpression)
            .replacingOccurrences(of: "([a-z0-9])([A-Z])", with: "$1 $2", options: .regularExpression)
            .split { $0 == "_" || $0 == "-" || $0.isWhitespace }
            .map { word in
                ["id", "guid", "url", "uri", "mime", "api", "http"].contains(word.lowercased())
                    ? word.uppercased()
                    : String(word)
            }
            .joined(separator: " ")
        let label = words.isEmpty ? "Argument" : words
        return label.prefix(1).uppercased() + label.dropFirst() + (prefix.endIndex == key.endIndex ? "" : "…")
    }

    private mutating func enqueueFields(
        _ fields: [String: JSONValue], parent: String?, depth: Int, into queue: inout [Argument]
    ) {
        guard queue.count < Self.inspectionLimit else {
            isTruncated = true
            return
        }
        let namedFields = fields.map { (key: $0.key, name: Self.normalized($0.key), value: $0.value) }
        let hasFileMetadata = namedFields.contains { ["filename", "mimetype", "mediatype"].contains($0.name) }
        let ordered = namedFields.map { field in
            let encoded = Self.isEncodedField(field.name) || (field.value.plainString.map { text in
                Self.isDataURL(text) || (hasFileMetadata && Self.payloadNames.contains(field.name) && Self.looksLikeBase64(text))
            } ?? false)
            return (key: field.key, value: field.value, priority: encoded ? 5 : Self.priority(field.name), encoded: encoded)
        }.sorted { ($0.priority, $0.key) < ($1.priority, $1.key) }
        let count = min(ordered.count, Self.inspectionLimit - queue.count)
        isTruncated = isTruncated || count < ordered.count
        for field in ordered.prefix(count) {
            let label = Self.label(for: field.key)
            queue.append(Argument(
                label: parent.map { "\($0) · \(label)" } ?? label,
                value: field.value,
                priority: field.priority,
                depth: depth,
                encoded: field.encoded
            ))
        }
    }

    private static func normalized(_ key: String) -> String {
        key.lowercased().filter { $0 != "_" && $0 != "-" }
    }

    private static func priority(_ name: String) -> Int {
        switch name {
        case "action", "command", "cmd", "method", "operation":
            return 0
        case "to", "recipient", "recipients", "address", "chatguid", "target", "destination",
             "channel", "channelid", "path", "url", "repo", "repository":
            return 1
        case "title", "subject", "text", "message", "body", "content", "query", "sql":
            return 2
        case "filename", "mimetype", "mediatype", "cc", "bcc", "from":
            return 3
        default:
            return 4
        }
    }

    private static func isEncodedField(_ name: String) -> Bool {
        for marker in ["base64", "b64"] {
            if name.hasSuffix(marker) {
                return true
            }
            if name.hasPrefix(marker) && payloadNames.contains(String(name.dropFirst(marker.count))) {
                return true
            }
        }
        return false
    }

    private static func isDataURL(_ text: String) -> Bool {
        let prefix = text.prefix(256)
        guard prefix.prefix(5).lowercased() == "data:", let comma = prefix.firstIndex(of: ",") else { return false }
        let header = prefix.dropFirst(5)[..<comma]
        guard !header.contains(where: \.isWhitespace) else { return false }
        let mediaType = header.prefix(while: { $0 != ";" })
        let components = mediaType.split(separator: "/", omittingEmptySubsequences: false)
        return mediaType.isEmpty || (components.count == 2 && components.allSatisfy { !$0.isEmpty })
    }

    private static func looksLikeBase64(_ text: String) -> Bool {
        // Use this only when the same object supplies file metadata.
        let bytes = text.utf8
        guard bytes.count >= 64, bytes.count % 4 != 1 else { return false }
        func isBase64Byte(_ byte: UInt8) -> Bool {
            switch byte {
            case 65...90, 97...122, 48...57, 43, 47, 45, 95, 61: return true
            default: return false
            }
        }
        return bytes.prefix(128).allSatisfy(isBase64Byte) && bytes.suffix(24).allSatisfy(isBase64Byte)
    }

    private static func isContainer(_ value: JSONValue) -> Bool {
        switch value {
        case .object, .array: true
        default: false
        }
    }

    private mutating func displayValue(for value: JSONValue, encoded: Bool) -> String {
        switch value {
        case .object(let fields):
            isTruncated = isTruncated || !fields.isEmpty
            return fields.count == 1 ? "1 field" : "\(fields.count) fields"
        case .array(let items):
            if items.prefix(Self.arraySampleLimit).contains(where: Self.isContainer) {
                isTruncated = true
                return items.count == 1 ? "1 item" : "\(items.count) items"
            }
            if items.isEmpty {
                return "0 items"
            }
            let sample = items.prefix(Self.listValueLimit).map { displayValue(for: $0, encoded: encoded) }
            let remaining = items.count - sample.count
            isTruncated = isTruncated || remaining > 0
            let value = bounded(sample.joined(separator: ", "))
            return remaining > 0 ? "\(value) (+\(remaining) more)" : value
        case .string(let text):
            if text == "[REDACTED]" { return "Redacted" }
            if text.isEmpty { return "Empty text" }
            if encoded || Self.isDataURL(text) { return "Encoded data" }
            return bounded(text)
        default:
            return bounded(value.displayString)
        }
    }

    private mutating func bounded(_ text: String) -> String {
        let prefix = text.prefix(maxCharacters)
        var lines = prefix.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        if lines.last?.isEmpty == true {
            lines.removeLast()
        }
        let truncated = prefix.endIndex != text.endIndex || lines.count > maxLines
        isTruncated = isTruncated || truncated
        return truncated ? lines.prefix(maxLines).joined(separator: "\n") + "…" : text
    }
}
