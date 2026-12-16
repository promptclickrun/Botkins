// Simulator-only visual regression fixture. Compile with targets/widgets/{Snapshot,CustomWidget*,
// WidgetArt,WidgetMeasures,WidgetDrawing*}.swift. Launch with a subject and an appearance, e.g. forecast light.
// Tinted exercises the accented rendering path on an example background, not SpringBoard's compositor.
// Drawn subjects (weather, trip, ticker, reading) read a bundled <subject>.json: a whole saved
// HomeWidget, as the app writes it to widgets.json, with the host's compiled `drawing` at its root.
import SwiftUI
import WidgetKit

private let today = Calendar.current.date(from: DateComponents(year: 2026, month: 12, day: 16, hour: 9, minute: 41))!
private let timestamp = Int(today.timeIntervalSince1970) * 1000

/// Subjects painted from the host's compiled drawing. They must never fall back to the legacy layout.
private let drawnSubjects: Set<String> = ["weather", "trip", "ticker", "reading"]

private func bundled(_ subject: String) -> Snapshot.HomeWidget {
  guard let url = Bundle.main.url(forResource: subject, withExtension: "json"), let data = try? Data(contentsOf: url) else {
    preconditionFailure("\(subject).json is not bundled with the gallery")
  }
  do {
    return try JSONDecoder().decode(Snapshot.HomeWidget.self, from: data)
  } catch {
    preconditionFailure("\(subject).json is not a saved widget: \(error)")
  }
}

private func fixture(_ subject: String) -> Snapshot.HomeWidget {
  if drawnSubjects.contains(subject) { return bundled(subject) }
  var fields: [String: Any] = ["id": "preview", "chatId": "example", "kind": subject, "style": "ink", "adaptive": true,
                               "showNotes": true, "updatedAt": timestamp, "everyMinutes": 0]
  switch subject {
  case "forecast":
    fields["title"] = "Portland"
    fields["unit"] = "°F"
    fields["items"] = [
      ["label": "Today", "value": 48, "low": 42, "high": 53, "condition": "rain"],
      ["label": "Thu", "low": 40, "high": 54, "condition": "cloud"],
      ["label": "Fri", "low": 36, "high": 47, "condition": "wind"],
      ["label": "Sat", "low": 38, "high": 51, "condition": "partly-cloudy"],
      ["label": "Sun", "low": 41, "high": 55, "condition": "sun"],
      ["label": "Mon", "low": 45, "high": 58, "condition": "rain"],
    ]
  case "agenda":
    fields["title"] = "Studio day"
    let events = [(19, "Print review"), (79, "Book binding"), (199, "Lunch at the park"), (274, "Photo shoot"), (379, "Gallery walkthrough")]
    fields["items"] = events.map { minutes, label -> [String: Any] in
      let start = timestamp + minutes * 60000
      return ["at": start, "until": start + 1800000, "label": label, "detail": "Bring color proofs"]
    }
  case "keys":
    fields["kind"] = "list"
    fields["title"] = "Piano practice"
    fields["items"] = [["label": "Warm up"], ["label": "G major"], ["label": "Waltz"], ["label": "Record a take"]]
    func scene(_ width: Int, _ height: Int, _ side: String, _ path: String) -> [String: Any] {
      ["fit": "contain", "box": [width, height], "reserve": ["side": side, "fraction": 0.22],
       "layers": [["type": "path", "fill": "#006c67", "d": path]]]
    }
    fields["art"] = ["box": [340, 160], "layers": [],
      "small": scene(160, 160, "top", "M 48 0 L 48 21 L 59 21 L 59 0 Z M 75 0 L 75 21 L 86 21 L 86 0 Z"),
      "medium": scene(340, 160, "right", "M 340 20 L 295 20 L 295 30 L 340 30 Z M 340 42 L 295 42 L 295 52 L 340 52 Z"),
      "large": scene(340, 340, "bottom", "M 45 340 L 45 278 L 65 278 L 65 340 Z M 91 340 L 91 278 L 111 278 L 111 340 Z")]
  default:
    fields["kind"] = "progress"
    fields["title"] = "Reading challenge"
    fields["unit"] = "books"
    fields["goal"] = 24
    fields["shape"] = subject == "bar" || subject == "ring" ? subject : "marks"
    var rows: [[String: Any]] = [["label": "Finished", "value": 18]]
    if subject == "progress" {
      for (i, value) in [1, 4, 4, 8, 10, 13, 13, 16, 18].enumerated() {
        rows.append(["label": "Week \(i + 1)", "value": value])
      }
    }
    fields["items"] = rows
  }
  return try! JSONDecoder().decode(Snapshot.HomeWidget.self, from: JSONSerialization.data(withJSONObject: fields))
}

