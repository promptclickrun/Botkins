// Installs, checks and removes speech models on this iPhone, from the plan JavaScript hands over
// (src/features/voice/phone/catalog.ts): every file pinned by https URL, exact size and SHA-256, or
// one pinned archive whose folder is unpacked. A model is put in place only when every file
// matches, so a failure leaves nothing half-installed. Files finished in an earlier, stopped try
// are kept in the staging folder and checked again, so a new try picks up where the last one ended.
// Models live in Application Support, left out of backups.
import CryptoKit
import Foundation

struct PlanFile: Decodable, Sendable {
  let path: String
  let url: String
  let size: Int64
  let sha256: String
}

struct PlanArchive: Decodable, Sendable {
  let url: String
  let size: Int64
  let sha256: String
  /// The folder in the archive that holds the model.
  let folder: String
}

struct InstallPlan: Decodable, Sendable {
  let id: String
  let files: [PlanFile]?
  let archive: PlanArchive?
}

enum StoreError: Error {
  case badPlan, checksum, incomplete, http(Int)
}

/// What a finished install wrote beside the model: the file list it was checked against.
private struct Manifest: Codable {
  struct File: Codable {
    let path: String
    let size: Int64
  }
  let files: [File]
}

final class ModelStore: @unchecked Sendable {
  static let shared = ModelStore()
  private static let manifestName = ".botkins-model.json"
  private static let allowedHosts: Set<String> = ["huggingface.co", "github.com"]

  let root: URL
  private let lock = NSLock()
  private var jobs: [String: Task<Void, Error>] = [:]

  init(root: URL = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("BotkinsSpeech", isDirectory: true)) {
    self.root = root
  }

  static func isSafePart(_ part: String) -> Bool {
    !part.isEmpty && part != "." && part != ".." && !part.contains("\\") && part.utf8.count <= 255
      && !part.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
  }

  static func isSafeId(_ id: String) -> Bool {
    id.range(of: "^[a-z0-9][a-z0-9.-]{0,63}$", options: .regularExpression) != nil
  }

  func directory(_ id: String) -> URL {
    root.appendingPathComponent(id, isDirectory: true)
  }

  /// The model finished installing: its manifest is there and every file it lists has its size.
  /// Hashes were checked when it was installed.
  func isInstalled(_ id: String) -> Bool {
    guard Self.isSafeId(id) else { return false }
    let dir = directory(id)
    guard let data = try? Data(contentsOf: dir.appendingPathComponent(Self.manifestName)),
          let manifest = try? JSONDecoder().decode(Manifest.self, from: data), !manifest.files.isEmpty else { return false }
    return manifest.files.allSatisfy { file in
      let size = (try? dir.appendingPathComponent(file.path).resourceValues(forKeys: [.fileSizeKey]).fileSize).map(Int64.init)
      return size == file.size
    }
  }

  func installing(_ id: String) -> Bool {
    lock.withLock { jobs[id] != nil }
  }

  /// Bytes the model takes on this phone, or 0.
  func bytes(_ id: String) -> Int64 {
    guard isInstalled(id), let data = try? Data(contentsOf: directory(id).appendingPathComponent(Self.manifestName)),
          let manifest = try? JSONDecoder().decode(Manifest.self, from: data) else { return 0 }
    return manifest.files.reduce(0) { $0 + $1.size }
  }

  /// Installs the plan. `progress` gets the bytes so far and the total. Throws CancellationError when cancelled.
  func install(_ plan: InstallPlan, progress: @escaping @Sendable (Int64, Int64) -> Void) async throws {
    try check(plan)
    let task: Task<Void, Error> = lock.withLock {
      if let running = jobs[plan.id] { return running }
      let task = Task { try await self.run(plan, progress: progress) }
      jobs[plan.id] = task
      return task
    }
    defer { lock.withLock { if jobs[plan.id] == task { jobs[plan.id] = nil } } }
    try await task.value
  }

  func cancel(_ id: String) {
    lock.withLock { jobs[id] }?.cancel()
  }

  /// Frees the space. Not while an install runs: it would put the files back.
  func remove(_ id: String) -> Bool {
    guard Self.isSafeId(id), !installing(id) else { return false }
    try? FileManager.default.removeItem(at: directory(id))
    try? FileManager.default.removeItem(at: staging(id))
    return true
  }

  private func staging(_ id: String) -> URL {
    root.appendingPathComponent(id + ".partial", isDirectory: true)
  }

  private func check(_ plan: InstallPlan) throws {
    guard Self.isSafeId(plan.id) else { throw StoreError.badPlan }
    let urls = (plan.files ?? []).map(\.url) + (plan.archive.map { [$0.url] } ?? [])
    guard !urls.isEmpty, (plan.files == nil) != (plan.archive == nil) else { throw StoreError.badPlan }
    for raw in urls {
      guard let url = URL(string: raw), url.scheme == "https", let host = url.host, Self.allowedHosts.contains(host) else { throw StoreError.badPlan }
    }
    for file in plan.files ?? [] {
      let parts = file.path.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
      guard parts.allSatisfy(Self.isSafePart), file.size > 0, file.sha256.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else { throw StoreError.badPlan }
    }
    if let archive = plan.archive {
      guard Self.isSafePart(archive.folder), archive.size > 0, archive.sha256.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else { throw StoreError.badPlan }
    }
  }

