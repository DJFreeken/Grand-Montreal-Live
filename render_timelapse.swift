import Foundation
import CoreGraphics
import CoreText
import ImageIO

// ---------------------------------------------------------------------------
// Config — 1920x1080 @ 60fps, 35s (04:30 -> 01:30, Weekday SE)
// ---------------------------------------------------------------------------
let W = 1920
let H = 1080
let FPS = 60
let DURATION_SEC = 35
let TOTAL_FRAMES = FPS * DURATION_SEC // 2100 frames
let START_TIME: Double = 4.5 * 3600.0  // 04:30
let END_TIME: Double   = 25.5 * 3600.0 // 01:30 (+1 day)

let Z = 12
let X_MIN = 1205
let X_MAX = 1215
let Y_MIN = 1462
let Y_MAX = 1467

// Super-sampled z=12 projection centered on Greater Montreal
let MAP_SCALE: Double = 0.78125 // 1080px = 5.4 tiles vertically, 1920px = 9.6 tiles horizontally
let CENTER_TILE_X: Double = 1210.45
let CENTER_TILE_Y: Double = 1464.78

let TILE_WORLD_PX = Double(1 << Z) * 256.0
let ORIGIN_WORLD_X = CENTER_TILE_X * 256.0 - (Double(W) * 0.5) / MAP_SCALE
let ORIGIN_WORLD_Y = CENTER_TILE_Y * 256.0 - (Double(H) * 0.5) / MAP_SCALE

let baseDir = CommandLine.arguments.count > 1
    ? CommandLine.arguments[1]
    : FileManager.default.currentDirectoryPath

@inline(__always)
func project(_ lon: Double, _ lat: Double) -> (Double, Double) {
    let wx = ((lon + 180.0) / 360.0) * TILE_WORLD_PX
    let latRad = lat * .pi / 180.0
    let wy = (1.0 - log(tan(latRad) + 1.0 / cos(latRad)) / .pi) * 0.5 * TILE_WORLD_PX
    return ((wx - ORIGIN_WORLD_X) * MAP_SCALE, (wy - ORIGIN_WORLD_Y) * MAP_SCALE)
}

// ---------------------------------------------------------------------------
// Data Structures
// ---------------------------------------------------------------------------
struct RGB { let r: CGFloat; let g: CGFloat; let b: CGFloat }

func parseHexColor(_ hex: String) -> RGB {
    let clean = hex.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
    guard clean.count == 6, let val = UInt32(clean, radix: 16) else {
        return RGB(r: 0.0, g: 0.62, b: 0.88)
    }
    return RGB(
        r: CGFloat((val >> 16) & 0xFF) / 255.0,
        g: CGFloat((val >> 8) & 0xFF) / 255.0,
        b: CGFloat(val & 0xFF) / 255.0
    )
}

struct ShapePt { let x: Double; let y: Double; let d: Double }
struct StopPt  { let t: Double; let d: Double }

struct Trip {
    let agencyIdx: Int // 0=METRO, 1=REM, 2=STM, 3=RTL, 4=STL
    let isRail: Bool
    let color: RGB
    let shapeIdx: Int
    let start: Double
    let end: Double
    let pts: [StopPt]
}

func loadJSON(_ relPath: String) -> Any {
    let url = URL(fileURLWithPath: baseDir).appendingPathComponent(relPath)
    let data = try! Data(contentsOf: url)
    return try! JSONSerialization.jsonObject(with: data, options: [])
}

// ---------------------------------------------------------------------------
// Load Regional GTFS JSON Data
// ---------------------------------------------------------------------------
fputs("Loading Greater Montreal GTFS data...\n", stderr)

var routeColors: [String: RGB] = [:]
if let routesArr = loadJSON("public/data/routes.json") as? [[String: Any]] {
    for r in routesArr {
        if let id = r["id"] as? String, let col = r["color"] as? String {
            routeColors[id] = parseHexColor(col)
        }
    }
}

