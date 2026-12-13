import AppIntents
import Foundation

/// iOS resolves saved IDs before it brings the app forward. Never boot React or
/// contact a computer from that path. The existing widget snapshot supplies
/// display labels only; execution checks the live pairing and agent again.
private struct ShortcutLabels: Decodable {
  struct Bot: Decodable { let id, name: String }
  struct Computer: Decodable { let name: String; let bots: [Bot] }
  let computers: [String: Computer]

  static func load() -> Self? {
    guard let group = Bundle.main.object(forInfoDictionaryKey: "BotkinsAppGroup") as? String, !group.isEmpty,
          let folder = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group),
          let data = try? Data(contentsOf: folder.appendingPathComponent("widgets.json")) else { return nil }
    return try? JSONDecoder().decode(Self.self, from: data)
  }

  func agent(_ id: String) -> (name: String, host: String?)? {
    guard let split = id.firstIndex(of: "|"), let host = computers[String(id[..<split])] else { return nil }
    let bot = String(id[id.index(after: split)...])
    return host.bots.first(where: { $0.id == bot }).map { ($0.name, host.name) }
  }
}

private func validAgentID(_ id: String) -> Bool {
  let parts = id.split(separator: "|", omittingEmptySubsequences: false)
  return parts.count == 2 && !parts[0].isEmpty && !parts[1].isEmpty
}

/// Only labels and stable IDs are returned to the picker. Host IDs keep saved shortcuts bound
/// to the right pairing when two computers have identically named agents or models.
private struct Catalog: Decodable {
  struct Bot: Decodable { let id, name: String; let model: String? }
  struct Model: Decodable { let key, name, provider, label: String; let efforts: [String] }
  let host, name: String
  let bots: [Bot]
  let models: [Model]

  static func load(host: String? = nil, models: Bool = false) async throws -> Self {
    var fields = ["action": "catalog", "models": models ? "yes" : "no"]
    fields["host"] = host
    let json = try await runShortcut(fields)
    return try JSONDecoder().decode(Self.self, from: Data(json.utf8))
  }
}

private struct WorkflowCatalog: Decodable {
  struct Item: Decodable {
    let id, name: String
    let description: String?
    let enabled: Bool
  }
  let host, name: String
  let workflows: [Item]

  static func load(host: String? = nil) async throws -> Self {
    var fields = ["action": "workflows"]
    fields["host"] = host
    let json = try await runShortcut(fields)
    return try JSONDecoder().decode(Self.self, from: Data(json.utf8))
  }
}

private func hosts(in identifiers: [String]) -> Set<String> {
  Set(identifiers.compactMap { id in id.firstIndex(of: "|").map { String(id[..<$0]) } })
}

@available(iOS 17.0, *)
struct ShortcutHost: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Computer"
  static let defaultQuery = HostQuery()
  static let current = Self(id: "current", name: "Current computer")
  let id: String
  let name: String
  var displayRepresentation: DisplayRepresentation {
    DisplayRepresentation(title: "\(name)", image: .init(systemName: "desktopcomputer"))
  }
  var fields: [String: String] { id == Self.current.id ? [:] : ["host": id] }

  struct HostQuery: EntityQuery {
    private func load() async throws -> [ShortcutHost] {
      let json = try await runShortcut(["action": "hosts"])
      struct Item: Decodable { let id, name: String }
      let items = try JSONDecoder().decode([Item].self, from: Data(json.utf8))
      return items.map { ShortcutHost(id: $0.id, name: $0.name) }
    }
    func defaultResult() async -> ShortcutHost? { .current }
    func suggestedEntities() async throws -> [ShortcutHost] {
      let listed = try await load()
      return [.current] + listed
    }
    func entities(for identifiers: [String]) async throws -> [ShortcutHost] {
      let labels = identifiers.contains(where: { $0 != ShortcutHost.current.id }) ? ShortcutLabels.load() : nil
      return try identifiers.map { id in
        if id == ShortcutHost.current.id { return .current }
        guard !id.isEmpty, !id.contains("|") else {
          throw ShortcutError.message("Choose a computer that is still paired in Botkins.")
        }
        return ShortcutHost(id: id, name: labels?.computers[id]?.name ?? "Paired computer")
      }
    }
  }
}