  private func run(_ plan: InstallPlan, progress: @escaping @Sendable (Int64, Int64) -> Void) async throws {
    let files = FileManager.default
    try files.createDirectory(at: root, withIntermediateDirectories: true)
    let stage = staging(plan.id)
    try files.createDirectory(at: stage, withIntermediateDirectories: true)
    var listed: [Manifest.File] = []
    if let archive = plan.archive {
      let zip = stage.appendingPathComponent("archive.zip")
      if !(try matches(zip, size: archive.size, sha256: archive.sha256)) {
        try await download(archive.url, to: zip, size: archive.size, done: 0, total: archive.size, progress: progress)
        guard try matches(zip, size: archive.size, sha256: archive.sha256) else {
          try? files.removeItem(at: zip)
          throw StoreError.checksum
        }
      }
      let unpacked = stage.appendingPathComponent("model", isDirectory: true)
      try? files.removeItem(at: unpacked)
      try ZipFolder.extract(zip, folder: archive.folder, to: unpacked)
      listed = try verifyBundle(unpacked)
      try finish(plan.id, from: unpacked, listed: listed)
      try? files.removeItem(at: stage)
      return
    }
    let planned = plan.files ?? []
    let total = planned.reduce(Int64(0)) { $0 + $1.size }
    var done: Int64 = 0
    let model = stage.appendingPathComponent("model", isDirectory: true)
    for file in planned {
      try Task.checkCancellation()
      let target = model.appendingPathComponent(file.path)
      try files.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
      if !(try matches(target, size: file.size, sha256: file.sha256)) {
        try await download(file.url, to: target, size: file.size, done: done, total: total, progress: progress)
        guard try matches(target, size: file.size, sha256: file.sha256) else {
          try? files.removeItem(at: target)
          throw StoreError.checksum
        }
      }
      done += file.size
      progress(done, total)
      listed.append(.init(path: file.path, size: file.size))
    }
    try finish(plan.id, from: model, listed: listed)
    try? files.removeItem(at: stage)
  }

  /// Phonon's bundle lists its own files with sizes and SHA-256 (bundle.json): each must match.
  private func verifyBundle(_ dir: URL) throws -> [Manifest.File] {
    struct Bundle: Decodable {
      struct File: Decodable {
        let path: String
        let size: Int64
        let sha256: String
      }
      let files: [File]
    }
    let bundle = try JSONDecoder().decode(Bundle.self, from: Data(contentsOf: dir.appendingPathComponent("bundle.json")))
    guard !bundle.files.isEmpty, bundle.files.count <= 512 else { throw StoreError.incomplete }
    for file in bundle.files {
      guard file.path.split(separator: "/").map(String.init).allSatisfy(Self.isSafePart),
            try matches(dir.appendingPathComponent(file.path), size: file.size, sha256: file.sha256.lowercased()) else { throw StoreError.incomplete }
    }
    return bundle.files.map { .init(path: $0.path, size: $0.size) }
  }

  private func finish(_ id: String, from source: URL, listed: [Manifest.File]) throws {
    let files = FileManager.default
    try JSONEncoder().encode(Manifest(files: listed)).write(to: source.appendingPathComponent(Self.manifestName))
    let destination = directory(id)
    try? files.removeItem(at: destination)
    try files.moveItem(at: source, to: destination)
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    var excluded = destination
    try? excluded.setResourceValues(values)
  }

  private func matches(_ url: URL, size: Int64, sha256: String) throws -> Bool {
    guard let found = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, Int64(found) == size else { return false }
    return try Self.sha256(of: url) == sha256
  }

  static func sha256(of url: URL) throws -> String {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    var hasher = SHA256()
    while let chunk = try handle.read(upToCount: 4 << 20), !chunk.isEmpty {
      hasher.update(data: chunk)
    }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }

  private func download(_ raw: String, to target: URL, size: Int64, done: Int64, total: Int64, progress: @escaping @Sendable (Int64, Int64) -> Void) async throws {
    guard let url = URL(string: raw) else { throw StoreError.badPlan }
    let delegate = Progress { written in progress(done + min(written, size), total) }
    let (temporary, response) = try await URLSession.shared.download(from: url, delegate: delegate)
    defer { try? FileManager.default.removeItem(at: temporary) }
    try Task.checkCancellation()
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    guard (200..<300).contains(status) else { throw StoreError.http(status) }
    try? FileManager.default.removeItem(at: target)
    try FileManager.default.moveItem(at: temporary, to: target)
  }
}

/// Byte progress of one download, on whatever queue URLSession calls it.
private final class Progress: NSObject, URLSessionDownloadDelegate, Sendable {
  private let report: @Sendable (Int64) -> Void
  init(_ report: @escaping @Sendable (Int64) -> Void) {
    self.report = report
  }

  func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64, totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
    report(totalBytesWritten)
  }

  func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {}
}
