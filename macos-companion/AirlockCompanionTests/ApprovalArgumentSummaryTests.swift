import XCTest
@testable import AirlockCompanion

final class ApprovalArgumentSummaryTests: XCTestCase {
    func testMultipartSummaryShowsMessageAndFileMetadataWithoutEncodedData() {
        let args: [String: JSONValue] = [
            "chat_guid": .string("iMessage;-;recipient@example.test"),
            "parts": .array([
                .object(["text": .string("Bonjour, voici en pièce jointe.")]),
                .object([
                    "data_base64": .string(String(repeating: "VEVTVA==", count: 2_000)),
                    "filename": .string("itinerary.pdf"),
                    "mime_type": .string("application/pdf"),
                ]),
            ]),
        ]

        let summary = ApprovalArgumentSummary(args)
        XCTAssertEqual(summary.rows.map(\.label), [
            "Chat GUID", "Parts 1 · Text", "Parts 2 · Filename", "Parts 2 · MIME type", "Parts 2 · Data base64",
        ])
        XCTAssertEqual(summary.rows.map(\.value), [
            "iMessage;-;recipient@example.test", "Bonjour, voici en pièce jointe.", "itinerary.pdf",
            "application/pdf", "Encoded data",
        ])
        XCTAssertFalse(summary.isTruncated)
    }

    func testUnknownToolArgumentsAreBoundedAndUnmodified() {
        let long = String(repeating: "👩🏾‍💻", count: 200)
        let args: [String: JSONValue] = [
            "description": .string(long),
            "metadata": .object(["active": .bool(false), "attempts": .number(0)]),
            "tagList": .array([.string("shared"), .string("review")]),
        ]

        let compact = ApprovalArgumentSummary(args, maxRows: 3, maxCharacters: 12)
        XCTAssertEqual(compact.rows.map(\.label), ["Description", "Metadata · Active", "Metadata · Attempts"])
        XCTAssertEqual(compact.rows.map(\.value), [String(long.prefix(12)) + "…", "false", "0"])
        XCTAssertTrue(compact.isTruncated)
        XCTAssertEqual(args["description"], .string(long))

        let expanded = ApprovalArgumentSummary(args, maxRows: 8, maxCharacters: 320)
        XCTAssertEqual(expanded.rows.map(\.label).suffix(2), ["Tag List 1", "Tag List 2"])
        XCTAssertEqual(expanded.rows.first?.value, long)
        XCTAssertFalse(expanded.isTruncated)
    }

    func testDeepValuesDataURLsAndRedactedValuesStayCompact() {
        let args: [String: JSONValue] = [
            "blob": .string("data:application/octet-stream;base64,VEVTVA=="),
            "metadata": .object(["nested": .array([.object(["child": .object(["value": .string("hidden")])])])]),
            "token": .string("[REDACTED]"),
        ]

        let summary = ApprovalArgumentSummary(args)
        XCTAssertEqual(summary.rows.map(\.value), ["Encoded data", "1 field", "Redacted"])
        XCTAssertTrue(summary.isTruncated)
    }

    func testExplicitLineBreaksCanBeExpanded() {
        let args: [String: JSONValue] = ["message": .string("First line\nSecond line\nThird line")]
        let compact = ApprovalArgumentSummary(args)
        XCTAssertEqual(compact.rows.first?.value, "First line\nSecond line…")
        XCTAssertTrue(compact.isTruncated)

        let expanded = ApprovalArgumentSummary(args, maxLines: 4)
        XCTAssertEqual(expanded.rows.first?.value, "First line\nSecond line\nThird line")
        XCTAssertFalse(expanded.isTruncated)
    }
}
