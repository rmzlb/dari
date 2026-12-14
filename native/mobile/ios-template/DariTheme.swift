import SwiftUI
import UIKit

enum DariTheme {
    static let bg = Color(red: 12/255, green: 12/255, blue: 13/255)
    static let surface = Color(red: 21/255, green: 21/255, blue: 23/255)
    static let surfaceRaised = Color(red: 29/255, green: 29/255, blue: 32/255)
    static let hairline = Color.white.opacity(0.09)
    static let ink = Color(red: 243/255, green: 242/255, blue: 238/255)
    static let muted = Color(red: 152/255, green: 152/255, blue: 158/255)
    static let amber = Color(red: 232/255, green: 181/255, blue: 62/255)
    static let green = Color(red: 34/255, green: 197/255, blue: 94/255)
    static let red = Color(red: 239/255, green: 68/255, blue: 68/255)
    static let blue = Color(red: 96/255, green: 165/255, blue: 250/255)
}

enum DariHaptic {
    static func impact(_ style: UIImpactFeedbackGenerator.FeedbackStyle = .light) {
        UIImpactFeedbackGenerator(style: style).impactOccurred()
    }
    static func notify(_ type: UINotificationFeedbackGenerator.FeedbackType) {
        UINotificationFeedbackGenerator().notificationOccurred(type)
    }
}

/// Custom vector-drawn Dari Nasrid courtyard arch + 8-point Rub el Hizb star emblem.
struct DariArchMark: View {
    var size: CGFloat = 64

    var body: some View {
        Canvas { ctx, sz in
            let s = min(sz.width, sz.height)
            let scale = s / 64.0

            // Bone-white squircle tile
            let rect = CGRect(x: 0, y: 0, width: s, height: s)
            ctx.fill(Path(roundedRect: rect, cornerRadius: 15 * scale, style: .continuous), with: .color(DariTheme.ink))

            // Obsidian Nasrid arch
            var arch = Path()
            arch.move(to: CGPoint(x: 19.5 * scale, y: 64 * scale))
            arch.addLine(to: CGPoint(x: 19.5 * scale, y: 40 * scale))
            arch.addCurve(
                to: CGPoint(x: 32 * scale, y: 13.5 * scale),
                control1: CGPoint(x: 19.5 * scale, y: 24 * scale),
                control2: CGPoint(x: 25 * scale, y: 15.5 * scale)
            )
            arch.addCurve(
                to: CGPoint(x: 44.5 * scale, y: 40 * scale),
                control1: CGPoint(x: 39 * scale, y: 15.5 * scale),
                control2: CGPoint(x: 44.5 * scale, y: 24 * scale)
            )
            arch.addLine(to: CGPoint(x: 44.5 * scale, y: 64 * scale))
            arch.closeSubpath()
            ctx.fill(arch, with: .color(DariTheme.bg))

            // 8-point amber Rub el Hizb star centered at (32, 32)
            let cx = 32 * scale
            let cy = 32 * scale
            let outerR = 5.4 * scale
            let innerR = 3.9 * scale
            var star = Path()
            for i in 0..<16 {
                let angle = (Double(i) * .pi / 8.0) - .pi / 2.0
                let r = (i % 2 == 0) ? outerR : innerR
                let pt = CGPoint(x: cx + CGFloat(cos(angle)) * r, y: cy + CGFloat(sin(angle)) * r)
                if i == 0 { star.move(to: pt) } else { star.addLine(to: pt) }
            }
            star.closeSubpath()
            ctx.fill(star, with: .color(DariTheme.amber))
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

struct DariCard<Content: View>: View {
    let content: Content
    init(@ViewBuilder content: () -> Content) { self.content = content() }

    var body: some View {
        content
            .padding(16)
            .background(DariTheme.surface)
            .overlay(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .stroke(DariTheme.hairline, lineWidth: 1)
            )
            .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
    }
}