@available(iOS 17.0, *)
struct ShortcutChatAgent: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Botkin"
  static let defaultQuery = ChatAgentQuery()
  static let primary = Self(id: "primary", name: "Primary Botkin")
  let id: String
  let name: String
  var displayRepresentation: DisplayRepresentation {
    DisplayRepresentation(title: "\(name)", image: .init(systemName: "person.crop.circle"))
  }

  func fields(computer: ShortcutHost) -> [String: String] {
    var fields = computer.fields
    if let split = id.firstIndex(of: "|") {
      fields["botHost"] = String(id[..<split])
      fields["bot"] = String(id[id.index(after: split)...])
    }
    return fields
  }

  struct ChatAgentQuery: EntityQuery {
    @IntentParameterDependency<ChatWithYourBotkin>(\.$computer) var intent
    private func host() -> String? {
      guard let id = intent?.computer.id, id != ShortcutHost.current.id else { return nil }
      return id
    }
    private func agents(on host: String?) async throws -> [ShortcutChatAgent] {
      let catalog = try await Catalog.load(host: host)
      return catalog.bots.map { ShortcutChatAgent(id: catalog.host + "|" + $0.id, name: $0.name) }
    }
    func defaultResult() async -> ShortcutChatAgent? { .primary }
    func suggestedEntities() async throws -> [ShortcutChatAgent] {
      let listed = try await agents(on: host())
      return [.primary] + listed
    }
    func entities(for identifiers: [String]) async throws -> [ShortcutChatAgent] {
      let labels = identifiers.contains(where: { $0 != "primary" }) ? ShortcutLabels.load() : nil
      return try identifiers.map { id in
        if id == "primary" { return .primary }
        guard validAgentID(id) else {
          throw ShortcutError.message("Choose a Botkin that is still available on the selected computer.")
        }
        return ShortcutChatAgent(id: id, name: labels?.agent(id)?.name ?? "Saved Botkin")
      }
    }
  }
}

struct ShortcutAgent: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Agent"
  static let defaultQuery = AgentQuery()
  static let primary = Self(id: "primary", name: "Primary bot", computer: nil)
  let id: String
  let name: String
  let computer: String?
  var displayRepresentation: DisplayRepresentation {
    DisplayRepresentation(title: "\(name)", subtitle: computer.map { "\($0)" }, image: .init(systemName: "person.crop.circle"))
  }
  var fields: [String: String] {
    guard let split = id.firstIndex(of: "|") else { return [:] }
    return ["host": String(id[..<split]), "bot": String(id[id.index(after: split)...])]
  }

  /// The agent's own computer wins: a shortcut saved before it had a Computer still runs where it did.
  /// "Primary bot" runs on the chosen computer.
  func fields(computer: ShortcutHost?) throws -> [String: String] {
    let own = fields
    guard let computer, computer.id != ShortcutHost.current.id else { return own }
    if let host = own["host"] {
      guard host == computer.id else { throw ShortcutError.message("Choose an agent from the selected computer.") }
      return own
    }
    return computer.fields
  }

  struct AgentQuery: EntityQuery {
    // One picker serves both actions; whichever is being edited fills its dependency.
    @IntentParameterDependency<SendBotkinsChat>(\.$computer) var send
    @IntentParameterDependency<StartBotkinsVoiceChat>(\.$computer) var voice
    private func host() -> String? {
      guard let id = send?.computer.id ?? voice?.computer.id, id != ShortcutHost.current.id else { return nil }
      return id
    }
    private func agents(_ catalog: Catalog) -> [ShortcutAgent] {
      catalog.bots.map { ShortcutAgent(id: catalog.host + "|" + $0.id, name: $0.name, computer: catalog.name) }
    }
    func defaultResult() async -> ShortcutAgent? { .primary }
    func suggestedEntities() async throws -> [ShortcutAgent] {
      let catalog = try await Catalog.load(host: host())
      let primary = ShortcutAgent(id: "primary", name: "Primary bot", computer: catalog.bots.first?.name)
      return [primary] + agents(catalog)
    }
    func entities(for identifiers: [String]) async throws -> [ShortcutAgent] {
      let labels = identifiers.contains(where: { $0 != "primary" }) ? ShortcutLabels.load() : nil
      return try identifiers.map { id in
        if id == "primary" { return .primary }
        guard validAgentID(id) else { throw ShortcutError.message("Choose an available agent in the shortcut.") }
        let label = labels?.agent(id)
        return ShortcutAgent(id: id, name: label?.name ?? "Saved agent", computer: label?.host)
      }
    }
  }
}

