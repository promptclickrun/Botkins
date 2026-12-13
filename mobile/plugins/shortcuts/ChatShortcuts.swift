import AppIntents
internal import BotkinsActivity
internal import Expo
import React
import UIKit
import UniformTypeIdentifiers

private let maxShortcutAttachments = 10
private let maxShortcutAttachmentBytes = 25 * 1024 * 1024

private struct StagedShortcutAttachment: Encodable {
  let name: String
  let uri: String
}

@available(iOS 17.0, *)
private func safeShortcutFilename(for file: IntentFile, index: Int) -> String {
  let raw = (file.filename as NSString).lastPathComponent
    .trimmingCharacters(in: .whitespacesAndNewlines)
    .replacingOccurrences(of: "/", with: "-")
    .replacingOccurrences(of: ":", with: "-")
  var name = (raw.isEmpty || raw == "." || raw == "..") ? "attachment-\(index + 1)" : raw
  if (name as NSString).pathExtension.isEmpty,
     let ext = file.type?.preferredFilenameExtension,
     !ext.isEmpty {
    name += ".\(ext)"
  }
  return name
}

private func uniqueShortcutFilename(_ name: String, used: inout Set<String>) -> String {
  let lower = name.lowercased()
  if !used.contains(lower) {
    used.insert(lower)
    return name
  }
  let ext = (name as NSString).pathExtension
  let base = ext.isEmpty ? name : (name as NSString).deletingPathExtension
  var counter = 2
  while true {
    let candidate = ext.isEmpty ? "\(base)-\(counter)" : "\(base)-\(counter).\(ext)"
    if !used.contains(candidate.lowercased()) {
      used.insert(candidate.lowercased())
      return candidate
    }
    counter += 1
  }
}

@available(iOS 17.0, *)
private func writeShortcutAttachment(_ file: IntentFile, named name: String, to destURL: URL) throws {
  let fm = FileManager.default
  if let sourceURL = file.fileURL {
    let scoped = sourceURL.startAccessingSecurityScopedResource()
    defer { if scoped { sourceURL.stopAccessingSecurityScopedResource() } }
    if let size = try? sourceURL.resourceValues(forKeys: [.fileSizeKey]).fileSize {
      if size == 0 {
        throw ShortcutError.message("\"\(name)\" is empty.")
      }
      if size > maxShortcutAttachmentBytes {
        throw ShortcutError.message("\"\(name)\" is too large. Files can be up to 25 MB.")
      }
    }
    do {
      try fm.copyItem(at: sourceURL, to: destURL)
      let copiedSize = (try? fm.attributesOfItem(atPath: destURL.path)[.size] as? NSNumber)?.intValue ?? 0
      if copiedSize == 0 {
        throw ShortcutError.message("\"\(name)\" is empty.")
      }
      if copiedSize > maxShortcutAttachmentBytes {
        throw ShortcutError.message("\"\(name)\" is too large. Files can be up to 25 MB.")
      }
      return
    } catch let error as ShortcutError {
      throw error
    } catch {
      try? fm.removeItem(at: destURL)
    }
  }
  let data = file.data
  if data.isEmpty {
    throw ShortcutError.message("\"\(name)\" is empty.")
  }
  if data.count > maxShortcutAttachmentBytes {
    throw ShortcutError.message("\"\(name)\" is too large. Files can be up to 25 MB.")
  }
  try data.write(to: destURL, options: .atomic)
}

@available(iOS 17.0, *)
private func stageShortcutAttachments(_ files: [IntentFile]) throws -> (dir: URL, json: String) {
  guard files.count <= maxShortcutAttachments else {
    throw ShortcutError.message("Attach up to 10 files at a time.")
  }
  let fm = FileManager.default
  let dir = fm.temporaryDirectory.appendingPathComponent("botkins-shortcut-\(UUID().uuidString)", isDirectory: true)
  try fm.createDirectory(at: dir, withIntermediateDirectories: true)
  do {
    var used: Set<String> = []
    var staged: [StagedShortcutAttachment] = []
    for (index, file) in files.enumerated() {
      let baseName = safeShortcutFilename(for: file, index: index)
      let name = uniqueShortcutFilename(baseName, used: &used)
      let destURL = dir.appendingPathComponent(name, isDirectory: false)
      try writeShortcutAttachment(file, named: name, to: destURL)
      staged.append(StagedShortcutAttachment(name: name, uri: destURL.absoluteString))
    }
    let encoded = try JSONEncoder().encode(staged)
    guard let json = String(data: encoded, encoding: .utf8) else {
      throw ShortcutError.message("The shortcut attachments could not be prepared.")
    }
    return (dir, json)
  } catch {
    try? fm.removeItem(at: dir)
    throw error
  }
}

