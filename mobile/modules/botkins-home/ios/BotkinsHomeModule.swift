import ExpoModulesCore
import UIKit

/// Device Access owns the grant. Never present a second approval or a device picker here.
/// Commands are resolved entirely on the phone. No names, identifiers or values leave HomeKit.
public final class BotkinsHomeModule: Module {
  private let gate = HomeCommandGate()
  @MainActor private var controller: HomeController?

  public func definition() -> ModuleDefinition {
    Name("BotkinsHome")
    // A cold start restores the manager only after an earlier grant. That never prompts, and HomeKit
    // reports the real current authorization once it has loaded.
    AsyncFunction("status") { () -> String in
      MainActor.assumeIsolated {
        if self.controller == nil && HomeController.restorable { _ = self.localController() }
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
    /// v2 runs only while Botkins is in front. v1 control keeps its original rules.
    let foregroundOnly: Bool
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
    if Self.restorable { inventory.connect() }
  }

  @objc private func locked() { stop() }
  @objc private func backgrounded() {
    for read in reads { endRead(read.id, nil) }
    if let request = command, request.foregroundOnly {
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
    begin(input.id, foregroundOnly: false, answer: answer) { controller, ticket in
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
    begin(input.id, foregroundOnly: true, answer: answer) { controller, ticket in
      guard let write = HomeCatalog.target(controller.inventory.homes, input), write.accessory.isReachable else { return controller.finish(ticket, false) }
      controller.submit(ticket) {
        write.characteristic.writeValue(write.value) { error in
          DispatchQueue.main.async { [weak controller] in
            guard let controller, controller.command?.ticket == ticket else { return }
            guard error == nil, controller.usable, controller.inventory.ready else { return controller.finish(ticket, false) }
            HomeCatalog.verify([write]) { [weak controller] ok in controller?.finish(ticket, ok) }
          }
        }
      }
    }
  }

  /// v2: a scene whose every action is a write v2 allows, verified by reading each target back.
  func runScene(_ input: HomeSceneInput, answer: @escaping (Bool) -> Void) {
    begin(input.id, foregroundOnly: true, answer: answer) { controller, ticket in
      guard let scene = HomeCatalog.scene(controller.inventory.homes, input) else { return controller.finish(ticket, false) }
      controller.submit(ticket) {
        scene.home.executeActionSet(scene.set) { error in
          DispatchQueue.main.async { [weak controller] in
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
    guard usable, foreground, Self.restorable, reads.count < 4 else { return answer(nil) }
    let read = Read(input: input, answer: answer)
    reads.append(read)
    inventory.connect()
    advance()
    DispatchQueue.main.asyncAfter(deadline: .now() + HomeCommandGate.lifetime) { [weak self] in self?.endRead(read.id, nil) }
  }

  private func endRead(_ id: UUID, _ result: [String: Any]?) {
    guard let index = reads.firstIndex(where: { $0.id == id }) else { return }
    let read = reads.remove(at: index)
    read.answer(result != nil && usable && foreground && inventory.ready ? result : nil)
  }

  private func begin(_ id: String, foregroundOnly: Bool, answer: @escaping (Bool) -> Void, step: @escaping (HomeController, HomeCommandGate.Ticket) -> Void) {
    guard usable, foreground || !foregroundOnly, command == nil, Self.restorable, let ticket = gate.begin(id, now: now) else { return answer(false) }
    command = Command(ticket: ticket, step: step, answer: answer, foregroundOnly: foregroundOnly)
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
    let blocked = !usable || access == .denied || access == .unavailable
    for read in reads where !read.started {
      if blocked { endRead(read.id, nil); continue }
      guard inventory.ready, let index = reads.firstIndex(where: { $0.id == read.id }) else { continue }
      reads[index].started = true
      HomeCatalog.snapshot(inventory.homes, read.input) { [weak self] result in self?.endRead(read.id, result) }
    }
    guard let request = command else { return }
    let ticket = request.ticket
    if blocked || (request.foregroundOnly && !foreground) { return finish(ticket, false) }
    guard inventory.ready, !request.submitted else { return }
    command?.submitted = true
    request.step(self, ticket)
  }

  private func finish(_ ticket: HomeCommandGate.Ticket, _ success: Bool) {
    guard let request = command, request.ticket == ticket else { return }
    command = nil
    gate.discard(ticket)
    request.answer(success && usable && (foreground || !request.foregroundOnly) && inventory.ready && now < ticket.expires)
  }

  func cancel(_ id: String) {
    if let request = command, request.ticket.id == id { finish(request.ticket, false) }
  }

  func stop() {
    gate.invalidatePending()
    if let request = command { finish(request.ticket, false) }
    for read in reads { endRead(read.id, nil) }
    if permission != nil { finishPermission(.unavailable) }
  }
}