var shapesList: [[ShapePt]] = []
var shapeIdToIdx: [String: Int] = [:]
if let shapesDict = loadJSON("public/data/shapes.json") as? [String: [[Double]]] {
    shapesList.reserveCapacity(shapesDict.count)
    for (shid, pts) in shapesDict {
        var arr: [ShapePt] = []
        arr.reserveCapacity(pts.count)
        for p in pts {
            let (px, py) = project(p[0], p[1])
            arr.append(ShapePt(x: px, y: py, d: p[2]))
        }
        shapeIdToIdx[shid] = shapesList.count
        shapesList.append(arr)
    }
}

let agencies = ["METRO", "REM", "STM", "RTL", "STL"]
var busTrips: [Trip] = []
var railTrips: [Trip] = []

for (aIdx, code) in agencies.enumerated() {
    let isRail = (code == "METRO" || code == "REM")
    if let schedArr = loadJSON("public/data/sched_\(code)_SE.json") as? [[String: Any]] {
        for t in schedArr {
            guard let rid = t["r"] as? String,
                  let shid = t["s"] as? String,
                  let shIdx = shapeIdToIdx[shid],
                  let st = (t["st"] as? NSNumber)?.doubleValue,
                  let en = (t["en"] as? NSNumber)?.doubleValue,
                  let rawPts = t["pts"] as? [[Any]] else { continue }
            var spts: [StopPt] = []
            spts.reserveCapacity(rawPts.count)
            for rp in rawPts {
                if let tv = (rp[0] as? NSNumber)?.doubleValue,
                   let dv = (rp[1] as? NSNumber)?.doubleValue {
                    spts.append(StopPt(t: tv, d: dv))
                }
            }
            if spts.count >= 2 {
                let col = routeColors[rid] ?? RGB(r: 0.0, g: 0.62, b: 0.88)
                let tr = Trip(agencyIdx: aIdx, isRail: isRail, color: col, shapeIdx: shIdx, start: st, end: en, pts: spts)
                if isRail { railTrips.append(tr) } else { busTrips.append(tr) }
            }
        }
    }
}

busTrips.sort { $0.start < $1.start }
railTrips.sort { $0.start < $1.start }
fputs("Loaded \(busTrips.count) bus trips + \(railTrips.count) rail trips (\(shapesList.count) shapes).\n", stderr)

// Precompute 120-bucket regional sparkline
let SPARK_BUCKETS = 120
var sparkCounts = [Int](repeating: 0, count: SPARK_BUCKETS)
var sparkMax = 1
for b in 0..<SPARK_BUCKETS {
    let t = START_TIME + (Double(b) + 0.5) / Double(SPARK_BUCKETS) * (END_TIME - START_TIME)
    var c = 0
    for tr in busTrips {
        if tr.start > t { break }
        if tr.end >= t { c += 1 }
    }
    for tr in railTrips {
        if tr.start > t { break }
        if tr.end >= t { c += 1 }
    }
    sparkCounts[b] = c
    if c > sparkMax { sparkMax = c }
}

// ---------------------------------------------------------------------------
// Build Dark Basemap Backdrop (1920x1080) + Networks + Rail Stations
// ---------------------------------------------------------------------------
fputs("Stitching dark OSM basemap & regional transit layers...\n", stderr)

let colorSpace = CGColorSpaceCreateDeviceRGB()
let bitmapInfo = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue

func makeContext() -> CGContext {
    let ctx = CGContext(
        data: nil, width: W, height: H,
        bitsPerComponent: 8, bytesPerRow: W * 4,
        space: colorSpace, bitmapInfo: bitmapInfo
    )!
    ctx.translateBy(x: 0, y: CGFloat(H))
    ctx.scaleBy(x: 1, y: -1)
    ctx.interpolationQuality = .high
    return ctx
}