@main struct Gallery: App {
  init() {
    let goal = WidgetGoal(fixture("progress"))!
    precondition(goal.share == 0.75 && goal.done == 18 && goal.count == 24 && goal.percent == "75%")
    let chart = WidgetTrend.points([-4, 0, 4], in: CGSize(width: 80, height: 40))
    precondition(chart == [CGPoint(x: 5, y: 35), CGPoint(x: 40, y: 20), CGPoint(x: 75, y: 5)])
    precondition(WidgetTrend.points([0], in: CGSize(width: 80, height: 40)) == [CGPoint(x: 40, y: 20)])
    let art = fixture("keys").art!
    precondition(art.scene(for: .systemSmall)?.reserve?.side == "top")
    precondition(art.scene(for: .systemMedium)?.reserve?.side == "right")
    precondition(art.scene(for: .systemLarge)?.reserve?.side == "bottom")
    precondition(CustomWidget.families.contains(.systemExtraLarge))
    if #available(iOS 27.0, *) { precondition(CustomWidget.families.contains(.systemExtraLargePortrait)) }
    Self.checkDrawings()
    let subject = CommandLine.arguments.dropFirst().first ?? "forecast"
    if drawnSubjects.contains(subject) { Self.checkDrawn(subject) }
  }

  private static func decode<T: Decodable>(_ type: T.Type, _ json: String) -> T? {
    try? JSONDecoder().decode(type, from: Data(json.utf8))
  }

