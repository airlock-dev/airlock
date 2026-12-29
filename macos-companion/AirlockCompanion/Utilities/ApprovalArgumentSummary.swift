import Foundation

/// A bounded, display-only view of the arguments already supplied by the gateway.
struct ApprovalArgumentSummary {
    struct Row: Equatable {
        let label: String
        let value: String
    }

    private(set) var rows: [Row] = []
    private(set) var isTruncated = false
    private let maxRows: Int
    private let maxCharacters: Int
    private let maxLines: Int

    init(_ args: [String: JSONValue], maxRows: Int = 5, maxCharacters: Int = 120, maxLines: Int = 2) {
        self.maxRows = maxRows
        self.maxCharacters = maxCharacters
        self.maxLines = maxLines
        appendFields(args, parent: nil, depth: 0)
    }

    static func label(for key: String) -> String {
        let prefix = key.prefix(48)
        let words = prefix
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

    private func priority(_ key: String) -> Int {
        let name = key.lowercased()
        switch name {
        case "to", "recipient", "recipients", "address", "chat_guid", "chatguid", "target", "path", "url":
            return 0
        case "title", "subject", "text", "message", "body", "content", "filename", "file_name", "mime_type", "mimetype":
            return 1
        default:
            return name.hasSuffix("base64") || name.hasPrefix("base64_") || name == "base64data" ? 3 : 2
        }
    }

    private mutating func appendFields(_ fields: [String: JSONValue], parent: String?, depth: Int) {
        let ordered = fields.map { (key: $0.key, value: $0.value, priority: priority($0.key)) }
            .sorted { ($0.priority, $0.key) < ($1.priority, $1.key) }
        for field in ordered {
            guard rows.count < maxRows else {
                isTruncated = true
                break
            }
            let name = Self.label(for: field.key)
            let label = parent.map { "\($0) · \(name)" } ?? name
            append(field.value, label: label, isEncoded: field.priority == 3, depth: depth)
        }
    }

    private mutating func append(_ value: JSONValue, label: String, isEncoded: Bool, depth: Int) {
        switch value {
        case .object(let fields) where !fields.isEmpty && depth < 3:
            appendFields(fields, parent: label, depth: depth + 1)
        case .array(let items) where !items.isEmpty && depth < 3:
            for (index, item) in items.enumerated() {
                guard rows.count < maxRows else {
                    isTruncated = true
                    break
                }
                append(item, label: "\(label) \(index + 1)", isEncoded: isEncoded, depth: depth + 1)
            }
        case .object(let fields):
            let count = fields.count
            rows.append(Row(label: label, value: count == 1 ? "1 field" : "\(count) fields"))
            isTruncated = isTruncated || !fields.isEmpty
        case .array(let items):
            let count = items.count
            rows.append(Row(label: label, value: count == 1 ? "1 item" : "\(count) items"))
            isTruncated = isTruncated || !items.isEmpty
        case .string(let text):
            let display: String
            if text == "[REDACTED]" {
                display = "Redacted"
            } else if isEncoded || text.prefix(5).lowercased() == "data:" {
                display = "Encoded data"
            } else if text.isEmpty {
                display = "Empty text"
            } else {
                display = bounded(text)
            }
            rows.append(Row(label: label, value: display))
        default:
            let display = bounded(value.displayString)
            rows.append(Row(label: label, value: display))
        }
    }

    private mutating func bounded(_ text: String) -> String {
        let prefix = text.prefix(maxCharacters)
        let lines = prefix.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        let truncated = prefix.endIndex != text.endIndex || lines.count > maxLines
        isTruncated = isTruncated || truncated
        return truncated ? lines.prefix(maxLines).joined(separator: "\n") + "…" : text
    }
}
