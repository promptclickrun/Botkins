// Native iOS 26+ one-time fixed-date alarms backed by Apple AlarmKit.
//
// No notification fallback or imitation is used: on iOS < 26, Mac Catalyst, or SDKs without
// AlarmKit, `supported()` returns false and `authorization()` returns "unsupported".
// AlarmKit's `Alarm` model exposes schedule and state but not the display title, so labels are
// persisted locally in UserDefaults and reconciled against live `AlarmManager.shared.alarms` and
// `alarmUpdates` to reflect firing and system cancellation.
import ExpoModulesCore
import Foundation

#if os(iOS) && !targetEnvironment(macCatalyst) && canImport(AlarmKit)
import AlarmKit
import SwiftUI
#endif

private let onAlarmsChangedEvent = "onAlarmsChanged"
private let labelStoreKey = "app.botkins.alarms.labels.v1"

private struct StoredAlarm: Codable, Equatable, Sendable {
  let id: String
  let title: String
  let at: Double

  var dictionary: [String: Any] {
    [
      "id": id,
      "title": title,
      "at": at,
    ]
  }
}

private enum AlarmFailure: Error, Sendable {
  case unsupported
  case unauthorized(String)
  case invalidId
  case invalidTitle
  case invalidTime
  case pastTimestamp
  case conflict
  case limitReached
  case authorizationFailed(String)
  case scheduleFailed(String)
  case listFailed(String)
  case cancelFailed(String)

  var exception: Exception {
    switch self {
    case .unsupported:
      return Exception(name: "E_ALARM_UNSUPPORTED", description: "AlarmKit alarms require iOS 26 or later.")
    case .unauthorized(let state):
      return Exception(name: "E_ALARM_UNAUTHORIZED", description: "Alarm permission is \(state). Request authorization before scheduling alarms.")
    case .invalidId:
      return Exception(name: "E_ALARM_INVALID_ID", description: "Alarm id must be a valid UUID.")
    case .invalidTitle:
      return Exception(name: "E_ALARM_INVALID_TITLE", description: "Alarm title must not be empty.")
    case .invalidTime:
      return Exception(name: "E_ALARM_INVALID_TIME", description: "Alarm timestamp must be a finite epoch millisecond value.")
    case .pastTimestamp:
      return Exception(name: "E_ALARM_PAST_TIMESTAMP", description: "Alarm timestamp must be in the future.")
    case .conflict:
      return Exception(name: "E_ALARM_CONFLICT", description: "An active alarm with this id already exists with different title or timestamp.")
    case .limitReached:
      return Exception(name: "E_ALARM_LIMIT", description: "The system limit for scheduled alarms has been reached.")
    case .authorizationFailed(let message):
      return Exception(name: "E_ALARM_AUTHORIZATION", description: message)
    case .scheduleFailed(let message):
      return Exception(name: "E_ALARM_SCHEDULE_FAILED", description: message)
    case .listFailed(let message):
      return Exception(name: "E_ALARM_LIST_FAILED", description: message)
    case .cancelFailed(let message):
      return Exception(name: "E_ALARM_CANCEL_FAILED", description: message)
    }
  }
}

private func parseUUID(_ raw: String) throws -> (uuid: UUID, canonical: String) {
  guard let uuid = UUID(uuidString: raw) else {
    throw AlarmFailure.invalidId
  }
  return (uuid, uuid.uuidString.lowercased())
}

private func validateScheduleInput(
  id: String,
  title: String,
  at: Double,
  nowMs: Double
) throws -> (uuid: UUID, canonicalId: String, title: String, atMs: Double) {
  let parsed = try parseUUID(id)
  let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
  guard !trimmedTitle.isEmpty else {
    throw AlarmFailure.invalidTitle
  }
  guard at.isFinite else {
    throw AlarmFailure.invalidTime
  }
  let normalizedAtMs = at.rounded()
  let maxAtMs = Date.distantFuture.timeIntervalSince1970 * 1000.0
  guard normalizedAtMs <= maxAtMs else {
    throw AlarmFailure.invalidTime
  }
  guard normalizedAtMs > nowMs else {
    throw AlarmFailure.pastTimestamp
  }
  return (parsed.uuid, parsed.canonical, trimmedTitle, normalizedAtMs)
}