let bgCtx = makeContext()
bgCtx.setFillColor(red: 0.035, green: 0.05, blue: 0.09, alpha: 1.0)
bgCtx.fill(CGRect(x: 0, y: 0, width: W, height: H))

let tileDrawSize = 256.0 * MAP_SCALE
for tx in X_MIN...X_MAX {
    for ty in Y_MIN...Y_MAX {
        let tilePath = "\(baseDir)/data/tiles/\(Z)_\(tx)_\(ty).png"
        guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: tilePath) as CFURL, nil),
              let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else { continue }
        let drawX = (Double(tx) * 256.0 - ORIGIN_WORLD_X) * MAP_SCALE
        let drawY = (Double(ty) * 256.0 - ORIGIN_WORLD_Y) * MAP_SCALE
        bgCtx.saveGState()
        bgCtx.translateBy(x: CGFloat(drawX), y: CGFloat(drawY + tileDrawSize))
        bgCtx.scaleBy(x: 1, y: -1)
        bgCtx.draw(img, in: CGRect(x: 0, y: 0, width: tileDrawSize + 0.5, height: tileDrawSize + 0.5))
        bgCtx.restoreGState()
    }
}

// Dark nocturnal cartography tone mapping
if let rawPtr = bgCtx.data {
    let buf = rawPtr.bindMemory(to: UInt8.self, capacity: W * H * 4)
    for i in stride(from: 0, to: W * H * 4, by: 4) {
        let b = Double(buf[i]) / 255.0
        let g = Double(buf[i + 1]) / 255.0
        let r = Double(buf[i + 2]) / 255.0
        let invR = 1.0 - r, invG = 1.0 - g, invB = 1.0 - b
        let luma = 0.299 * invR + 0.587 * invG + 0.114 * invB
        var nr = (luma * 0.68 + invR * 0.32) * 0.68
        var ng = (luma * 0.68 + invG * 0.32) * 0.72
        var nb = (luma * 0.68 + invB * 0.32) * 0.85 + 0.022
        nr = max(0.032, min(1.0, pow(nr, 1.28)))
        ng = max(0.044, min(1.0, pow(ng, 1.25)))
        nb = max(0.070, min(1.0, pow(nb, 1.18)))
        buf[i]     = UInt8(nb * 255.0)
        buf[i + 1] = UInt8(ng * 255.0)
        buf[i + 2] = UInt8(nr * 255.0)
        buf[i + 3] = 255
    }
}

// Draw route networks (subtle bus web, then vivid glowing Métro & REM corridors)
if let geo = loadJSON("public/data/routes_geo.json") as? [String: Any],
   let features = geo["features"] as? [[String: Any]] {
    bgCtx.setLineCap(.round)
    bgCtx.setLineJoin(.round)

    // 1. Bus lines
    bgCtx.setLineWidth(1.1)
    for f in features {
        guard let props = f["properties"] as? [String: Any],
              let agency = props["agency"] as? String,
              agency != "METRO" && agency != "REM",
              let colHex = props["color"] as? String,
              let geom = f["geometry"] as? [String: Any],
              let coords = geom["coordinates"] as? [[Double]],
              coords.count >= 2 else { continue }
        let c = parseHexColor(colHex)
        bgCtx.beginPath()
        for (idx, pt) in coords.enumerated() {
            let (px, py) = project(pt[0], pt[1])
            if idx == 0 { bgCtx.move(to: CGPoint(x: px, y: py)) }
            else { bgCtx.addLine(to: CGPoint(x: px, y: py)) }
        }
        bgCtx.setStrokeColor(red: c.r, green: c.g, blue: c.b, alpha: 0.14)
        bgCtx.strokePath()
    }

    // 2. Métro & REM glowing tracks
    for f in features {
        guard let props = f["properties"] as? [String: Any],
              let agency = props["agency"] as? String,
              agency == "METRO" || agency == "REM",
              let colHex = props["color"] as? String,
              let geom = f["geometry"] as? [String: Any],
              let coords = geom["coordinates"] as? [[Double]],
              coords.count >= 2 else { continue }
        let c = parseHexColor(colHex)
        bgCtx.beginPath()
        for (idx, pt) in coords.enumerated() {
            let (px, py) = project(pt[0], pt[1])
            if idx == 0 { bgCtx.move(to: CGPoint(x: px, y: py)) }
            else { bgCtx.addLine(to: CGPoint(x: px, y: py)) }
        }
        // Soft glow
        bgCtx.setLineWidth(8.0)
        bgCtx.setStrokeColor(red: c.r, green: c.g, blue: c.b, alpha: 0.22)
        bgCtx.strokePath()
        // Crisp track core
        bgCtx.beginPath()
        for (idx, pt) in coords.enumerated() {
            let (px, py) = project(pt[0], pt[1])
            if idx == 0 { bgCtx.move(to: CGPoint(x: px, y: py)) }
            else { bgCtx.addLine(to: CGPoint(x: px, y: py)) }
        }
        bgCtx.setLineWidth(2.8)
        bgCtx.setStrokeColor(red: c.r, green: c.g, blue: c.b, alpha: 0.85)
        bgCtx.strokePath()
    }
}