  /// The reader keeps a widget whose drawing it can't use, and keeps its siblings.
  static func checkDrawings() {
    let paint = ##"{"light":"#ffffff","dark":"#16181c","tinted":"#253048"}"##
    let ink = ##"{"light":"#17191d","dark":"#f5f7fa","tinted":"#ffffff"}"##
    let text = ##"{"type":"text","x":14,"y":60,"w":80,"h":20,"text":"48°","fontSize":17,"weight":700,"design":"rounded","monospacedDigits":true,"align":"leading","fill":\##(ink)}"##
    func face(_ w: Int, _ h: Int, _ layers: String) -> String {
      ##"{"width":\##(w),"height":\##(h),"background":{"colors":["#1a2b3c",\##(paint)],"angle":45},"layers":[\##(layers)]}"##
    }
    let layers = [text,
      ##"{"type":"rect","x":0,"y":0,"w":40,"h":8,"radius":4,"fill":"#ff8800","opacity":0.5,"accent":true,"rotation":15}"##,
      ##"{"type":"circle","x":100,"y":100,"w":20,"h":20,"fill":"#00ff00"}"##,
      ##"{"type":"path","x":10,"y":10,"w":20,"h":20,"d":"M 0 0 L 20 0 Q 20 20 10 20 C 5 20 0 10 0 0 Z","stroke":"#ff0000","strokeWidth":2}"##,
      ##"{"type":"path","x":10,"y":10,"w":20,"h":20,"symbol":"sun.max.fill","fill":\##(ink),"d":"M 0 0 L 20 20 Z"}"##,
      ##"{"type":"action","x":0,"y":100,"w":160,"h":44,"target":"usage","label":"Usage"}"##].joined(separator: ",")
    func drawing(_ version: Int = 1, small: String? = nil, tall: String = "") -> String {
      let faces = ##""small":\##(small ?? face(160, 160, layers)),"medium":\##(face(340, 160, text)),"large":\##(face(340, 340, text))\##(tall)"##
      return ##"{"version":\##(version),"faces":{\##(faces)}}"##
    }
    func widget(_ id: String, _ drawing: String) -> String {
      ##"{"id":"\##(id)","chatId":"c","kind":"list","items":[{"label":"48°"}],"updatedAt":1,"everyMinutes":0,"drawing":\##(drawing)}"##
    }
    let good = decode(WidgetDrawing.self, drawing())!
    let small = good.face(named: "small")!
    precondition(small.size == CGSize(width: 160, height: 160) && small.layers.count == 6)
    precondition(good.face(named: "tall") == good.face(named: "large"), "a tablet face the host omitted uses large")
    precondition(good.face(named: "extraLarge") == good.face(named: "large"))
    guard case .text(let run) = small.layers[0].kind, run.text == "48°", run.weight == 700, run.design == .rounded,
          run.monospacedDigits, run.fill.resolve(.tinted) == WidgetDrawing.RGB(hex: "#ffffff") else { preconditionFailure("text layer") }
    precondition(small.layers[1].accent && small.layers[1].opacity == 0.5 && small.layers[1].rotation == 15)
    guard case .path(let segments, let stroke, 2, nil) = small.layers[3].kind, segments.count == 5, stroke != nil,
          case .path(_, nil, _, "sun.max.fill") = small.layers[4].kind,
          case .action(.usage, "Usage") = small.layers[5].kind else { preconditionFailure("path, symbol and action layers") }
    guard case .gradient(let stops, 45) = small.background, stops.count == 2,
          stops[1].resolve(.dark) == WidgetDrawing.RGB(hex: "#16181c") else { preconditionFailure("gradient background") }
    precondition(decode(WidgetDrawing.self, drawing(small: face(160, 160, text), tall: ",\"tall\":" + face(340, 700, text)))!
      .face(named: "tall")!.size.height == 700)

    // Fitting is uniform and centered, never cropping, on any installed size.
    let fit = WidgetDrawing.fit(CGSize(width: 340, height: 160), in: CGSize(width: 364, height: 170))
    precondition(abs(fit.scale - 170.0 / 160) < 1e-9 && abs(fit.y) < 1e-9 && abs(fit.x - (364 - 340 * fit.scale) / 2) < 1e-9)
    let ends = WidgetDrawing.gradientPoints(90)
    precondition(abs(ends.start.x - 0.5) < 1e-9 && abs(ends.start.y) < 1e-9 && abs(ends.end.y - 1) < 1e-9, "90 degrees runs top to bottom")

    // Anything unexpected reads as no drawing. The widget and its legacy list remain.
    let malformed = [
      drawing(2), // a newer version
      drawing(small: face(160, 160, ##"{"type":"blob","x":0,"y":0,"w":1,"h":1}"##)),
      drawing(small: face(160, 160, ##"{"type":"path","x":0,"y":0,"w":1,"h":1,"d":"M 0 0 A 1 1 0 0 1 2 2"}"##)),
      drawing(small: face(160, 160, ##"{"type":"rect","x":0,"y":0,"w":1,"h":1,"fill":"red"}"##)),
      drawing(small: face(160, 160, ##"{"type":"action","x":0,"y":0,"w":44,"h":44,"target":"https://example.com","label":"Go"}"##)),
      drawing(small: face(160, 160, ##"{"type":"image","x":0,"y":0,"w":9,"h":9,"src":"data:image/svg+xml;base64,PHN2Zz4=","label":"x"}"##)),
      drawing(small: face(160, 160, ##"{"type":"path","x":0,"y":0,"w":9,"h":9,"symbol":"<b>","d":"M 0 0 Z"}"##)),
      drawing(small: face(160, 160, Array(repeating: text, count: 161).joined(separator: ","))),
      ##"{"version":1,"faces":{"small":\##(face(160, 160, text))}}"##,
    ]
    for (i, bad) in malformed.enumerated() {
      precondition(decode(WidgetDrawing.self, bad) == nil, "malformed drawing \(i) must not paint")
      let kept = decode(Snapshot.HomeWidget.self, widget("w\(i)", bad))
      precondition(kept?.drawing == nil && kept?.items?.first?.label == "48°", "malformed drawing \(i) keeps the legacy widget")
    }
    // A saved widget this build can't read at all is skipped; its siblings stay.
    let computer = ##"{"name":"Example","at":1,"bots":[],"chats":{},"models":{},"widgets":[\##(widget("a", drawing())),{"id":7},\##(widget("b", drawing(2))),"x"]}"##
    let saved = decode(Snapshot.Computer.self, computer)?.widgets ?? []
    precondition(saved.map(\.id) == ["a", "b"] && saved[0].drawing != nil && saved[1].drawing == nil)
  }

  /// A drawn subject paints its drawing for every family, at both appearances, never the legacy layout.
  static func checkDrawn(_ subject: String) {
    let widget = fixture(subject)
    guard let drawing = widget.drawing else { preconditionFailure("\(subject).json has no drawing this build can read") }
    precondition(!widget.isStale(at: today), "\(subject).json would show the stale legacy layout")
    for name in WidgetDrawing.required {
      guard let face = drawing.faces[name] else { preconditionFailure("\(subject).json has no \(name) face") }
      precondition(face.layers.contains { if case .text = $0.kind { return true }; return false }, "\(subject) \(name) has no text")
    }
    var families: [WidgetFamily] = [.systemSmall, .systemMedium, .systemLarge, .systemExtraLarge]
    if #available(iOS 27.0, *) { families.append(.systemExtraLargePortrait) }
    let saved = SavedWidget(host: "test", computer: "Example", widget: widget)
    for family in families {
      for (mode, background) in [(WidgetRenderingMode.fullColor, true), (.accented, false)] {
        let face = CustomWidgetFace(saved: saved, date: today, points: nil, family: family, mode: mode, background: background, scheme: .dark)
        precondition(face.drawn != nil && face.art == nil, "\(subject) fell back to the legacy layout for \(family)")
      }
    }
  }

  var body: some Scene { WindowGroup { GalleryPage() } }
}

private struct GalleryPage: View {
  let subject = CommandLine.arguments.dropFirst().first ?? "forecast"
  let appearance = CommandLine.arguments.dropFirst(2).first ?? "light"
  var tinted: Bool { appearance == "tinted" }
  var scheme: ColorScheme { appearance == "light" ? .light : .dark }

  private func sample(_ family: WidgetFamily) -> some View {
    let saved = SavedWidget(host: "test", computer: "Example", widget: fixture(subject))
    let face = CustomWidgetFace(saved: saved, date: today, points: nil, family: family, mode: tinted ? .accented : .fullColor,
                                background: !tinted, scheme: scheme)
    return face.frame(width: family == .systemSmall ? 170 : family == .systemExtraLarge ? 740 : 360,
                      height: family.isTallCustomWidget ? 740 : family == .systemLarge || family == .systemExtraLarge ? 360 : 170)
      .background { if tinted && face.drawn == nil { artColor("#253048") } else { face.backdrop } }
      .clipShape(RoundedRectangle(cornerRadius: 25, style: .continuous))
  }

  @ViewBuilder var gallery: some View {
    if #available(iOS 27.0, *), UIDevice.current.userInterfaceIdiom == .pad {
      VStack(alignment: .leading, spacing: 18) {
        Text("Botkins  /  \(subject.capitalized)  /  \(tinted ? "Tint preview" : appearance.capitalized)").font(.title2.bold())
        sample(.systemExtraLarge)
        HStack(alignment: .top, spacing: 20) {
          sample(.systemExtraLargePortrait)
          VStack(alignment: .leading, spacing: 20) {
            sample(.systemLarge)
            sample(.systemMedium)
            sample(.systemSmall)
          }
        }
      }.scaleEffect(0.89)
    } else {
    VStack(spacing: 14) {
      HStack {
        VStack(alignment: .leading, spacing: 7) {
          Text("BOTKINS").font(.caption.bold()).tracking(2)
          Text(subject.capitalized).font(.title2.bold())
          Text(tinted ? "Tint preview" : appearance.capitalized).font(.subheadline).foregroundStyle(.secondary)
          Text("S  /  M  /  L").font(.caption.monospaced()).padding(.top, 10)
        }
        Spacer()
        sample(.systemSmall)
      }.frame(width: 360)
      sample(.systemMedium)
      sample(.systemLarge)
    }
    }
  }

  var body: some View {
    gallery
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(artColor(tinted ? "#111a2d" : scheme == .dark ? "#05070a" : "#e9ecf1").ignoresSafeArea())
    .accentColor(artColor("#9bd8ff"))
    .preferredColorScheme(scheme)
  }
}
