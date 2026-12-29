import ExpoModulesCore
import HomeKit
import UIKit

/// Device Access owns the grant. Never present a second approval or a device picker here.
/// Only explicit v2 reads share a catalog or values. Writes return a verified acknowledgement.
public final class BotkinsHomeModule: Module {
  private let gate = HomeCommandGate()
  @MainActor private var controller: HomeController?

  public func definition() -> ModuleDefinition {
    Name("BotkinsHome")
    // A cold start restores the manager only after an earlier grant. That never prompts, and HomeKit
    // reports the real current authorization once it has loaded.
    AsyncFunction("status") { () -> String in
      MainActor.assumeIsolated {
        if self.controller == nil && HomeController.restorable && UIApplication.shared.applicationState == .active { _ = self.localController() }
        return (self.controller?.inventory.authorization ?? (HomeInventory.available ? .undetermined : .unavailable)).rawValue
      }
    }.runOnQueue(.main)

    AsyncFunction("request") { (promise: Promise) in
      MainActor.assumeIsolated { self.localController().request { promise.resolve($0.rawValue) } }
    }.runOnQueue(.main)

    AsyncFunction("requestControl") { (fields: [String: Any], promise: Promise) in
      MainActor.assumeIsolated {
        guard let input = HomeControlInput(fields) else { return promise.resolve(false) }
        self.localController().run(input) { promise.resolve($0) }
      }
    }.runOnQueue(.main)

    AsyncFunction("snapshot") { (fields: [String: Any], promise: Promise) in
      MainActor.assumeIsolated {
        guard let input = HomeReadInput(fields) else { return promise.reject("ERR_HOME", "Invalid request.") }
        self.localController().snapshot(input) { result in
          if let result { promise.resolve(result) } else { promise.reject("ERR_HOME", "Apple Home couldn't read that.") }
        }
      }
    }.runOnQueue(.main)

    AsyncFunction("runScene") { (fields: [String: Any], promise: Promise) in
      MainActor.assumeIsolated {
        guard let input = HomeSceneInput(fields) else { return promise.resolve(false) }
        self.localController().runScene(input) { promise.resolve($0) }
      }
    }.runOnQueue(.main)

    AsyncFunction("setValue") { (fields: [String: Any], promise: Promise) in
      MainActor.assumeIsolated {
        guard let input = HomeSetInput(fields) else { return promise.resolve(false) }
        self.localController().setValue(input) { promise.resolve($0) }
      }
    }.runOnQueue(.main)

    AsyncFunction("setVerified") { (fields: [String: Any], promise: Promise) in
      MainActor.assumeIsolated {
        guard let input = HomeSetInput(fields) else { return promise.resolve(false) }
        self.localController().setValue(input) { ok in
          if ok { promise.resolve(input.acknowledgment) } else { promise.resolve(false) }
        }
      }
    }.runOnQueue(.main)

    Function("cancel") { (id: String) in
      self.gate.cancel(id, now: ProcessInfo.processInfo.systemUptime)
      DispatchQueue.main.async { [weak self] in self?.controller?.cancel(id) }
    }

    OnDestroy {
      self.gate.shutdown()
      DispatchQueue.main.async {
        self.controller?.stop()
        self.controller = nil
      }
    }
  }

  @MainActor private func localController() -> HomeController {
    if let controller { return controller }
    let value = HomeController(gate: gate)
    controller = value
    return value
  }
}

