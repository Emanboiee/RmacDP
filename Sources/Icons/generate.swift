// Run with swift Sources/Icons/generate.swift to regenerate both .icns files.
import AppKit

let folder = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
let temp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
try FileManager.default.createDirectory(at: temp, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(at: temp) }

func render(_ size: Int, dark: Bool) -> Data {
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size,
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
        colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    let context = NSGraphicsContext(bitmapImageRep: bitmap)!.cgContext
    let unit = CGFloat(size) / 1024
    context.scaleBy(x: unit, y: unit)
    let tile = CGRect(x: 100, y: 100, width: 824, height: 824)
    let outline = CGPath(roundedRect: tile, cornerWidth: 184, cornerHeight: 184, transform: nil)
    context.saveGState()
    context.setShadow(offset: CGSize(width: 0, height: -12 * unit), blur: 22 * unit,
                      color: CGColor(gray: 0, alpha: 0.21))
    context.setFillColor(CGColor(gray: dark ? 0.065 : 0.99, alpha: 1))
    context.addPath(outline)
    context.fillPath()
    context.restoreGState()
    context.setStrokeColor(CGColor(gray: dark ? 1 : 0, alpha: 0.12))
    context.setLineWidth(2)
    context.addPath(outline)
    context.strokePath()

    // Snap the gap and both windows to whole pixels even at menu-sized resolutions.
    func snap(_ value: CGFloat) -> CGFloat { (value * unit).rounded() / unit }
    let gap = max(1 / unit, snap(36))
    let left = snap(224), right = snap(800), bottom = snap(304), top = snap(720)
    let x = snap(388), y = snap(560)
    let edge = right - (x - left)
    context.setFillColor(CGColor(gray: dark ? 0.99 : 0.065, alpha: 1))
    context.addLines(between: [
        CGPoint(x: left, y: top), CGPoint(x: edge, y: top),
        CGPoint(x: edge, y: y + gap), CGPoint(x: x - gap, y: y + gap),
        CGPoint(x: x - gap, y: snap(424)), CGPoint(x: left, y: snap(424))
    ])
    context.closePath()
    context.fillPath()
    context.fill(CGRect(x: x, y: bottom, width: right - x, height: y - bottom))
    return bitmap.representation(using: .png, properties: [:])!
}

for dark in [true, false] {
    let name = dark ? "RmacDPDark" : "RmacDPLight"
    let set = temp.appendingPathComponent(name + ".iconset")
    try FileManager.default.createDirectory(at: set, withIntermediateDirectories: false)
    for size in [16, 32, 128, 256, 512] {
        for scale in [1, 2] {
            let file = "icon_\(size)x\(size)" + (scale == 2 ? "@2x" : "") + ".png"
            try render(size * scale, dark: dark).write(to: set.appendingPathComponent(file))
        }
    }
    // Keep the GitHub preview in sync with the bundled artwork.
    try render(256, dark: dark).write(to: folder.appendingPathComponent(name + ".png"))
    let task = Process()
    task.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
    task.arguments = ["-c", "icns", set.path, "-o", folder.appendingPathComponent(name + ".icns").path]
    try task.run()
    task.waitUntilExit()
    guard task.terminationStatus == 0 else { exit(1) }
}