// Draw Métro & REM station dots
if let stations = loadJSON("public/data/rail_stations.json") as? [[String: Any]] {
    for st in stations {
        guard let lon = (st["lon"] as? NSNumber)?.doubleValue,
              let lat = (st["lat"] as? NSNumber)?.doubleValue,
              let agency = st["agency"] as? String else { continue }
        let (px, py) = project(lon, lat)
        bgCtx.setFillColor(red: 0.04, green: 0.06, blue: 0.11, alpha: 1.0)
        bgCtx.fillEllipse(in: CGRect(x: px - 2.6, y: py - 2.6, width: 5.2, height: 5.2))
        if agency == "REM" {
            bgCtx.setStrokeColor(red: 0.55, green: 0.78, blue: 0.25, alpha: 0.95)
        } else {
            bgCtx.setStrokeColor(red: 0.92, green: 0.95, blue: 0.99, alpha: 0.90)
        }
        bgCtx.setLineWidth(1.3)
        bgCtx.strokeEllipse(in: CGRect(x: px - 2.6, y: py - 2.6, width: 5.2, height: 5.2))
    }
}

// Subtle vignette
let vignetteColors = [
    CGColor(red: 0.02, green: 0.03, blue: 0.06, alpha: 0.0),
    CGColor(red: 0.02, green: 0.03, blue: 0.06, alpha: 0.55)
] as CFArray
if let grad = CGGradient(colorsSpace: colorSpace, colors: vignetteColors, locations: [0.58, 1.0]) {
    let center = CGPoint(x: Double(W) * 0.5, y: Double(H) * 0.5)
    bgCtx.drawRadialGradient(
        grad, startCenter: center, startRadius: CGFloat(H) * 0.35,
        endCenter: center, endRadius: CGFloat(W) * 0.62,
        options: [.drawsAfterEndLocation]
    )
}

let backdropImage = bgCtx.makeImage()!

// ---------------------------------------------------------------------------
// Interpolation Helpers
// ---------------------------------------------------------------------------
@inline(__always)
func sampleShape(_ pts: [ShapePt], atDist target: Double) -> (Double, Double, Double) {
    let n = pts.count
    if n == 0 { return (-100, -100, 0) }
    if n == 1 || target <= pts[0].d {
        let p0 = pts[0], p1 = pts[min(1, n - 1)]
        return (p0.x, p0.y, atan2(p1.y - p0.y, p1.x - p0.x))
    }
    if target >= pts[n - 1].d {
        let p0 = pts[n - 2], p1 = pts[n - 1]
        return (p1.x, p1.y, atan2(p1.y - p0.y, p1.x - p0.x))
    }
    var lo = 0, hi = n - 1
    while lo + 1 < hi {
        let mid = (lo + hi) >> 1
        if pts[mid].d <= target { lo = mid } else { hi = mid }
    }
    let a = pts[lo], b = pts[lo + 1]
    let span = b.d - a.d
    let f = span > 0.001 ? (target - a.d) / span : 0.0
    return (a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f, atan2(b.y - a.y, b.x - a.x))
}

