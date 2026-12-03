import SwiftUI

/// 1 Hz timeline schedule that stops yielding once `deadline` has passed so expired countdowns
/// never keep SwiftUI ticking.
struct CountdownTimelineSchedule: TimelineSchedule {
    let deadline: Date

    func entries(from startDate: Date, mode: Mode) -> Entries {
        Entries(current: startDate, deadline: deadline)
    }

    struct Entries: Sequence, IteratorProtocol {
        var current: Date
        let deadline: Date
        var emittedTerminal = false

        mutating func next() -> Date? {
            if current >= deadline {
                guard !emittedTerminal else { return nil }
                emittedTerminal = true
                return deadline
            }
            let value = current
            current = current.addingTimeInterval(1)
            return value
        }
    }
}

struct CountdownTimerView: View {
    let deadline: Date
    let totalDuration: TimeInterval

    private func remainingSeconds(at currentTime: Date) -> TimeInterval {
        max(0, deadline.timeIntervalSince(currentTime))
    }

    private func progress(at currentTime: Date) -> Double {
        guard totalDuration > 0 else { return 0 }
        return min(1, remainingSeconds(at: currentTime) / totalDuration)
    }

    private func color(for progress: Double) -> Color {
        if progress > 0.5 {
            return .green
        } else if progress > 0.2 {
            return .yellow
        } else {
            return .red
        }
    }

    var body: some View {
        TimelineView(CountdownTimelineSchedule(deadline: deadline)) { context in
            let remainingSeconds = remainingSeconds(at: context.date)
            let progress = progress(at: context.date)
            let color = color(for: progress)

            ZStack {
                Circle()
                    .stroke(color.opacity(0.2), lineWidth: 3)

                Circle()
                    .trim(from: 0, to: progress)
                    .stroke(color, style: StrokeStyle(lineWidth: 3, lineCap: .round))
                    .rotationEffect(.degrees(-90))

                Text("\(Int(remainingSeconds))")
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .foregroundStyle(color)
            }
            .transaction { $0.animation = nil }
            .frame(width: 32, height: 32)
        }
    }
}