enum ShortcutError: LocalizedError {
  case message(String)
  var errorDescription: String? {
    switch self { case .message(let text): return text }
  }
}

@MainActor
func runShortcut(_ fields: [String: String]) async throws -> String {
  // Expo normally starts React when a scene connects. Shortcuts can launch the application
  // without a window. Start that same host without a view; a later scene reuses it.
  guard let factory = (UIApplication.shared.delegate as? ExpoReactNativeFactoryProvider)?.reactNativeFactory else {
    throw ShortcutError.message("Open Botkins and try the shortcut again.")
  }
  // A release build has no developer menu: React Native's `defaultConfiguration` is nil there, and
  // force-unwrapping it crashed every shortcut in TestFlight (build 13). React Native itself passes
  // that nil along; Swift can't, so a release build passes an empty configuration, which nothing reads.
  let menu: RCTDevMenuConfiguration = factory.devMenuConfiguration ?? (RCTDevMenuConfiguration.default() as RCTDevMenuConfiguration?) ?? RCTDevMenuConfiguration()
  factory.rootViewFactory.initializeReactHost(launchOptions: nil, bundleConfiguration: factory.bundleConfiguration, devMenuConfiguration: menu)
  return try await ShortcutRequests.run(fields)
}

@available(iOS 17.0, *)
struct SendBotkinsChat: AppIntent {
  static let title: LocalizedStringResource = "Send a Botkins Chat"
  static let description = IntentDescription("Send a prompt in a new chat. Turn on Wait for Result to pass the bot’s reply to the next action.", resultValueName: "Reply")
  static var authenticationPolicy: IntentAuthenticationPolicy { .requiresAuthentication }

  @Parameter(title: "Prompt", requestValueDialog: "What would you like to send?", inputConnectionBehavior: .connectToPreviousIntentResult)
  var prompt: String
  @Parameter(title: "Computer", description: "Which paired computer’s agents to list. Leave empty for the computer in use.")
  var computer: ShortcutHost?
  @Parameter(title: "Agent") var agent: ShortcutAgent
  @Parameter(title: "Attachments", description: "Photos, videos, or files to send with the prompt.", supportedTypeIdentifiers: ["public.item"])
  var attachments: [IntentFile]?
  @Parameter(title: "Model", description: "Leave empty to use the bot’s model.")
  var model: ShortcutModel?
  @Parameter(title: "Thinking Level", optionsProvider: ThinkingLevels()) var effort: String?
  @Parameter(title: "Wait for Result", default: true) var wait: Bool
  @Parameter(title: "Notify Me", default: true) var notify: Bool

  static var parameterSummary: some ParameterSummary {
    Summary("Send \(\.$prompt) to \(\.$agent)") {
      \.$computer
      \.$attachments
      \.$model
      \.$effort
      \.$wait
      \.$notify
    }
  }

  func perform() async throws -> some IntentResult & ReturnsValue<String> {
    var fields = try agent.fields(computer: computer)
    if let model {
      if let host = fields["host"], host != model.host {
        throw ShortcutError.message("Choose a model from the agent’s computer.")
      }
      fields["modelHost"] = model.host
      fields["model"] = model.key
    }
    var stagedDir: URL?
    defer {
      if let dir = stagedDir { try? FileManager.default.removeItem(at: dir) }
    }
    if let files = attachments, !files.isEmpty {
      let staged = try stageShortcutAttachments(files)
      stagedDir = staged.dir
      fields["attachments"] = staged.json
    }
    fields["action"] = "send"
    fields["prompt"] = prompt
    fields["effort"] = effort
    fields["wait"] = wait ? "yes" : "no"
    fields["notify"] = notify ? "yes" : "no"
    return .result(value: try await runShortcut(fields))
  }
}

struct StartBotkinsVoiceChat: AppIntent {
  static let title: LocalizedStringResource = "Start a Voice Chat"
  static let description = IntentDescription("Open a new chat and start talking with the selected bot.")
  static let openAppWhenRun = true
  #if compiler(>=6.2)
  @available(iOS 26.0, *)
  static var supportedModes: IntentModes { .foreground(.immediate) }
  #endif
  static var authenticationPolicy: IntentAuthenticationPolicy { .requiresAuthentication }

  @Parameter(title: "Computer", description: "Which paired computer’s agents to list. Leave empty for the computer in use.")
  var computer: ShortcutHost?
  @Parameter(title: "Agent") var agent: ShortcutAgent
  static var parameterSummary: some ParameterSummary {
    Summary("Start a voice chat with \(\.$agent)") {
      \.$computer
    }
  }