#if os(iOS) && !targetEnvironment(macCatalyst) && canImport(AlarmKit)
@available(iOS 26.0, *)
private struct BotkinsAlarmMetadata: AlarmMetadata {}

@available(iOS 26.0, *)
private actor AlarmKitCoordinator {
  private struct InFlightSchedule {
    let record: StoredAlarm
    let task: Task<StoredAlarm, Error>
  }

  private let defaults: UserDefaults
  private let onChange: @Sendable ([StoredAlarm]) -> Void
  private var labels: [String: StoredAlarm]
  private var inFlight: [UUID: InFlightSchedule] = [:]
  private var isObserving = false
  private var updatesTask: Task<Void, Never>?
  private var authTask: Task<Void, Never>?
  private var lastEmitted: [StoredAlarm]?

  init(
    defaults: UserDefaults = .standard,
    onChange: @escaping @Sendable ([StoredAlarm]) -> Void
  ) {
    self.defaults = defaults
    self.onChange = onChange
    self.labels = Self.loadLabels(from: defaults)
  }

  func authorization() -> String {
    Self.mapAuthorization(AlarmManager.shared.authorizationState)
  }

  func requestAuthorization() async throws -> String {
    let current = AlarmManager.shared.authorizationState
    if current != .notDetermined {
      return Self.mapAuthorization(current)
    }
    do {
      let state = try await AlarmManager.shared.requestAuthorization()
      return Self.mapAuthorization(state)
    } catch {
      throw AlarmFailure.authorizationFailed(error.localizedDescription)
    }
  }

  func schedule(id: String, title: String, at: Double) async throws -> StoredAlarm {
    let now = Date()
    let input = try validateScheduleInput(
      id: id,
      title: title,
      at: at,
      nowMs: now.timeIntervalSince1970 * 1000.0
    )

    let authState = AlarmManager.shared.authorizationState
    guard authState == .authorized else {
      throw AlarmFailure.unauthorized(Self.mapAuthorization(authState))
    }

    if let pending = inFlight[input.uuid] {
      if pending.record.title == input.title && pending.record.at == input.atMs {
        return try await pending.task.value
      }
      throw AlarmFailure.conflict
    }

    let liveAlarms: [Alarm]
    do {
      liveAlarms = try AlarmManager.shared.alarms
    } catch {
      throw AlarmFailure.scheduleFailed(error.localizedDescription)
    }
    reconcileLabels(with: liveAlarms)

    if let existing = liveAlarms.first(where: { $0.id == input.uuid }) {
      if let matched = matchExistingAlarm(existing, expectedTitle: input.title, expectedAtMs: input.atMs, now: now) {
        return matched
      }
      throw AlarmFailure.conflict
    }

    let candidate = StoredAlarm(id: input.canonicalId, title: input.title, at: input.atMs)
    let configuration = Self.makeConfiguration(title: input.title, fireDate: Date(timeIntervalSince1970: input.atMs / 1000.0))

    // Record the label before scheduling so an immediate `alarmUpdates` emission sees the title.
    labels[input.canonicalId] = candidate
    let task = Task<StoredAlarm, Error> {
      do {
        _ = try await AlarmManager.shared.schedule(id: input.uuid, configuration: configuration)
        return candidate
      } catch AlarmManager.AlarmError.maximumLimitReached {
        throw AlarmFailure.limitReached
      } catch let failure as AlarmFailure {
        throw failure
      } catch {
        throw AlarmFailure.scheduleFailed(error.localizedDescription)
      }
    }
    inFlight[input.uuid] = InFlightSchedule(record: candidate, task: task)

    do {
      let scheduled = try await task.value
      inFlight.removeValue(forKey: input.uuid)
      if let current = try? AlarmManager.shared.alarms {
        if current.contains(where: { $0.id == input.uuid }) {
          labels[input.canonicalId] = scheduled
        } else {
          labels.removeValue(forKey: input.canonicalId)
        }
        reconcileLabels(with: current)
        saveLabels()
        emitIfObserving(buildActiveUpcoming(from: current, now: Date()))
      } else {
        labels[input.canonicalId] = scheduled
        saveLabels()
      }
      return scheduled
    } catch {
      inFlight.removeValue(forKey: input.uuid)
      if labels[input.canonicalId] == candidate {
        labels.removeValue(forKey: input.canonicalId)
        saveLabels()
      }
      throw error
    }
  }

  func list() throws -> [StoredAlarm] {
    let liveAlarms: [Alarm]
    do {
      liveAlarms = try AlarmManager.shared.alarms
    } catch {
      if AlarmManager.shared.authorizationState != .authorized {
        return []
      }
      throw AlarmFailure.listFailed(error.localizedDescription)
    }
    reconcileLabels(with: liveAlarms)
    return buildActiveUpcoming(from: liveAlarms, now: Date())
  }

  func cancel(id: String) async throws {
    let parsed = try parseUUID(id)

    if let pending = inFlight[parsed.uuid] {
      _ = try? await pending.task.value
    }

    var liveAlarms: [Alarm]?
    do {
      liveAlarms = try AlarmManager.shared.alarms
    } catch {
      if AlarmManager.shared.authorizationState != .authorized {
        if labels.removeValue(forKey: parsed.canonical) != nil {
          saveLabels()
        }
        emitIfObserving([])
        return
      }
    }

    let shouldCancelInSystem = liveAlarms?.contains(where: { $0.id == parsed.uuid }) ?? true
    if shouldCancelInSystem {
      do {
        try AlarmManager.shared.cancel(id: parsed.uuid)
      } catch {
        // Ignore a race where the alarm fired or was cancelled by the system just before cancel().
        let stillPresent = (try? AlarmManager.shared.alarms.contains(where: { $0.id == parsed.uuid })) ?? true
        if stillPresent {
          throw AlarmFailure.cancelFailed(error.localizedDescription)
        }
      }
    }

    let removedLocal = labels.removeValue(forKey: parsed.canonical) != nil
    if let refreshed = try? AlarmManager.shared.alarms {
      reconcileLabels(with: refreshed)
      if removedLocal { saveLabels() }
      emitIfObserving(buildActiveUpcoming(from: refreshed, now: Date()))
    } else if removedLocal {
      saveLabels()
    }
  }

  func startObserving() {
    isObserving = true
    guard updatesTask == nil else { return }

    if lastEmitted == nil, let initial = try? AlarmManager.shared.alarms {
      reconcileLabels(with: initial)
      lastEmitted = buildActiveUpcoming(from: initial, now: Date())
    }

    updatesTask = Task { [weak self] in
      for await alarms in AlarmManager.shared.alarmUpdates {
        guard let self else { return }
        await self.handleAlarmUpdates(alarms)
      }
    }

    authTask = Task { [weak self] in
      for await _ in AlarmManager.shared.authorizationUpdates {
        guard let self else { return }
        await self.handleAuthorizationUpdate()
      }
    }
  }

  func stopObserving() {
    isObserving = false
    updatesTask?.cancel()
    updatesTask = nil
    authTask?.cancel()
    authTask = nil
    lastEmitted = nil
  }

  private func handleAlarmUpdates(_ alarms: [Alarm]) {
    reconcileLabels(with: alarms)
    emitIfObserving(buildActiveUpcoming(from: alarms, now: Date()))
  }

  private func handleAuthorizationUpdate() {
    if let alarms = try? AlarmManager.shared.alarms {
      reconcileLabels(with: alarms)
      emitIfObserving(buildActiveUpcoming(from: alarms, now: Date()))
    } else if AlarmManager.shared.authorizationState != .authorized {
      emitIfObserving([])
    }
  }

  private func emitIfObserving(_ active: [StoredAlarm]) {
    guard isObserving else { return }
    guard active != lastEmitted else { return }
    lastEmitted = active
    onChange(active)
  }

  private func matchExistingAlarm(
    _ alarm: Alarm,
    expectedTitle: String,
    expectedAtMs: Double,
    now: Date
  ) -> StoredAlarm? {
    guard alarm.state == .scheduled,
          case let .fixed(fireDate) = alarm.schedule,
          fireDate > now else {
      return nil
    }
    let canonicalId = alarm.id.uuidString.lowercased()
    guard let stored = labels[canonicalId] else {
      return nil
    }
    let systemAtMs = (fireDate.timeIntervalSince1970 * 1000.0).rounded()
    guard stored.title == expectedTitle,
          stored.at == expectedAtMs,
          abs(systemAtMs - expectedAtMs) < 1000.0 else {
      return nil
    }
    return stored
  }

  private func reconcileLabels(with liveAlarms: [Alarm]) {
    var keep = Set(liveAlarms.map { $0.id.uuidString.lowercased() })
    for pendingId in inFlight.keys {
      keep.insert(pendingId.uuidString.lowercased())
    }
    let filtered = labels.filter { keep.contains($0.key) }
    if filtered.count != labels.count {
      labels = filtered
      saveLabels()
    }
  }

  private func buildActiveUpcoming(from liveAlarms: [Alarm], now: Date) -> [StoredAlarm] {
    liveAlarms.compactMap { alarm -> StoredAlarm? in
      guard alarm.state == .scheduled,
            case let .fixed(fireDate) = alarm.schedule,
            fireDate > now else {
        return nil
      }
      let canonicalId = alarm.id.uuidString.lowercased()
      let stored = labels[canonicalId]
      let systemAtMs = (fireDate.timeIntervalSince1970 * 1000.0).rounded()
      let resolvedAtMs: Double
      if let stored, abs(systemAtMs - stored.at) < 1000.0 {
        resolvedAtMs = stored.at
      } else {
        resolvedAtMs = systemAtMs
      }
      return StoredAlarm(
        id: canonicalId,
        title: stored?.title ?? "Alarm",
        at: resolvedAtMs
      )
    }
    .sorted { lhs, rhs in
      if lhs.at != rhs.at { return lhs.at < rhs.at }
      return lhs.id < rhs.id
    }
  }

  private func saveLabels() {
    if labels.isEmpty {
      defaults.removeObject(forKey: labelStoreKey)
      return
    }
    if let data = try? JSONEncoder().encode(labels) {
      defaults.set(data, forKey: labelStoreKey)
    }
  }

  private static func loadLabels(from defaults: UserDefaults) -> [String: StoredAlarm] {
    guard let data = defaults.data(forKey: labelStoreKey),
          let decoded = try? JSONDecoder().decode([String: StoredAlarm].self, from: data) else {
      return [:]
    }
    return decoded
  }

  private static func mapAuthorization(_ state: AlarmManager.AuthorizationState) -> String {
    switch state {
    case .authorized:
      return "granted"
    case .denied:
      return "denied"
    case .notDetermined:
      return "undetermined"
    @unknown default:
      return "denied"
    }
  }

  private static func makeConfiguration(
    title: String,
    fireDate: Date
  ) -> AlarmManager.AlarmConfiguration<BotkinsAlarmMetadata> {
    let titleResource = LocalizedStringResource(stringLiteral: title)
    let alert: AlarmPresentation.Alert
    if #available(iOS 26.1, *) {
      alert = AlarmPresentation.Alert(title: titleResource)
    } else {
      let stopButton = AlarmButton(
        text: LocalizedStringResource(stringLiteral: "Stop"),
        textColor: .white,
        systemImageName: "stop.circle"
      )
      alert = AlarmPresentation.Alert(title: titleResource, stopButton: stopButton)
    }
    let presentation = AlarmPresentation(alert: alert)
    let attributes = AlarmAttributes<BotkinsAlarmMetadata>(
      presentation: presentation,
      metadata: BotkinsAlarmMetadata(),
      tintColor: Color(red: 0.659, green: 0.208, blue: 0.098)
    )
    return AlarmManager.AlarmConfiguration<BotkinsAlarmMetadata>.alarm(
      schedule: .fixed(fireDate),
      attributes: attributes,
      stopIntent: nil,
      secondaryIntent: nil,
      sound: .default
    )
  }
}
#endif