@inline(__always)
func tripDist(_ trip: Trip, at simSec: Double) -> Double {
    let pts = trip.pts
    var lo = 0, hi = pts.count - 1
    while lo + 1 < hi {
        let mid = (lo + hi) >> 1
        if pts[mid].t <= simSec { lo = mid } else { hi = mid }
    }
    let p0 = pts[lo], p1 = pts[lo + 1]
    let dt = p1.t - p0.t
    let f = dt > 0.0 ? max(0.0, min(1.0, (simSec - p0.t) / dt)) : 0.0
    return p0.d + (p1.d - p0.d) * f
}

// ---------------------------------------------------------------------------
// Text & HUD Helpers
// ---------------------------------------------------------------------------
let fontTitle   = CTFontCreateWithName("HelveticaNeue-Bold" as CFString, 21, nil)
let fontSub     = CTFontCreateWithName("HelveticaNeue-Medium" as CFString, 13, nil)
let fontLogo    = CTFontCreateWithName("HelveticaNeue-Heavy" as CFString, 21, nil)
let fontClock   = CTFontCreateWithName("Menlo-Bold" as CFString, 38, nil)
let fontCounter = CTFontCreateWithName("Menlo-Bold" as CFString, 22, nil)
let fontCaption = CTFontCreateWithName("HelveticaNeue-Bold" as CFString, 10.5, nil)
let fontLegend  = CTFontCreateWithName("HelveticaNeue-Bold" as CFString, 12.5, nil)
let fontEdge    = CTFontCreateWithName("Menlo-Regular" as CFString, 13, nil)

func drawText(_ ctx: CGContext, _ str: String, font: CTFont, color: CGColor, x: CGFloat, y: CGFloat, alignRight: Bool = false) {
    let attrs: [NSAttributedString.Key: Any] = [
        NSAttributedString.Key(kCTFontAttributeName as String): font,
        NSAttributedString.Key(kCTForegroundColorAttributeName as String): color
    ]
    let line = CTLineCreateWithAttributedString(NSAttributedString(string: str, attributes: attrs))
    var drawX = x
    if alignRight {
        drawX = x - CTLineGetBoundsWithOptions(line, []).width
    }
    ctx.saveGState()
    ctx.textMatrix = CGAffineTransform(scaleX: 1, y: -1)
    ctx.textPosition = CGPoint(x: drawX, y: y)
    CTLineDraw(line, ctx)
    ctx.restoreGState()
}

func fillRoundedRect(_ ctx: CGContext, _ rect: CGRect, radius: CGFloat, fill: CGColor, stroke: CGColor? = nil, lineWidth: CGFloat = 1) {
    let path = CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil)
    ctx.addPath(path)
    ctx.setFillColor(fill)
    ctx.fillPath()
    if let s = stroke {
        ctx.addPath(path)
        ctx.setStrokeColor(s)
        ctx.setLineWidth(lineWidth)
        ctx.strokePath()
    }
}

// ---------------------------------------------------------------------------
// Render Loop -> Raw BGRA to stdout (piped to ffmpeg)
// ---------------------------------------------------------------------------
let frameCtx = makeContext()
let frameBytesCount = W * H * 4
let stdoutFD = FileHandle.standardOutput

