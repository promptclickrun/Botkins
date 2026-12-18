import Foundation

/// Widgets and Live Activities read the same face by content ID. Neither extension can see
/// Documents. Collect BOTH libraries before pruning: a Marketplace purge leaves Studio alone.
enum WidgetFaces {
  private static let lock = NSLock()
  private static let layers: Set<String> = ["shell", "accent", "paper", "shade", "rest"]

  private static func validID(_ id: String) -> Bool {
    id.utf8.count == 69 && id.hasPrefix("face-") && id.utf8.dropFirst(5).allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
  }

  private struct Manifest: Decodable {
    let original: String
    let layers: [String: String]
  }

  static func sync(documents: URL, group: URL) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    let fm = FileManager.default
    let dest = group.appendingPathComponent("faces", isDirectory: true)
    var seen = Set<String>()
    var changed = false
    var canPrune = true
    for name in ["generated-avatars", "downloaded-faces"] {
      let source = documents.appendingPathComponent(name, isDirectory: true)
      let entries: [URL]
      do {
        entries = try fm.contentsOfDirectory(at: source, includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey], options: [.skipsHiddenFiles])
      } catch CocoaError.fileReadNoSuchFile { continue }
      catch { canPrune = false; continue } // Unreadable while locked does not mean removed.
      for dir in entries {
        let id = dir.lastPathComponent
        guard validID(id), let values = try? dir.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]),
              values.isDirectory == true, values.isSymbolicLink != true, seen.insert(id).inserted else { continue }
        let target = dest.appendingPathComponent(id, isDirectory: true)
        let staging = dest.appendingPathComponent(".staging-" + id, isDirectory: true)
        do {
          let manifest = try Data(contentsOf: dir.appendingPathComponent("manifest.json"))
          let doc = try JSONDecoder().decode(Manifest.self, from: manifest)
          guard doc.original == "original.webp", doc.layers["shell"] != nil,
                doc.layers.allSatisfy({ role, path in
                  layers.contains(role) && (path == "\(role).webp" || path == "layers/\(role).webp")
                }) else { continue }
          // Both installers flatten image filenames. Never copy unrelated files or follow
          // paths from a manifest. Repair missing layers even when the original still exists.
          let files = ["manifest.json", "original.webp"] + doc.layers.keys.map { "\($0).webp" }
          if files.allSatisfy({ fm.fileExists(atPath: target.appendingPathComponent($0).path) }),
             (try? Data(contentsOf: target.appendingPathComponent("manifest.json"))) == manifest { continue }
          try? fm.removeItem(at: staging)
          try fm.createDirectory(at: staging, withIntermediateDirectories: true)
          for file in files {
            let url = dir.appendingPathComponent(file)
            let info = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
            guard info.isRegularFile == true, info.isSymbolicLink != true else { throw CocoaError(.fileReadCorruptFile) }
            let data = try Data(contentsOf: url)
            try data.write(to: staging.appendingPathComponent(file), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
          }
          if fm.fileExists(atPath: target.path) { _ = try fm.replaceItemAt(target, withItemAt: staging) }
          else { try fm.moveItem(at: staging, to: target) }
          changed = true
        } catch { try? fm.removeItem(at: staging) }
      }
    }
    if canPrune, let existing = try? fm.contentsOfDirectory(at: dest, includingPropertiesForKeys: nil) {
      for dir in existing {
        let id = dir.lastPathComponent
        if id.hasPrefix(".staging-") { try? fm.removeItem(at: dir) }
        else if validID(id), !seen.contains(id), (try? fm.removeItem(at: dir)) != nil { changed = true }
      }
    }
    return changed
  }
}