@available(iOS 17.0, *)
struct ShortcutModel: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Model"
  static let defaultQuery = ModelQuery()
  let host: String
  let key: String
  let name: String
  let provider: String
  let label: String
  let efforts: [String]
  var id: String { host + "|" + key }
  var displayRepresentation: DisplayRepresentation {
    let aliases = ["claudeAgent": "claude", "anthropic": "claude", "openai": "codex", "chatgpt": "codex", "github": "copilot"]
    let mark = aliases[provider] ?? provider
    var image = DisplayRepresentation.Image(systemName: "cpu")
    if let url = Bundle.main.url(forResource: "provider-" + mark, withExtension: "png"),
       let data = try? Data(contentsOf: url) {
      image = .init(data: data, isTemplate: !["claude", "kiro", "antigravity"].contains(mark))
    }
    return DisplayRepresentation(title: "\(name)", subtitle: "\(label)", image: image)
  }

  struct ModelQuery: EntityQuery {
    // Separate dependencies: an empty optional Computer must not hide the chosen Agent.
    @IntentParameterDependency<SendBotkinsChat>(\.$agent) var intent
    @IntentParameterDependency<SendBotkinsChat>(\.$computer) var chosen
    private func models(_ catalog: Catalog) -> [ShortcutModel] {
      catalog.models.map { ShortcutModel(host: catalog.host, key: $0.key, name: $0.name, provider: $0.provider, label: $0.label, efforts: $0.efforts) }
    }
    func suggestedEntities() async throws -> [ShortcutModel] {
      let fields = (try? intent?.agent.fields(computer: chosen?.computer)) ?? intent?.agent.fields
      return models(try await Catalog.load(host: fields?["host"], models: true))
    }
    func entities(for identifiers: [String]) async throws -> [ShortcutModel] {
      var options: [ShortcutModel] = []
      for host in hosts(in: identifiers) { options += models(try await Catalog.load(host: host, models: true)) }
      return try identifiers.map { id in
        guard let model = options.first(where: { $0.id == id }) else { throw ShortcutError.message("Choose an available model in the shortcut.") }
        return model
      }
    }
  }
}

@available(iOS 17.0, *)
struct ShortcutWorkflow: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Workflow"
  static let defaultQuery = WorkflowQuery()
  let host: String
  let workflowId: String
  let name: String
  let summary: String?
  let computer: String?
  var id: String { host + "|" + workflowId }
  var displayRepresentation: DisplayRepresentation {
    let trimmed = summary?.trimmingCharacters(in: .whitespacesAndNewlines)
    let subtitle = (trimmed?.isEmpty == false ? trimmed : nil) ?? computer
    return DisplayRepresentation(
      title: "\(name)",
      subtitle: subtitle.map { "\($0)" },
      image: .init(systemName: "arrow.triangle.branch")
    )
  }

  struct WorkflowQuery: EntityQuery {
    @IntentParameterDependency<RunBotkinsWorkflow>(\.$computer) var intent
    private func host() -> String? {
      guard let id = intent?.computer.id, id != ShortcutHost.current.id else { return nil }
      return id
    }
    private func workflows(on host: String?) async throws -> [ShortcutWorkflow] {
      let catalog = try await WorkflowCatalog.load(host: host)
      return catalog.workflows.map {
        ShortcutWorkflow(
          host: catalog.host,
          workflowId: $0.id,
          name: $0.name,
          summary: $0.description,
          computer: catalog.name
        )
      }
    }
    func suggestedEntities() async throws -> [ShortcutWorkflow] {
      try await workflows(on: host())
    }
    func entities(for identifiers: [String]) async throws -> [ShortcutWorkflow] {
      var options: [ShortcutWorkflow] = []
      for host in hosts(in: identifiers) { options += try await workflows(on: host) }
      return try identifiers.map { id in
        guard let workflow = options.first(where: { $0.id == id }) else {
          throw ShortcutError.message("Choose a workflow that is still available on the selected computer.")
        }
        return workflow
      }
    }
  }
}

@available(iOS 17.0, *)
struct ThinkingLevels: DynamicOptionsProvider {
  // One dependency per parameter: an empty optional one would hide the others.
  @IntentParameterDependency<SendBotkinsChat>(\.$agent) var intent
  @IntentParameterDependency<SendBotkinsChat>(\.$model) var picked
  @IntentParameterDependency<SendBotkinsChat>(\.$computer) var chosen
  func results() async throws -> ItemCollection<String> {
    let levels: [String]
    if let model = picked?.model {
      levels = model.efforts
    } else {
      let agent = (try? intent?.agent.fields(computer: chosen?.computer)) ?? intent?.agent.fields ?? [:]
      let catalog = try await Catalog.load(host: agent["host"], models: true)
      let bot = agent["bot"].map { id in catalog.bots.first { $0.id == id } } ?? catalog.bots.first
      levels = catalog.models.first { $0.key == bot?.model }?.efforts ?? []
    }
    return ItemCollection(sections: [ItemSection(items: levels.map { level in
      let label = level == "xhigh" ? "Extra high" : level.capitalized
      return Item(level, title: "\(label)")
    })])
  }
}
