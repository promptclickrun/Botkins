// Simulator-only visual regression fixture. Compile with targets/widgets/{Snapshot,CustomWidget*,
// WidgetArt,WidgetMeasures}.swift. Launch with a subject and an appearance, e.g. forecast light.
// Tinted exercises the accented rendering path on an example background, not SpringBoard's compositor.
import SwiftUI
import WidgetKit

private let today = Calendar.current.date(from: DateComponents(year: 2026, month: 12, day: 16, hour: 9, minute: 41))!
private let timestamp = Int(today.timeIntervalSince1970) * 1000

private func fixture(_ subject: String) -> Snapshot.HomeWidget {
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
      .background { if tinted { artColor("#253048") } else { face.backdrop } }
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