  @MainActor func perform() async throws -> some IntentResult {
    // Shortcuts may keep the scene inactive until perform returns. The authenticated
    // intent only hands off; the mounted, active app owns navigation and audio.
    try Task.checkCancellation()
    try ShortcutRequests.enqueueVoice(agent.fields(computer: computer))
    return .result()
  }
}

@available(iOS 17.0, *)
struct OpenBotkins: AppIntent {
  static let title: LocalizedStringResource = "Open Botkins"
  static let description = IntentDescription("Open the Botkins app.")
  static let openAppWhenRun = true
  static var authenticationPolicy: IntentAuthenticationPolicy { .requiresAuthentication }

  func perform() async throws -> some IntentResult {
    .result()
  }
}

@available(iOS 17.0, *)
enum ShortcutChatDestination: String, AppEnum {
  case latest
  case new

  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Chat"
  static let caseDisplayRepresentations: [Self: DisplayRepresentation] = [
    .latest: DisplayRepresentation(title: "Latest chat"),
    .new: DisplayRepresentation(title: "New chat"),
  ]
}

@available(iOS 17.0, *)
struct ChatWithYourBotkin: AppIntent {
  static let title: LocalizedStringResource = "Chat with your Botkin"
  static let description = IntentDescription("Open the latest or a new chat with a Botkin on one of your paired computers.")
  static let openAppWhenRun = true
  static var authenticationPolicy: IntentAuthenticationPolicy { .requiresAuthentication }

  @Parameter(title: "Computer") var computer: ShortcutHost
  @Parameter(title: "Agent") var agent: ShortcutChatAgent
  @Parameter(title: "Chat", default: ShortcutChatDestination.latest) var destination: ShortcutChatDestination

  static var parameterSummary: some ParameterSummary {
    Summary("Chat with \(\.$agent) on \(\.$computer)") {
      \.$destination
    }
  }

  func perform() async throws -> some IntentResult {
    var fields = agent.fields(computer: computer)
    fields["action"] = "open"
    fields["destination"] = destination.rawValue
    _ = try await runShortcut(fields)
    return .result()
  }
}

@available(iOS 17.0, *)
struct RunBotkinsWorkflow: AppIntent {
  static let title: LocalizedStringResource = "Run a Workflow"
  static let description = IntentDescription("Run a Botkins workflow on your computer. Turn on Wait for Result to pass the run result to the next action.", resultValueName: "Result")
  static var authenticationPolicy: IntentAuthenticationPolicy { .requiresAuthentication }

  @Parameter(title: "Computer") var computer: ShortcutHost
  @Parameter(title: "Workflow") var workflow: ShortcutWorkflow
  @Parameter(title: "Inputs", description: "Optional JSON object of input values for the workflow’s manual trigger.")
  var inputs: String?
  @Parameter(title: "Wait for Result", default: true) var wait: Bool

  static var parameterSummary: some ParameterSummary {
    Summary("Run \(\.$workflow)") {
      \.$computer
      \.$inputs
      \.$wait
    }
  }

  func perform() async throws -> some IntentResult & ReturnsValue<String> {
    if computer.id != ShortcutHost.current.id, computer.id != workflow.host {
      throw ShortcutError.message("Choose a workflow from the selected computer.")
    }
    var fields: [String: String] = [
      "action": "workflow",
      "host": workflow.host,
      "workflow": workflow.workflowId,
      "wait": wait ? "yes" : "no",
    ]
    if let inputs, !inputs.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      fields["inputs"] = inputs
    }
    return .result(value: try await runShortcut(fields))
  }
}

@available(iOS 17.0, *)
struct BotkinsShortcuts: AppShortcutsProvider {
  static var appShortcuts: [AppShortcut] {
    AppShortcut(intent: OpenBotkins(), phrases: ["Open \(.applicationName)"], shortTitle: "Open Botkins", systemImageName: "bubble.left.and.bubble.right")
    AppShortcut(intent: ChatWithYourBotkin(), phrases: ["Chat with my Botkin in \(.applicationName)"], shortTitle: "Chat with your Botkin", systemImageName: "person.bubble")
    AppShortcut(intent: SendBotkinsChat(), phrases: ["Send a chat with \(.applicationName)"], shortTitle: "Send a Botkins Chat", systemImageName: "paperplane")
    AppShortcut(intent: StartBotkinsVoiceChat(), phrases: ["Start a voice chat with \(.applicationName)"], shortTitle: "Start a Voice Chat", systemImageName: "waveform")
    AppShortcut(intent: RunBotkinsWorkflow(), phrases: ["Run a workflow in \(.applicationName)"], shortTitle: "Run a Workflow", systemImageName: "arrow.triangle.branch")
  }
}
