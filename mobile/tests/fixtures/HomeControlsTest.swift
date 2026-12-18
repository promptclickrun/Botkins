import Foundation

// Run with HomeControlRules.swift. No Expo, HomeKit, entitlements, or live accessories.
@main struct HomeControlsTest {
  static func main() {
    let base: [String: Any] = ["id": "request", "accessory": "Desk lamp"]
    func input(_ fields: [String: Any]) -> HomeControlInput? {
      HomeControlInput(base.merging(fields) { _, new in new })
    }

    precondition(input(["power": false])?.operation == .power(false))
    precondition(input(["brightness": 0])?.operation == .brightness(0))
    precondition(input(["brightness": 100.0])?.operation == .brightness(100))
    precondition(input([:]) == nil)
    precondition(input(["power": false, "brightness": 0]) == nil)
    precondition(input(["power": 1]) == nil && input(["brightness": true]) == nil)
    precondition(input(["power": NSNull(), "brightness": 50]) == nil)
    precondition(input(["accessory": "  ", "power": true]) == nil)
    for invalid in [-1, 0.5, 100.1, Double.nan, Double.infinity] {
      precondition(input(["brightness": invalid]) == nil)
    }

    let named = input(["home": "Main", "room": "Study", "power": true])!
    precondition(named.matches(home: "MAIN", room: "study", accessory: "Desk Lamp"))
    precondition(!named.matches(home: "Main", room: "Study", accessory: "Desk"))
    precondition(!named.matches(home: "Main", room: "Study", accessory: "Desk lámp"))
    precondition(!named.matches(home: "Main", room: "Study", accessory: "Desk lamp "))
    precondition(!named.matches(home: "Main", room: "Office", accessory: "Desk lamp"))
    precondition(HomeControlInput.only(["supported", "unsupported"]) == nil)

    let gate = HomeCommandGate()
    var writes = 0
    gate.cancel("too early", now: 10)
    precondition(gate.begin("too early", now: 11) == nil)
    let cancelled = gate.begin("loading", now: 12)!
    gate.cancel("loading", now: 13)
    precondition(!gate.submit(cancelled, now: 14) { writes += 1 })
    precondition(gate.begin("loading", now: 14) == nil)

    let expired = gate.begin("again", now: 15)!
    precondition(!gate.submit(expired, now: expired.expires) { writes += 1 })
    let fresh = gate.begin("again", now: expired.expires)!
    precondition(!gate.submit(expired, now: expired.expires + 1) { writes += 1 })
    gate.discard(expired)
    gate.cancel("unrelated", now: expired.expires + 1)
    precondition(gate.submit(fresh, now: expired.expires + 1) { writes += 1 })
    precondition(!gate.submit(fresh, now: expired.expires + 2) { writes += 1 })
    precondition(gate.begin("again", now: expired.expires + 2) == nil)

    let backgrounded = gate.begin("backgrounded", now: 50)!
    gate.invalidatePending()
    precondition(!gate.submit(backgrounded, now: 51) { writes += 1 })
    let destroyed = gate.begin("destroyed", now: 52)!
    gate.shutdown()
    precondition(!gate.submit(destroyed, now: 53) { writes += 1 })
    precondition(gate.begin("after destroy", now: 53) == nil)
    precondition(writes == 1)
    print("Home controls: exact inputs, unique matches, cancellation, expiry, and one-shot execution passed")
  }
}
