import Foundation

/// Live Activity renders can read the App Group but cannot contact securityd or write diagnostics.
enum WidgetKeys {
  private static let directory = "LiveActivity"
  private static let filename = "card-keys.json"

  static func save(_ keys: [String: Data], in folder: URL) throws {
    var directoryURL = folder.appendingPathComponent(directory, isDirectory: true)
    let url = directoryURL.appendingPathComponent(filename)
    if keys.isEmpty {
      do { try FileManager.default.removeItem(at: url) }
      catch CocoaError.fileNoSuchFile { return }
      return
    }
    if (try? read(in: folder)) == keys { return }
    try FileManager.default.createDirectory(at: directoryURL, withIntermediateDirectories: true)
    // Exclude the directory before writing: an atomic replacement would lose a file's backup flag.
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try directoryURL.setResourceValues(values)
    let data = try JSONEncoder().encode(keys)
    try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
  }

  static func read(in folder: URL) throws -> [String: Data] {
    let url = folder.appendingPathComponent(directory).appendingPathComponent(filename)
    do { return try JSONDecoder().decode([String: Data].self, from: Data(contentsOf: url)) }
    catch CocoaError.fileReadNoSuchFile { return [:] }
  }
}
