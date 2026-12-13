// Address bar images for finish-video.mjs: one PNG per URL, drawn with
// CoreText (the ffmpeg Homebrew ships has no text filter).
//
//   swift address-bar.swift <spec.json>
//
// spec.json: {"width": 1280, "height": 36, "scale": 1,
//             "bars": [{"out": "/abs/bar-0.png", "lock": true,
//                       "prefix": "", "host": "app.example.com", "rest": "/a?b=1"}]}
// width and height are the image's size in pixels; scale multiplies every
// measure below (1 = a 1280-wide recording). The look follows a browser's
// address bar: dark strip, a lock for https, the host bright, the rest dimmed,
// cut with an ellipsis when too long.
import CoreGraphics
import CoreText
import Foundation
import ImageIO
import UniformTypeIdentifiers

struct Bar: Decodable { let out: String; let lock: Bool; let prefix: String; let host: String; let rest: String }
struct Spec: Decodable { let width: Int; let height: Int; let scale: Double; let bars: [Bar] }

func fail(_ msg: String) -> Never {
  FileHandle.standardError.write("address-bar: \(msg)\n".data(using: .utf8)!)
  exit(1)
}

guard CommandLine.arguments.count == 2 else { fail("usage: swift address-bar.swift <spec.json>") }
let spec: Spec
do {
  spec = try JSONDecoder().decode(Spec.self, from: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1])))
} catch { fail("can't read the spec: \(error)") }

let k = CGFloat(spec.scale)
let w = CGFloat(spec.width), h = CGFloat(spec.height)
let rgb = CGColorSpaceCreateDeviceRGB()
func color(_ hex: Int, _ a: CGFloat = 1) -> CGColor {
  CGColor(colorSpace: rgb, components: [CGFloat((hex >> 16) & 255) / 255, CGFloat((hex >> 8) & 255) / 255, CGFloat(hex & 255) / 255, a])!
}
let background = color(0x202124), border = color(0x3c4043)
let bright = color(0xffffff), dim = color(0x9aa0a6), lockColor = color(0xe8eaed)
let font = CTFontCreateWithName("Menlo" as CFString, 13 * k, nil)
let fontKey = NSAttributedString.Key(kCTFontAttributeName as String)
let colorKey = NSAttributedString.Key(kCTForegroundColorAttributeName as String)

for bar in spec.bars {
  guard let ctx = CGContext(data: nil, width: spec.width, height: spec.height, bitsPerComponent: 8, bytesPerRow: 0,
                            space: rgb, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { fail("no bitmap context") }
  // CoreGraphics' origin is bottom-left.
  ctx.setFillColor(background)
  ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
  ctx.setFillColor(border)
  ctx.fill(CGRect(x: 0, y: 0, width: w, height: max(1, k)))

  var x = 14 * k
  let mid = h / 2
  if bar.lock {
    // A padlock 12 × 12 (the page's old SVG): body 10 × 9, shackle above it.
    let s = k
    ctx.setStrokeColor(lockColor)
    ctx.setLineWidth(1.25 * s)
    ctx.setLineCap(.round)
    let body = CGRect(x: x + 1 * s, y: mid - 6 * s, width: 10 * s, height: 7 * s)
    ctx.addPath(CGPath(roundedRect: body, cornerWidth: 1.5 * s, cornerHeight: 1.5 * s, transform: nil))
    ctx.strokePath()
    ctx.move(to: CGPoint(x: x + 3.5 * s, y: body.maxY))
    ctx.addLine(to: CGPoint(x: x + 3.5 * s, y: body.maxY + 2 * s))
    ctx.addArc(center: CGPoint(x: x + 6 * s, y: body.maxY + 2 * s), radius: 2.5 * s, startAngle: .pi, endAngle: 0, clockwise: true)
    ctx.addLine(to: CGPoint(x: x + 8.5 * s, y: body.maxY))
    ctx.strokePath()
    x += 20 * k
  }

  let text = NSMutableAttributedString()
  for (part, c) in [(bar.prefix, dim), (bar.host, bright), (bar.rest, dim)] where !part.isEmpty {
    text.append(NSAttributedString(string: part, attributes: [fontKey: font, colorKey: c]))
  }
  let full = CTLineCreateWithAttributedString(text)
  let ellipsis = CTLineCreateWithAttributedString(NSAttributedString(string: "…", attributes: [fontKey: font, colorKey: dim]))
  let line = CTLineCreateTruncatedLine(full, Double(w - x - 14 * k), .end, ellipsis) ?? full
  var ascent: CGFloat = 0, descent: CGFloat = 0, leading: CGFloat = 0
  _ = CTLineGetTypographicBounds(line, &ascent, &descent, &leading)
  ctx.textPosition = CGPoint(x: x, y: (mid - (ascent - descent) / 2).rounded())
  CTLineDraw(line, ctx)

  guard let image = ctx.makeImage(),
        let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: bar.out) as CFURL, UTType.png.identifier as CFString, 1, nil)
  else { fail("can't write \(bar.out)") }
  CGImageDestinationAddImage(dest, image, nil)
  if !CGImageDestinationFinalize(dest) { fail("can't write \(bar.out)") }
}
