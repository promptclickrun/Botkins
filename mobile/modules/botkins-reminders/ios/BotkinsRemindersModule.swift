import EventKit
import ExpoModulesCore
import Foundation

private struct ReminderDue: Record {
  @Field var year: Int
  @Field var month: Int
  @Field var day: Int
  @Field var hour: Int?
  @Field var minute: Int?
  @Field var second: Int?
  @Field var nanosecond: Int?
  @Field var offsetMinutes: Int?

  func components() throws -> DateComponents {
    var result = DateComponents(calendar: Calendar(identifier: .gregorian), year: year, month: month, day: day)
    if let hour, let minute, let second, let offsetMinutes {
      guard (-1439...1439).contains(offsetMinutes), let zone = TimeZone(secondsFromGMT: offsetMinutes * 60) else {
        throw Failure.invalidDue
      }
      result.hour = hour
      result.minute = minute
      result.second = second
      result.nanosecond = nanosecond
      result.timeZone = zone
    } else if hour != nil || minute != nil || second != nil || offsetMinutes != nil || nanosecond != nil {
      throw Failure.invalidDue
    }
    guard result.isValidDate else { throw Failure.invalidDue }
    return result
  }
}

private struct ReminderFields: Record {
  @Field var title: String?
  @Field var notes: String?
  @Field var listId: String?
  @Field var due: ReminderDue?
  @Field var priority: Int?
  @Field var completed: Bool?
  @Field var alertMinutes: Double?
  @Field var clearAlert: Bool?
  @Field var clearDue: Bool?
}

private struct ReminderQuery: Record {
  @Field var listId: String?
  @Field var query: String?
  @Field var status: String
  @Field var from: Double?
  @Field var to: Double?
  @Field var limit: Int
}

private enum Failure: String, Error {
  case denied, notFound, listNotFound, noDefault, readOnly, recurring, changed, invalidDue, needsDue,
       multipleAlerts, alertNeedsDecision, readbackFailed, failed
}

