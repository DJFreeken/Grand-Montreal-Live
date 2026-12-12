import Foundation
import CoreGraphics
import CoreText
import ImageIO
import UniformTypeIdentifiers

let outDir = CommandLine.arguments.count > 1
    ? CommandLine.arguments[1]
    : "."

try? FileManager.default.createDirectory(atPath: outDir, withIntermediateDirectories: true)

func renderIcon(size: Int, filename: String) {
    let s = CGFloat(size)
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let ctx = CGContext(
        data: nil, width: size, height: size,
        bitsPerComponent: 8, bytesPerRow: size * 4,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    )!

    // Background gradient (deep obsidian to midnight navy)
    let bgColors = [
        CGColor(red: 0.05, green: 0.08, blue: 0.15, alpha: 1.0),
        CGColor(red: 0.03, green: 0.04, blue: 0.08, alpha: 1.0),
    ] as CFArray
    if let grad = CGGradient(colorsSpace: colorSpace, colors: bgColors, locations: [0.0, 1.0]) {
        ctx.drawLinearGradient(grad, start: CGPoint(x: 0, y: s), end: CGPoint(x: s, y: 0), options: [])
    }

    // Stylized glowing transit lines crossing the icon (Metro Green, Orange, REM Lime, RTL Red)
    ctx.setLineCap(.round)
    let lines: [(CGPoint, CGPoint, CGFloat, CGFloat, CGFloat)] = [
        (CGPoint(x: s * 0.10, y: s * 0.25), CGPoint(x: s * 0.90, y: s * 0.72), 0.00, 0.70, 0.00), // Verte
        (CGPoint(x: s * 0.14, y: s * 0.78), CGPoint(x: s * 0.86, y: s * 0.30), 0.85, 0.34, 0.00), // Orange
        (CGPoint(x: s * 0.12, y: s * 0.52), CGPoint(x: s * 0.88, y: s * 0.52), 0.55, 0.78, 0.25), // REM
        (CGPoint(x: s * 0.56, y: s * 0.12), CGPoint(x: s * 0.84, y: s * 0.86), 0.85, 0.04, 0.24), // RTL
    ]
    for (p1, p2, r, g, b) in lines {
        // Glow
        ctx.beginPath()
        ctx.move(to: p1); ctx.addLine(to: p2)
        ctx.setStrokeColor(red: r, green: g, blue: b, alpha: 0.28)
        ctx.setLineWidth(s * 0.075)
        ctx.strokePath()
        // Core
        ctx.beginPath()
        ctx.move(to: p1); ctx.addLine(to: p2)
        ctx.setStrokeColor(red: r, green: g, blue: b, alpha: 0.95)
        ctx.setLineWidth(s * 0.028)
        ctx.strokePath()
    }

    // Center dark frosted badge
    let badgeW = s * 0.62
    let badgeH = s * 0.34
    let badgeRect = CGRect(x: (s - badgeW) / 2, y: (s - badgeH) / 2, width: badgeW, height: badgeH)
    let badgePath = CGPath(roundedRect: badgeRect, cornerWidth: s * 0.08, cornerHeight: s * 0.08, transform: nil)
    ctx.addPath(badgePath)
    ctx.setFillColor(red: 0.04, green: 0.06, blue: 0.11, alpha: 0.90)
    ctx.fillPath()
    ctx.addPath(badgePath)
    ctx.setStrokeColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 0.28)
    ctx.setLineWidth(s * 0.012)
    ctx.strokePath()

    // Crisp "MTL" text
    let font = CTFontCreateWithName("HelveticaNeue-Heavy" as CFString, s * 0.19, nil)
    let attrs: [NSAttributedString.Key: Any] = [
        NSAttributedString.Key(kCTFontAttributeName as String): font,
        NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(red: 0.98, green: 0.99, blue: 1.0, alpha: 1.0),
    ]
    let line = CTLineCreateWithAttributedString(NSAttributedString(string: "MTL", attributes: attrs))
    let bounds = CTLineGetBoundsWithOptions(line, [])
    ctx.textMatrix = .identity
    ctx.textPosition = CGPoint(x: (s - bounds.width) / 2 - bounds.origin.x, y: (s - bounds.height) / 2 - bounds.origin.y)
    CTLineDraw(line, ctx)

    // Save PNG
    if let img = ctx.makeImage() {
        let url = URL(fileURLWithPath: outDir).appendingPathComponent(filename)
        if let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) {
            CGImageDestinationAddImage(dest, img, nil)
            CGImageDestinationFinalize(dest)
        }
    }
}

renderIcon(size: 512, filename: "icon-512.png")
renderIcon(size: 192, filename: "icon-192.png")
renderIcon(size: 180, filename: "apple-touch-icon.png")
print("Generated PWA icons in \(outDir)")
