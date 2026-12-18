import ExpoModulesCore
import UIKit

/// Device Access owns the grant. Never present a second approval or a device picker here.
/// Commands are resolved entirely on the phone. No names, identifiers or values leave HomeKit.
public final class BotkinsHomeModule: Module {
  private let gate = HomeCommandGate()
  @MainActor private var controller: HomeController?

  public func definition() -> ModuleDefinition {
    Name("BotkinsHome")
    AsyncFunction("status") { () -> String in
      MainActor.assumeIsolated {
        (self.controller?.inventory.authorization ?? (HomeInventory.available ? .undetermined : .unavailable)).rawValue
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
    let input: HomeControlInput
    let ticket: HomeCommandGate.Ticket
    let answer: (Bool) -> Void
    var submitted = false
  }
  private var command: Command?
  private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }
  private var usable: Bool { HomeInventory.available && UIApplication.shared.isProtectedDataAvailable }

  init(gate: HomeCommandGate) {
    self.gate = gate
    inventory.changed = { [weak self] in self?.advance() }
    NotificationCenter.default.addObserver(self, selector: #selector(locked), name: UIApplication.protectedDataWillBecomeUnavailableNotification, object: nil)
  }

  @objc private func locked() { stop() }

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

  func run(_ input: HomeControlInput, answer: @escaping (Bool) -> Void) {
    guard usable, command == nil, UserDefaults.standard.bool(forKey: connectedKey),
          let ticket = gate.begin(input.id, now: now) else { return answer(false) }
    command = Command(input: input, ticket: ticket, answer: answer)
    inventory.connect()
    advance()
    DispatchQueue.main.asyncAfter(deadline: .now() + HomeCommandGate.lifetime) { [weak self] in
      self?.finish(ticket, false)
    }
  }

  private func advance() {
    let access = inventory.authorization
    if access != .undetermined && permission != nil { finishPermission(access) }
    guard let request = command else { return }
    let ticket = request.ticket
    guard usable, access != .denied, access != .unavailable else { return finish(ticket, false) }
    guard inventory.ready, !request.submitted else { return }
    let operation = request.input.operation
    guard let target = inventory.match(request.input), target.accessory.isReachable,
          let endpoint = target.endpoint(for: operation) else { return finish(ticket, false) }
    command?.submitted = true
    let sent = gate.submit(ticket, now: now) {
      endpoint.submit(operation) { [weak self] written in
        guard let self, self.command?.ticket == ticket else { return }
        guard written, self.usable, self.inventory.ready else { return self.finish(ticket, false) }
        endpoint.read { [weak self] value in self?.finish(ticket, value == operation) }
      }
    }
    if !sent { finish(ticket, false) }
  }

  private func finish(_ ticket: HomeCommandGate.Ticket, _ success: Bool) {
    guard let request = command, request.ticket == ticket else { return }
    command = nil
    gate.discard(ticket)
    request.answer(success && usable && inventory.ready && now < ticket.expires)
  }

  func cancel(_ id: String) {
    if let request = command, request.ticket.id == id { finish(request.ticket, false) }
  }

  func stop() {
    gate.invalidatePending()
    if let request = command { finish(request.ticket, false) }
    if permission != nil { finishPermission(.unavailable) }
  }
}