public final class BotkinsRemindersModule: Module {
  private static let queue = DispatchQueue(label: "app.botkins.reminders", qos: .userInitiated)
  private static let store = EKEventStore()
  private static let iso = ISO8601DateFormatter()
  private static let fractionalISO: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
  }()

  public func definition() -> ModuleDefinition {
    Name("BotkinsReminders")

    Function("authorization") { Self.authorization() }
    AsyncFunction("requestAuthorization") { (promise: Promise) -> Void in
      let status = Self.authorization()
      guard status == "notDetermined" else { return promise.resolve(status) }
      Self.store.requestFullAccessToReminders { _, error in
        promise.resolve(error == nil ? Self.authorization() : "unavailable")
      }
    }.runOnQueue(.main)

    Function("lists") { Self.queue.sync { Self.result(Self.lists) } }
    Function("get") { (id: String) in
      Self.queue.sync { Self.result { try Self.requireAccess(); return Self.summary(try Self.item(id)) } }
    }
    AsyncFunction("reminders") { (query: ReminderQuery, promise: Promise) -> Void in
      Self.find(query, promise: promise)
    }.runOnQueue(Self.queue)

    // Synchronous writes leave no queued JS step between the live request check and the commit.
    Function("create") { (fields: ReminderFields) in
      Self.queue.sync { Self.result { try Self.save(nil, fields: fields) } }
    }
    Function("update") { (id: String, fields: ReminderFields) in
      Self.queue.sync { Self.result { try Self.save(id, fields: fields) } }
    }
    Function("remove") { (id: String, title: String, listId: String, listTitle: String) in
      Self.queue.sync { Self.result { try Self.remove(id, title: title, listId: listId, listTitle: listTitle) } }
    }
  }

  private static func authorization() -> String {
    guard let usage = Bundle.main.object(forInfoDictionaryKey: "NSRemindersFullAccessUsageDescription") as? String,
          !usage.isEmpty else { return "unavailable" }
    switch EKEventStore.authorizationStatus(for: .reminder) {
    case .fullAccess: return "authorized"
    case .notDetermined: return "notDetermined"
    case .restricted: return "restricted"
    case .denied, .writeOnly: return "denied"
    @unknown default: return "unavailable"
    }
  }

  private static func requireAccess() throws {
    guard authorization() == "authorized" else { throw Failure.denied }
  }

  private static func result<T>(_ body: () throws -> T) -> [String: Any] {
    do { return ["value": try body()] }
    catch let failure as Failure { return ["error": failure.rawValue] }
    catch { return ["error": Failure.failed.rawValue] }
  }

  private static func list(_ id: String) throws -> EKCalendar {
    guard let list = store.calendar(withIdentifier: id), list.allowedEntityTypes.contains(.reminder) else {
      throw Failure.listNotFound
    }
    return list
  }

  private static func lists() throws -> [[String: Any]] {
    try requireAccess()
    let defaultId = store.defaultCalendarForNewReminders()?.calendarIdentifier
    return store.calendars(for: .reminder).map { list in
      ["id": list.calendarIdentifier, "title": list.title, "writable": list.allowsContentModifications,
       "isDefault": list.calendarIdentifier == defaultId]
    }
  }

  private static func item(_ id: String) throws -> EKReminder {
    guard let item = store.calendarItem(withIdentifier: id) as? EKReminder, item.calendar != nil else {
      throw Failure.notFound
    }
    return item
  }

  private static func editable(_ item: EKReminder) throws {
    guard !item.hasRecurrenceRules else { throw Failure.recurring }
    guard item.calendar.allowsContentModifications else { throw Failure.readOnly }
  }

  private static func find(_ query: ReminderQuery, promise: Promise) {
    do {
      try requireAccess()
      let lists = try query.listId.map { [try list($0)] } ?? store.calendars(for: .reminder)
      guard (1...200).contains(query.limit), ["open", "completed", "all"].contains(query.status) else {
        throw Failure.failed
      }
      guard !lists.isEmpty else { return promise.resolve(["value": ["reminders": [] as [[String: Any]], "more": 0]]) }
      let predicate: NSPredicate
      switch query.status {
      case "open": predicate = store.predicateForIncompleteReminders(withDueDateStarting: nil, ending: nil, calendars: lists)
      case "completed": predicate = store.predicateForCompletedReminders(withCompletionDateStarting: nil, ending: nil, calendars: lists)
      default: predicate = store.predicateForReminders(in: lists)
      }
      store.fetchReminders(matching: predicate) { items in
        queue.async {
          promise.resolve(result {
            try requireAccess()
            guard let items else { throw Failure.failed }
            return filter(items, query: query)
          })
        }
      }
    } catch {
      promise.resolve(result { () throws -> Bool in throw error })
    }
  }

  private static func filter(_ items: [EKReminder], query: ReminderQuery) -> [String: Any] {
    let found = items.compactMap { item -> (EKReminder, Double?)? in
      guard item.calendar != nil,
            query.status == "all" || item.isCompleted == (query.status == "completed") else { return nil }
      if let words = query.query,
         ![item.title, item.notes].compactMap({ $0 }).contains(where: {
           $0.range(of: words, options: [.caseInsensitive, .diacriticInsensitive]) != nil
         }) { return nil }
      let due = date(item.dueDateComponents)?.timeIntervalSince1970
      if let from = query.from, (due ?? -.infinity) < from { return nil }
      if let to = query.to, (due ?? .infinity) >= to { return nil }
      return (item, due)
    }.sorted { a, b in
      let first = a.1 ?? .infinity, second = b.1 ?? .infinity
      return first == second ? a.0.calendarItemIdentifier < b.0.calendarItemIdentifier : first < second
    }
    return ["reminders": found.prefix(query.limit).map { summary($0.0) }, "more": max(0, found.count - query.limit)]
  }

  private static func date(_ components: DateComponents?) -> Date? {
    guard let components else { return nil }
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = components.timeZone ?? .autoupdatingCurrent
    return calendar.date(from: components)
  }

  private static func timedAlarms(_ item: EKReminder) -> [EKAlarm] {
    (item.alarms ?? []).filter { $0.proximity == .none && $0.structuredLocation == nil }
  }

  private static func summary(_ item: EKReminder) -> [String: Any] {
    var output: [String: Any] = [
      "id": item.calendarItemIdentifier, "title": item.title ?? "", "listId": item.calendar.calendarIdentifier,
      "listTitle": item.calendar.title, "writable": item.calendar.allowsContentModifications,
      "priority": item.priority, "completed": item.isCompleted, "recurring": item.hasRecurrenceRules,
      "hasAlerts": item.hasAlarms
    ]
    output["notes"] = item.notes
    output["completedAt"] = item.completionDate.map { iso.string(from: $0) }
    if let due = item.dueDateComponents {
      if due.hour == nil, due.minute == nil, due.second == nil,
         let year = due.year, let month = due.month, let day = due.day {
        output["due"] = String(format: "%04d-%02d-%02d", year, month, day)
      } else if let instant = date(due) {
        output["due"] = (due.nanosecond ?? 0) == 0 ? iso.string(from: instant) : fractionalISO.string(from: instant)
        if due.timeZone == nil { output["dueFloating"] = true }
      }
    }
    let alarms = timedAlarms(item)
    if alarms.count == 1, let alarm = alarms.first?.absoluteDate, let due = date(item.dueDateComponents) {
      let minutes = due.timeIntervalSince(alarm) / 60
      if minutes >= 0 { output["alertMinutes"] = minutes }
    }
    return output
  }

  private static func save(_ id: String?, fields: ReminderFields) throws -> [String: Any] {
    try requireAccess()
    let reminder: EKReminder
    if let id {
      reminder = try item(id)
      try editable(reminder)
    } else {
      reminder = EKReminder(eventStore: store)
    }
    let target: EKCalendar
    if let listId = fields.listId {
      target = try list(listId)
    } else if id != nil {
      target = reminder.calendar
    } else {
      guard let defaultList = store.defaultCalendarForNewReminders() else { throw Failure.noDefault }
      target = defaultList
    }
    guard target.allowsContentModifications else { throw Failure.readOnly }

    let newDue = try fields.due?.components()
    let effectiveDue = fields.clearDue == true ? nil : newDue ?? reminder.dueDateComponents
    let alarms = timedAlarms(reminder)
    let changesAlert = fields.clearAlert == true || fields.alertMinutes != nil
    if changesAlert, alarms.count > 1 { throw Failure.multipleAlerts }
    var newAlarm: EKAlarm?
    // Rescheduling a reminder should carry its timed notification to the new day.
    // Never silently delete an alert or leave it attached to the original date.
    if !changesAlert, !alarms.isEmpty, fields.clearDue == true || newDue != nil {
      guard alarms.count == 1, fields.clearDue != true, let absolute = alarms.first?.absoluteDate,
            let previous = date(reminder.dueDateComponents), let next = date(newDue), absolute <= previous else {
        throw Failure.alertNeedsDecision
      }
      newAlarm = EKAlarm(absoluteDate: next.addingTimeInterval(absolute.timeIntervalSince(previous)))
    }
    if let minutes = fields.alertMinutes {
      guard minutes.isFinite, minutes.rounded() == minutes, (0...40_320).contains(minutes) else { throw Failure.failed }
      guard let due = date(effectiveDue) else { throw Failure.needsDue }
      // An EventKit relative alarm is relative to an event's start, not a reminder's due date.
      newAlarm = EKAlarm(absoluteDate: due.addingTimeInterval(-minutes * 60))
    }
    if let priority = fields.priority, !(0...9).contains(priority) { throw Failure.failed }

    if reminder.calendar?.calendarIdentifier != target.calendarIdentifier { reminder.calendar = target }
    if let title = fields.title { reminder.title = title }
    if let notes = fields.notes { reminder.notes = notes }
    if let priority = fields.priority { reminder.priority = priority }
    if let completed = fields.completed, reminder.isCompleted != completed { reminder.isCompleted = completed }
    if newDue != nil || fields.clearDue == true {
      // Move the synthetic start along with the due date. Preserve an independent start.
      if reminder.startDateComponents == nil || reminder.startDateComponents == reminder.dueDateComponents {
        reminder.startDateComponents = effectiveDue
      }
      reminder.dueDateComponents = effectiveDue
    }
    if changesAlert || newAlarm != nil {
      if let old = alarms.first { reminder.removeAlarm(old) }
      if let newAlarm { reminder.addAlarm(newAlarm) }
    }

    try requireAccess()
    try store.save(reminder, commit: true)
    try requireAccess()
    guard let saved = store.calendarItem(withIdentifier: reminder.calendarItemIdentifier) as? EKReminder,
          saved.calendar?.calendarIdentifier == target.calendarIdentifier else { throw Failure.readbackFailed }
    return summary(saved)
  }

  private static func remove(_ id: String, title: String, listId: String, listTitle: String) throws -> Bool {
    try requireAccess()
    let reminder = try item(id)
    try editable(reminder)
    guard (reminder.title ?? "") == title, reminder.calendar.calendarIdentifier == listId,
          reminder.calendar.title == listTitle else { throw Failure.changed }
    try requireAccess()
    try store.remove(reminder, commit: true)
    try requireAccess()
    guard store.calendarItem(withIdentifier: id) == nil else { throw Failure.readbackFailed }
    return true
  }
}
