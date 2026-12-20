import Foundation

// Run with WidgetFaces.swift, no widget entitlements or live app container required.
@main struct WidgetFacesTest {
  static func main() throws {
    let fm = FileManager.default
    let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? fm.removeItem(at: root) }
    let documents = root.appendingPathComponent("Documents")
    let group = root.appendingPathComponent("Group")
    let personal = "face-" + String(repeating: "a", count: 64)
    let market = "face-" + String(repeating: "b", count: 64)
    func install(_ name: String, _ id: String) throws {
      let dir = documents.appendingPathComponent(name).appendingPathComponent(id)
      try fm.createDirectory(at: dir, withIntermediateDirectories: true)
      let prefix = name == "downloaded-faces" ? "layers/" : ""
      let json = """
        {"original":"original.webp","layers":{"shell":"\(prefix)shell.webp","paper":"\(prefix)paper.webp"}}
        """
      try Data(json.utf8).write(to: dir.appendingPathComponent("manifest.json"))
      for file in ["original.webp", "shell.webp", "paper.webp", "unrelated.txt"] {
        try Data(file.utf8).write(to: dir.appendingPathComponent(file))
      }
    }
    func sync() -> Bool { WidgetFaces.sync(documents: documents, group: group) }
    func has(_ id: String, _ file: String) -> Bool { fm.fileExists(atPath: group.appendingPathComponent("faces/\(id)/\(file)").path) }
    try install("generated-avatars", personal)
    try install("generated-avatars", "installing")
    precondition(sync() && has(personal, "original.webp") && has(personal, "manifest.json"))
    precondition(!has("installing", "manifest.json") && !has(personal, "unrelated.txt") && !sync())
    try install("downloaded-faces", market)
    precondition(sync() && has(market, "shell.webp") && has(personal, "paper.webp"))
    try fm.removeItem(at: group.appendingPathComponent("faces/\(personal)/paper.webp"))
    precondition(sync() && has(personal, "paper.webp"))
    try fm.removeItem(at: documents.appendingPathComponent("downloaded-faces"))
    precondition(sync() && has(personal, "original.webp") && !has(market, "manifest.json"))
    try fm.removeItem(at: documents.appendingPathComponent("generated-avatars"))
    precondition(sync() && !has(personal, "manifest.json") && !sync())
    print("Widget faces: first sync, both libraries, repair, purge, removal and unchanged sync passed")
  }
}