@MainActor private final class HomeController {
  let inventory = HomeInventory()
  private let gate: HomeCommandGate
  // A previous successful permission request allows restoring the manager on a cold launch.
  // This alone never grants access: the phone and HomeKit check the current grant on every call.
  private let connectedKey = "botkins.home.connected"
  private var permission: ((HomeAuthorization) -> Void)?
  private var permissionId: UUID?
  private struct Command {
    let ticket: HomeCommandGate.Ticket
    /// Runs once HomeKit has loaded, with the ticket still live. Calls `finish` exactly once.
    let step: (HomeController, HomeCommandGate.Ticket) -> Void
    let answer: (Bool) -> Void
    var submitted = false
  }
  private struct Read {
    let id = UUID()
    let input: HomeReadInput
    let answer: ([String: Any]?) -> Void
    var started = false
  }
  private var reads: [Read] = []
  private var command: Command?
  private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }
  private var usable: Bool { HomeInventory.available && UIApplication.shared.isProtectedDataAvailable }
  private var foreground: Bool { UIApplication.shared.applicationState == .active }
  static var restorable: Bool { HomeInventory.available && UserDefaults.standard.bool(forKey: "botkins.home.connected") }

  init(gate: HomeCommandGate) {
    self.gate = gate
    inventory.changed = { [weak self] in self?.advance() }
    NotificationCenter.default.addObserver(self, selector: #selector(locked), name: UIApplication.protectedDataWillBecomeUnavailableNotification, object: nil)
    NotificationCenter.default.addObserver(self, selector: #selector(backgrounded), name: UIApplication.willResignActiveNotification, object: nil)
    if Self.restorable && foreground && usable { inventory.connect() }
  }

  @objc private func locked() { stop() }
  @objc private func backgrounded() {
    for read in reads { endRead(read.id, nil) }
    if let request = command {
      gate.invalidatePending()
      finish(request.ticket, false)
    }
  }

  func request(_ done: @escaping (HomeAuthorization) -> Void) {
    guard usable, UIApplication.shared.applicationState == .active, permission == nil else { return done(.unavailable) }
    let id = UUID()
    permissionId = id
    permission = done
    inventory.connect()
    advance()
    DispatchQueue.main.asyncAfter(deadline: .now() + 60) { [weak self] in
      guard let self, self.permissionId == id else { return }
      self.finishPermission(self.inventory.authorization)
    }
  }

  private func finishPermission(_ state: HomeAuthorization) {
    let done = permission
    permission = nil
    permissionId = nil
    if state == .granted || state == .denied { UserDefaults.standard.set(state == .granted, forKey: connectedKey) }
    done?(state)
  }

  /// v1: an exact name, power or brightness. Unchanged.
  func run(_ input: HomeControlInput, answer: @escaping (Bool) -> Void) {
    begin(input.id, answer: answer) { controller, ticket in
      let operation = input.operation
      guard let target = controller.inventory.match(input), target.accessory.isReachable,
            let endpoint = target.endpoint(for: operation) else { return controller.finish(ticket, false) }
      controller.submit(ticket) {
        endpoint.submit(operation) { [weak controller] written in
          guard let controller, controller.command?.ticket == ticket else { return }
          guard written, controller.usable, controller.inventory.ready else { return controller.finish(ticket, false) }
          endpoint.read { [weak controller] value in controller?.finish(ticket, value == operation) }
        }
      }
    }
  }

  /// v2: one exact characteristic and an allowed action, verified by a fresh read.
  func setValue(_ input: HomeSetInput, answer: @escaping (Bool) -> Void) {
    begin(input.id, answer: answer) { controller, ticket in
      guard let write = HomeCatalog.target(controller.inventory.homes, input), write.accessory.isReachable else { return controller.finish(ticket, false) }
      controller.submit(ticket) {
        write.characteristic.writeValue(write.value) { [weak controller] error in
          DispatchQueue.main.async {
            guard let controller, controller.command?.ticket == ticket else { return }
            guard error == nil, controller.usable, controller.inventory.ready else { return controller.finish(ticket, false) }
            HomeCatalog.verify([write]) { [weak controller] ok in
              guard let controller, controller.command?.ticket == ticket else { return }
              // Accessory replacement or an inventory reload during the read
              // must not attach an old reading to a new target.
              let current = HomeCatalog.target(controller.inventory.homes, input)
              controller.finish(ticket, ok && current?.accessory === write.accessory &&
                                current?.characteristic === write.characteristic && write.accessory.isReachable)
            }
          }
        }
      }
    }
  }

  /// v2: a scene whose every action is a write v2 allows, verified by reading each target back.
  func runScene(_ input: HomeSceneInput, answer: @escaping (Bool) -> Void) {
    begin(input.id, answer: answer) { controller, ticket in
      guard let scene = HomeCatalog.scene(controller.inventory.homes, input) else { return controller.finish(ticket, false) }
      controller.submit(ticket) {
        scene.home.executeActionSet(scene.set) { [weak controller] error in
          DispatchQueue.main.async {
            guard let controller, controller.command?.ticket == ticket else { return }
            guard error == nil, controller.usable, controller.inventory.ready else { return controller.finish(ticket, false) }
            HomeCatalog.verify(scene.checks) { [weak controller] ok in controller?.finish(ticket, ok) }
          }
        }
      }
    }
  }

  /// v2: structure, or live readings. Reads change nothing, so they don't take the one-write gate.
  func snapshot(_ input: HomeReadInput, answer: @escaping ([String: Any]?) -> Void) {
    guard usable, foreground, Self.restorable, reads.count < 4, gate.permitsRead(input.id, now: now) else { return answer(nil) }
    let read = Read(input: input, answer: answer)
    reads.append(read)
    inventory.connect()
    advance()
    DispatchQueue.main.asyncAfter(deadline: .now() + HomeCommandGate.lifetime) { [weak self] in self?.endRead(read.id, nil) }
  }

  private func endRead(_ id: UUID, _ result: [String: Any]?) {
    guard let index = reads.firstIndex(where: { $0.id == id }) else { return }
    let read = reads.remove(at: index)
    read.answer(result != nil && usable && foreground && inventory.ready && gate.permitsRead(read.input.id, now: now) ? result : nil)
  }

  private func begin(_ id: String, answer: @escaping (Bool) -> Void, step: @escaping (HomeController, HomeCommandGate.Ticket) -> Void) {
    guard usable, foreground, command == nil, Self.restorable, let ticket = gate.begin(id, now: now) else { return answer(false) }
    command = Command(ticket: ticket, step: step, answer: answer)
    inventory.connect()
    advance()
    DispatchQueue.main.asyncAfter(deadline: .now() + HomeCommandGate.lifetime) { [weak self] in
      self?.finish(ticket, false)
    }
  }

  private func submit(_ ticket: HomeCommandGate.Ticket, _ action: () -> Void) {
    if !gate.submit(ticket, now: now, action) { finish(ticket, false) }
  }

  private func advance() {
    let access = inventory.authorization
    if access != .undetermined && permission != nil { finishPermission(access) }
    let blocked = !usable || !foreground || access == .denied || access == .unavailable
    for read in reads {
      if blocked || !gate.permitsRead(read.input.id, now: now) { endRead(read.id, nil); continue }
      if read.started { continue }
      guard inventory.ready, let index = reads.firstIndex(where: { $0.id == read.id }) else { continue }
      reads[index].started = true
      HomeCatalog.snapshot(inventory.homes, read.input) { [weak self] result in self?.endRead(read.id, result) }
    }
    guard let request = command else { return }
    let ticket = request.ticket
    if blocked { return finish(ticket, false) }
    guard inventory.ready, !request.submitted else { return }
    command?.submitted = true
    request.step(self, ticket)
  }

  private func finish(_ ticket: HomeCommandGate.Ticket, _ success: Bool) {
    guard let request = command, request.ticket == ticket else { return }
    command = nil
    gate.discard(ticket)
    request.answer(success && usable && foreground && inventory.ready && now < ticket.expires)
  }

  func cancel(_ id: String) {
    for read in reads where read.input.id == id { endRead(read.id, nil) }
    if let request = command, request.ticket.id == id { finish(request.ticket, false) }
  }

  func stop() {
    gate.invalidatePending()
    if let request = command { finish(request.ticket, false) }
    for read in reads { endRead(read.id, nil) }
    if permission != nil { finishPermission(.unavailable) }
  }
}