let whiteColor  = CGColor(red: 0.96, green: 0.97, blue: 0.99, alpha: 1.0)
let mutedColor  = CGColor(red: 0.62, green: 0.69, blue: 0.78, alpha: 1.0)
let accentCyan  = CGColor(red: 0.22, green: 0.74, blue: 0.97, alpha: 1.0)
let badgeBlue   = CGColor(red: 0.0,  green: 0.62, blue: 0.88, alpha: 1.0)
let glassFill   = CGColor(red: 0.04, green: 0.06, blue: 0.11, alpha: 0.84)
let glassBorder = CGColor(red: 1.0,  green: 1.0,  blue: 1.0,  alpha: 0.14)

let legendColors: [(String, CGColor)] = [
    ("Métro", CGColor(red: 0.0,  green: 0.70, blue: 0.0,  alpha: 1.0)),
    ("REM",   CGColor(red: 0.55, green: 0.78, blue: 0.25, alpha: 1.0)),
    ("STM",   CGColor(red: 0.0,  green: 0.62, blue: 0.88, alpha: 1.0)),
    ("RTL",   CGColor(red: 0.85, green: 0.04, blue: 0.24, alpha: 1.0)),
    ("STL",   CGColor(red: 0.23, green: 0.51, blue: 0.96, alpha: 1.0)),
]

fputs("Rendering \(TOTAL_FRAMES) frames (1920x1080 @ \(FPS)fps)...\n", stderr)
let tStart = CFAbsoluteTimeGetCurrent()

