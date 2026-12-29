import XCTest
@testable import AirlockCompanion

final class ApprovalArgumentSummaryTests: XCTestCase {
    func testMultipartSummaryShowsMessageAndFileMetadataWithoutEncodedData() {
        let args: [String: JSONValue] = [
            "chat_guid": .string("iMessage;-;recipient@example.test"),
            "parts": .array([
                .object([
                    "data_base64": .string(String(repeating: "VEVTVA==", count: 2_000)),
                    "filename": .string("itinerary.pdf"),
                    "mime_type": .string("application/pdf"),
                ]),
                .object(["text": .string("Bonjour, voici en pièce jointe.")]),
            ]),
        ]

        let summary = ApprovalArgumentSummary(args)
        XCTAssertEqual(summary.rows.map(\.label), [
            "Chat GUID", "Parts 2 · Text", "Parts 1 · Filename", "Parts 1 · MIME type", "Parts 1 · Data base64",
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
        XCTAssertEqual(compact.rows.map(\.label), ["Description", "Tag List", "Metadata · Active"])
        XCTAssertEqual(compact.rows.first?.value, String(long.prefix(12)) + "…")
        XCTAssertTrue(compact.isTruncated)
        XCTAssertEqual(args["description"], .string(long))

        let expanded = ApprovalArgumentSummary(args, maxRows: 8, maxCharacters: 320)
        XCTAssertEqual(expanded.rows.first { $0.label == "Tag List" }?.value, "shared, review")
        XCTAssertEqual(expanded.rows.first { $0.label == "Metadata · Attempts" }?.value, "0")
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
        XCTAssertEqual(summary.rows.map(\.value), ["Redacted", "1 field", "Encoded data"])
        XCTAssertTrue(summary.isTruncated)
        XCTAssertEqual(summary.rows, ApprovalArgumentSummary(args, maxRows: 8, maxCharacters: 320, maxLines: 6).rows)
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

    func testRecipientListLeavesRoomForSubjectAndMessage() {
        let recipients = (1...8).map { JSONValue.string("r\($0)@example.test") }
        let summary = ApprovalArgumentSummary([
            "to": .array(recipients),
            "subject": .string("Itinerary"),
            "body": .string("Please review the itinerary."),
        ], maxRows: 3)

        XCTAssertEqual(summary.rows.map(\.label), ["To", "Body", "Subject"])
        XCTAssertTrue(summary.rows[0].value.hasSuffix("(+4 more)"))
        XCTAssertEqual(summary.rows[1].value, "Please review the itinerary.")
        XCTAssertTrue(summary.isTruncated)
    }

    func testNestedHeadersDoNotHideTheHTTPMethod() {
        let summary = ApprovalArgumentSummary([
            "url": .string("https://api.example.test/users/42"),
            "headers": .object([
                "accept": .string("application/json"),
                "authorization": .string("[REDACTED]"),
                "content-type": .string("application/json"),
                "user-agent": .string("test"),
            ]),
            "method": .string("DELETE"),
        ])

        XCTAssertEqual(summary.rows.map(\.label).prefix(2), ["Method", "URL"])
        XCTAssertEqual(summary.rows.first?.value, "DELETE")
    }

    func testEncodedFieldsAndAttachmentContentHideBytesButKeepPlainText() {
        let encoded = Data(repeating: 0x42, count: 128).base64EncodedString()
        let summary = ApprovalArgumentSummary([
            "message": .string("Data: the quarter's numbers are final."),
            "attachments": .array([.object([
                "filename": .string("itinerary.pdf"),
                "mimeType": .string("application/pdf"),
                "content": .string(encoded),
            ])]),
            "base64Content": .string(encoded),
            "image_b64": .string(encoded),
            "note": .string("Data:summary, plain text"),
        ], maxRows: 8)

        XCTAssertEqual(summary.rows.first?.value, "Data: the quarter's numbers are final.")
        XCTAssertEqual(summary.rows.first { $0.label == "Note" }?.value, "Data:summary, plain text")
        XCTAssertEqual(summary.rows.first { $0.label == "Attachments 1 · Filename" }?.value, "itinerary.pdf")
        XCTAssertEqual(summary.rows.filter { $0.value == "Encoded data" }.count, 3)
        XCTAssertFalse(summary.rows.contains { $0.value.contains(String(encoded.prefix(16))) })
    }
}
