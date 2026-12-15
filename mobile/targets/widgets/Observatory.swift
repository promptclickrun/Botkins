import SwiftUI

/// Draw in a fixed illustration space. Deterministic stars and ridgelines stay still across reloads.
@available(iOS 17.0, *)
struct Observatory: View {
  let sky: MissionSky

  var body: some View {
    Canvas { context, size in
      context.scaleBy(x: size.width / 364, y: size.height / 170)
      let frame = Path(CGRect(x: 0, y: 0, width: 364, height: 170))
      let night = Color(hex: "#101123")
      let colors = sky.colors
      let light = Color(hex: colors.light)
      let gold = Color(hex: "#FFEFB5")
      let ink = Color(hex: "#111329")
      let center = CGPoint(x: 301, y: 65)
      let moon = CGRect(x: 282, y: 46, width: 38, height: 38)
      context.fill(frame, with: .radialGradient(Gradient(colors: [Color(hex: colors.glow), Color(hex: colors.middle), Color(hex: "#252344"), night]), center: CGPoint(x: 302, y: 110), startRadius: 15, endRadius: 163))
      func noise(_ seed: Int) -> CGFloat {
        let n = sin(Double(seed) * 12.9898) * 43758.5453
        return CGFloat(n - floor(n))
      }
      func polygon(_ points: [CGPoint]) -> Path {
        var p = Path(); p.addLines(points); p.closeSubpath(); return p
      }
      for i in 1...215 {
        let x = 145 + noise(i) * 220, y = noise(i + 247) * 101
        let r = 0.15 + noise(i + 530) * 0.58
        let dot = Path(ellipseIn: CGRect(x: x, y: y, width: r * 2, height: r * 2))
        context.fill(dot, with: .color(gold.opacity(Double(r))))
      }
      for (x, y) in [(250, 15), (207, 42), (336, 47), (187, 86)] {
        var star = context
        star.translateBy(x: CGFloat(x), y: CGFloat(y))
        star.fill(polygon([.init(x: 0, y: -4), .init(x: 0.6, y: -0.6), .init(x: 3, y: 0), .init(x: 0.6, y: 0.6), .init(x: 0, y: 4), .init(x: -0.6, y: 0.6), .init(x: -3, y: 0), .init(x: -0.6, y: -0.6)]), with: .color(gold))
      }
      context.fill(frame, with: .radialGradient(Gradient(colors: [gold.opacity(0.46), .clear]), center: center, startRadius: 8, endRadius: 56))
      var disc = Path(ellipseIn: moon)
      if sky == .idle || sky == .unavailable {
        disc = disc.subtracting(Path(ellipseIn: moon.offsetBy(dx: 8, dy: -6)))
      }
      context.fill(disc, with: .color(sky == .idle ? light : gold))
      for i in 0..<5 {
        let band = CGRect(x: 280, y: 71 + CGFloat(i) * 2, width: 42, height: 0.75)
        context.fill(Path(band), with: .color(Color(hex: colors.glow).opacity(0.36)))
      }
      // Interpolate the large silhouettes, then add a different rocky edge to each layer.
      func ridge(_ heights: [Int], _ seed: Int) -> Path {
        var path = Path(); path.move(to: .init(x: 100, y: 170))
        for x in 100...364 {
          let t = CGFloat(x - 100) / 24, i = min(Int(t), heights.count - 2)
          let y = CGFloat(heights[i]) + (t - CGFloat(i)) * CGFloat(heights[i + 1] - heights[i])
          let rock = noise(seed + x / 4) * 3 + noise(x + seed) * 1.6
          path.addLine(to: .init(x: CGFloat(x), y: y - rock))
        }
        path.addLine(to: .init(x: 364, y: 170)); path.closeSubpath(); return path
      }
      context.fill(ridge([145,137,126,119,105,110,106,89,106,105,102,95], 4), with: .color(Color(hex: colors.hills)))
      context.fill(ridge([162,143,137,142,127,116,110,114,130,115,107,118], 50), with: .color(ink.opacity(0.40)))
      context.fill(ridge([170,164,153,158,134,131,133,144,136,119,141,134], 101), with: .color(ink.opacity(0.55)))
      for x in stride(from: 310, through: 364, by: 3) {
        let a = CGFloat(x), y = 151 - (a - 310) * 0.38
        let tip = y - 6 - 10 * noise(x)
        context.fill(polygon([.init(x: a - 3, y: y), .init(x: a, y: tip), .init(x: a + 3, y: y)]), with: .color(ink))
      }
      var hill = Path(); hill.move(to: .init(x: 0, y: 170))
      hill.addCurve(to: .init(x: 255, y: 128), control1: .init(x: 214, y: 162), control2: .init(x: 200, y: 153))
      hill.addCurve(to: .init(x: 364, y: 138), control1: .init(x: 281, y: 126), control2: .init(x: 308, y: 165))
      hill.addLine(to: .init(x: 364, y: 170)); hill.closeSubpath()
      context.fill(hill, with: .color(ink))
      context.fill(frame, with: .linearGradient(Gradient(colors: [night, .clear]), startPoint: CGPoint(x: 115, y: 0), endPoint: CGPoint(x: 214, y: 0)))

      var mount = Path(); mount.addLines([.init(x: 240, y: 134), .init(x: 255, y: 102), .init(x: 268, y: 133)])
      context.stroke(mount, with: .color(ink), lineWidth: 5)
      var dish = context
      dish.translateBy(x: 255, y: 87)
      dish.rotate(by: .degrees(sky == .idle ? 5 : sky == .waiting ? 40 : 27))
      var bowl = Path(); bowl.move(to: .init(x: -26, y: 0))
      bowl.addQuadCurve(to: .init(x: 26, y: 0), control: .init(x: 0, y: 39)); bowl.closeSubpath()
      dish.fill(bowl, with: .color(ink))
      var struts = Path(); struts.addLines([.init(x: -25, y: 0), .init(x: 0, y: -17), .init(x: 25, y: 0)])
      struts.move(to: .zero); struts.addLine(to: .init(x: 0, y: -17))
      dish.stroke(struts, with: .color(ink), lineWidth: 1.5)
      dish.fill(Path(CGRect(x: -26, y: -0.6, width: 52, height: 1.2)), with: .color(gold))
      dish.fill(Path(ellipseIn: CGRect(x: -2.7, y: -19.7, width: 5.4, height: 5.4)), with: .color(ink))
      dish.fill(Path(ellipseIn: CGRect(x: -1.5, y: -18.5, width: 3, height: 3)), with: .color(light))
      if sky == .working || sky == .waiting {
        for r in [6, 11, 16] {
          var arc = Path(); arc.addArc(center: .init(x: 0, y: -17), radius: CGFloat(r), startAngle: .degrees(-120), endAngle: .degrees(-60), clockwise: false)
          dish.stroke(arc, with: .color(gold), lineWidth: 1.2)
        }
      }
    }
  }
}