for frame in 0..<TOTAL_FRAMES {
    let progress = Double(frame) / Double(TOTAL_FRAMES - 1)
    let simSec = START_TIME + progress * (END_TIME - START_TIME)

    // 1. Draw cached dark basemap + networks + stations
    frameCtx.saveGState()
    frameCtx.translateBy(x: 0, y: CGFloat(H))
    frameCtx.scaleBy(x: 1, y: -1)
    frameCtx.draw(backdropImage, in: CGRect(x: 0, y: 0, width: W, height: H))
    frameCtx.restoreGState()

    var activeTotal = 0
    var agencyCounts = [0, 0, 0, 0, 0]
    frameCtx.setLineCap(.round)

    // 2. Draw all active buses (STM, RTL, STL) + glowing road trails
    for tr in busTrips {
        if tr.start > simSec { break }
        if tr.end < simSec { continue }
        activeTotal += 1
        agencyCounts[tr.agencyIdx] += 1

        let dist = tripDist(tr, at: simSec)
        let sPts = shapesList[tr.shapeIdx]
        let (hx, hy, _) = sampleShape(sPts, atDist: dist)
        if hx < -20 || hx > Double(W) + 20 || hy < -20 || hy > Double(H) + 20 { continue }

        let c = tr.color
        // 4-step glowing motion trail
        let trailLen = 580.0
        var px = hx, py = hy
        for s in 1...4 {
            let td = max(0.0, dist - trailLen * Double(s) / 4.0)
            let (tx, ty, _) = sampleShape(sPts, atDist: td)
            let alpha = CGFloat(1.0 - Double(s) / 5.0) * 0.62
            frameCtx.beginPath()
            frameCtx.move(to: CGPoint(x: px, y: py))
            frameCtx.addLine(to: CGPoint(x: tx, y: ty))
            frameCtx.setStrokeColor(red: c.r, green: c.g, blue: c.b, alpha: alpha)
            frameCtx.setLineWidth(CGFloat(5 - s) * 0.65)
            frameCtx.strokePath()
            px = tx; py = ty
        }

        // Glow halo + vivid dot + bright center
        frameCtx.setFillColor(red: c.r, green: c.g, blue: c.b, alpha: 0.24)
        frameCtx.fillEllipse(in: CGRect(x: hx - 7.0, y: hy - 7.0, width: 14.0, height: 14.0))
        frameCtx.setFillColor(red: c.r, green: c.g, blue: c.b, alpha: 0.95)
        frameCtx.fillEllipse(in: CGRect(x: hx - 3.0, y: hy - 3.0, width: 6.0, height: 6.0))
        frameCtx.setFillColor(red: 1.0, green: 0.98, blue: 1.0, alpha: 0.92)
        frameCtx.fillEllipse(in: CGRect(x: hx - 1.3, y: hy - 1.3, width: 2.6, height: 2.6))
    }

    // 3. Draw Métro & REM trains ON TOP as sleek elongated glowing train capsules!
    for tr in railTrips {
        if tr.start > simSec { break }
        if tr.end < simSec { continue }
        activeTotal += 1
        agencyCounts[tr.agencyIdx] += 1

        let dist = tripDist(tr, at: simSec)
        let sPts = shapesList[tr.shapeIdx]
        let (hx, hy, angle) = sampleShape(sPts, atDist: dist)
        if hx < -30 || hx > Double(W) + 30 || hy < -30 || hy > Double(H) + 30 { continue }

        let c = tr.color
        let len: CGFloat = 18.0
        let wid: CGFloat = 6.6

        frameCtx.saveGState()
        frameCtx.translateBy(x: CGFloat(hx), y: CGFloat(hy))
        frameCtx.rotate(by: CGFloat(angle))

        // Outer luminous train glow
        frameCtx.setFillColor(red: c.r, green: c.g, blue: c.b, alpha: 0.36)
        frameCtx.fillEllipse(in: CGRect(x: -len * 0.85, y: -wid * 1.4, width: len * 1.7, height: wid * 2.8))

        // Elongated capsule aligned with track
        let bodyRect = CGRect(x: -len * 0.5, y: -wid * 0.5, width: len, height: wid)
        let bodyPath = CGPath(roundedRect: bodyRect, cornerWidth: wid * 0.5, cornerHeight: wid * 0.5, transform: nil)
        frameCtx.addPath(bodyPath)
        frameCtx.setFillColor(red: c.r, green: c.g, blue: c.b, alpha: 1.0)
        frameCtx.fillPath()
        frameCtx.addPath(bodyPath)
        frameCtx.setStrokeColor(whiteColor)
        frameCtx.setLineWidth(1.5)
        frameCtx.strokePath()

        // Bright headlight dot at front (+x)
        frameCtx.setFillColor(whiteColor)
        frameCtx.fillEllipse(in: CGRect(x: len * 0.5 - 3.8, y: -1.5, width: 3.0, height: 3.0))

        frameCtx.restoreGState()
    }

    // 4. Top-Left Title Card
    fillRoundedRect(frameCtx, CGRect(x: 30, y: 26, width: 470, height: 74), radius: 16, fill: glassFill, stroke: glassBorder, lineWidth: 1.2)
    fillRoundedRect(frameCtx, CGRect(x: 46, y: 42, width: 72, height: 42), radius: 9, fill: badgeBlue)
    drawText(frameCtx, "MTL", font: fontLogo, color: whiteColor, x: 58, y: 71)
    drawText(frameCtx, "Grand Montréal en direct", font: fontTitle, color: whiteColor, x: 132, y: 61)
    drawText(frameCtx, "Timelapse 24 h · Métro · REM · STM · RTL · STL", font: fontSub, color: mutedColor, x: 132, y: 83)

    // 5. Top-Center Live Agency Legend Pill
    fillRoundedRect(frameCtx, CGRect(x: 522, y: 40, width: 520, height: 46), radius: 23, fill: glassFill, stroke: glassBorder, lineWidth: 1.1)
    var lx: CGFloat = 542
    for (idx, (name, col)) in legendColors.enumerated() {
        frameCtx.setFillColor(col)
        frameCtx.fillEllipse(in: CGRect(x: lx, y: 58, width: 10, height: 10))
        drawText(frameCtx, "\(name) \(agencyCounts[idx])", font: fontLegend, color: whiteColor, x: lx + 16, y: 68)
        lx += (idx == 2 ? 106 : 96)
    }

    // 6. Top-Right Clock & Total Vehicles Card
    fillRoundedRect(frameCtx, CGRect(x: CGFloat(W) - 384, y: 26, width: 354, height: 74), radius: 16, fill: glassFill, stroke: glassBorder, lineWidth: 1.2)
    let totalSec = Int(simSec) % 86400
    let clockStr = String(format: "%02d:%02d", totalSec / 3600, (totalSec % 3600) / 60)
    drawText(frameCtx, clockStr, font: fontClock, color: whiteColor, x: CGFloat(W) - 362, y: 76)

    frameCtx.setFillColor(glassBorder)
    frameCtx.fill(CGRect(x: CGFloat(W) - 216, y: 40, width: 1, height: 46))

    drawText(frameCtx, "\(activeTotal)", font: fontCounter, color: accentCyan, x: CGFloat(W) - 52, y: 64, alignRight: true)
    drawText(frameCtx, "VÉHICULES ACTIFS", font: fontCaption, color: mutedColor, x: CGFloat(W) - 52, y: 83, alignRight: true)

    // 7. Bottom Timeline & 24h Sparkline Dock
    let dockRect = CGRect(x: 30, y: CGFloat(H) - 94, width: CGFloat(W) - 60, height: 64)
    fillRoundedRect(frameCtx, dockRect, radius: 15, fill: glassFill, stroke: glassBorder, lineWidth: 1.2)

    drawText(frameCtx, "04:30", font: fontEdge, color: mutedColor, x: 50, y: CGFloat(H) - 57)
    drawText(frameCtx, "01:30", font: fontEdge, color: mutedColor, x: CGFloat(W) - 50, y: CGFloat(H) - 57, alignRight: true)

    let barX: CGFloat = 110
    let barW: CGFloat = CGFloat(W) - 220
    let barBottom: CGFloat = CGFloat(H) - 43
    let barMaxH: CGFloat = 34
    let bw = barW / CGFloat(SPARK_BUCKETS)

    for b in 0..<SPARK_BUCKETS {
        let bh = max(2.0, CGFloat(sparkCounts[b]) / CGFloat(sparkMax) * barMaxH)
        let isPast = (Double(b) / Double(SPARK_BUCKETS)) <= progress
        frameCtx.setFillColor(
            red: isPast ? 0.0 : 0.45,
            green: isPast ? 0.65 : 0.50,
            blue: isPast ? 0.92 : 0.62,
            alpha: isPast ? 0.88 : 0.28
        )
        frameCtx.fill(CGRect(x: barX + CGFloat(b) * bw, y: barBottom - bh, width: max(1.5, bw - 2.0), height: bh))
    }

    let headX = barX + CGFloat(progress) * barW
    frameCtx.setFillColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 0.9)
    frameCtx.fill(CGRect(x: headX - 1.2, y: barBottom - barMaxH - 4, width: 2.4, height: barMaxH + 8))
    frameCtx.setFillColor(badgeBlue)
    frameCtx.fillEllipse(in: CGRect(x: headX - 6, y: barBottom - 6, width: 12, height: 12))
    frameCtx.setFillColor(whiteColor)
    frameCtx.fillEllipse(in: CGRect(x: headX - 3, y: barBottom - 3, width: 6, height: 6))

    // 8. Stream BGRA frame to stdout
    if let dataPtr = frameCtx.data {
        stdoutFD.write(Data(bytesNoCopy: dataPtr, count: frameBytesCount, deallocator: .none))
    }

    if (frame + 1) % 300 == 0 || frame + 1 == TOTAL_FRAMES {
        let elapsed = CFAbsoluteTimeGetCurrent() - tStart
        fputs(String(format: "  Frame %d/%d (%.1fs) — %d vehicles\n", frame + 1, TOTAL_FRAMES, elapsed, activeTotal), stderr)
    }
}