private final class WeakModuleBox: @unchecked Sendable {
  weak var module: BotkinsAlarmsModule?

  init(_ module: BotkinsAlarmsModule) {
    self.module = module
  }
}

public final class BotkinsAlarmsModule: Module {
  private let lock = NSLock()
  private var coordinatorStorage: AnyObject?

  public func definition() -> ModuleDefinition {
    Name("BotkinsAlarms")
    Events(onAlarmsChangedEvent)

    AsyncFunction("supported") { () async -> Bool in
      Self.isSupported
    }

    AsyncFunction("authorization") { () async -> String in
      #if os(iOS) && !targetEnvironment(macCatalyst) && canImport(AlarmKit)
      if #available(iOS 26.0, *) {
        return await self.coordinator().authorization()
      }
      #endif
      return "unsupported"
    }

    AsyncFunction("requestAuthorization") { () async throws -> String in
      #if os(iOS) && !targetEnvironment(macCatalyst) && canImport(AlarmKit)
      if #available(iOS 26.0, *) {
        return try await Self.wrapErrors {
          try await self.coordinator().requestAuthorization()
        }
      }
      #endif
      return "unsupported"
    }

    AsyncFunction("schedule") { (id: String, title: String, at: Double) async throws -> [String: Any] in
      #if os(iOS) && !targetEnvironment(macCatalyst) && canImport(AlarmKit)
      if #available(iOS 26.0, *) {
        let alarm = try await Self.wrapErrors {
          try await self.coordinator().schedule(id: id, title: title, at: at)
        }
        return alarm.dictionary
      }
      #endif
      throw AlarmFailure.unsupported.exception
    }

    AsyncFunction("list") { () async throws -> [[String: Any]] in
      #if os(iOS) && !targetEnvironment(macCatalyst) && canImport(AlarmKit)
      if #available(iOS 26.0, *) {
        let alarms = try await Self.wrapErrors {
          try await self.coordinator().list()
        }
        return alarms.map(\.dictionary)
      }
      #endif
      return []
    }

    AsyncFunction("cancel") { (id: String) async throws -> Void in
      #if os(iOS) && !targetEnvironment(macCatalyst) && canImport(AlarmKit)
      if #available(iOS 26.0, *) {
        try await Self.wrapErrors {
          try await self.coordinator().cancel(id: id)
        }
        return
      }
      #endif
      try Self.wrapErrorsSync {
        _ = try parseUUID(id)
      }
    }

    OnStartObserving(onAlarmsChangedEvent) {
      #if os(iOS) && !targetEnvironment(macCatalyst) && canImport(AlarmKit)
      if #available(iOS 26.0, *) {
        let coordinator = self.coordinator()
        Task { await coordinator.startObserving() }
      }
      #endif
    }

    OnStopObserving(onAlarmsChangedEvent) {
      #if os(iOS) && !targetEnvironment(macCatalyst) && canImport(AlarmKit)
      if #available(iOS 26.0, *) {
        guard let coordinator = self.existingCoordinator() else { return }
        Task { await coordinator.stopObserving() }
      }
      #endif
    }

    OnDestroy {
      #if os(iOS) && !targetEnvironment(macCatalyst) && canImport(AlarmKit)
      if #available(iOS 26.0, *) {
        guard let coordinator = self.existingCoordinator() else { return }
        Task { await coordinator.stopObserving() }
      }
      #endif
    }
  }

  private static var isSupported: Bool {
    #if os(iOS) && !targetEnvironment(macCatalyst) && canImport(AlarmKit)
    if #available(iOS 26.0, *) {
      return true
    }
    #endif
    return false
  }

  private static func wrapErrors<T>(_ work: () async throws -> T) async throws -> T {
    do {
      return try await work()
    } catch let failure as AlarmFailure {
      throw failure.exception
    } catch let exception as Exception {
      throw exception
    } catch {
      throw Exception(name: "E_ALARM_ERROR", description: error.localizedDescription)
    }
  }

  private static func wrapErrorsSync<T>(_ work: () throws -> T) throws -> T {
    do {
      return try work()
    } catch let failure as AlarmFailure {
      throw failure.exception
    } catch let exception as Exception {
      throw exception
    } catch {
      throw Exception(name: "E_ALARM_ERROR", description: error.localizedDescription)
    }
  }

  #if os(iOS) && !targetEnvironment(macCatalyst) && canImport(AlarmKit)
  @available(iOS 26.0, *)
  private func coordinator() -> AlarmKitCoordinator {
    lock.lock()
    defer { lock.unlock() }
    if let existing = coordinatorStorage as? AlarmKitCoordinator {
      return existing
    }
    let box = WeakModuleBox(self)
    let created = AlarmKitCoordinator { alarms in
      box.module?.sendEvent(onAlarmsChangedEvent, ["alarms": alarms.map(\.dictionary)])
    }
    coordinatorStorage = created
    return created
  }

  @available(iOS 26.0, *)
  private func existingCoordinator() -> AlarmKitCoordinator? {
    lock.lock()
    defer { lock.unlock() }
    return coordinatorStorage as? AlarmKitCoordinator
  }
  #endif
}
