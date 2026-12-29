import Foundation

// Run with HomeControlRules.swift and HomeCatalogRules.swift. No Expo, HomeKit, entitlements or live
// accessories: every id and value is synthetic.
@main struct HomeCatalogTest {
  static func main() {
    let base: [String: Any] = ["id": "ask", "homeId": "home-1", "accessoryId": "acc-1", "serviceId": "svc-1", "characteristicId": "chr-1"]
    func set(_ fields: [String: Any]) -> HomeSetInput? { HomeSetInput(base.merging(fields) { _, new in new }) }

    // Inputs: exact ids, a known action and a value of the action's kind.
    precondition(set(["action": "power", "value": true])?.value == .bool(true))
    precondition(set(["action": "lock", "value": false]) == nil, "locks are never written")
    precondition(HomeSetAction.allCases.map(\.rawValue) == ["power", "brightness", "position", "speed", "hue", "saturation", "targetTemperature"])
    let receipt = set(["action": "power", "value": false, "debug": "ignore"])!.acknowledgment
    for (field, value) in base { precondition(receipt[field] as? String == value as? String) }
    precondition(receipt["verified"] as? Bool == true && receipt["debug"] == nil)
    precondition(receipt["action"] as? String == "power" && HomeValue(receipt["value"]) == .bool(false))
    let numeric = set(["action": "targetTemperature", "value": 21.5])!.acknowledgment
    precondition(HomeValue(numeric["value"]) == .number(21.5))
    let gate = HomeCommandGate()
    precondition(gate.permitsRead("read", now: 0))
    gate.cancel("read", now: 1)
    precondition(!gate.permitsRead("read", now: 2), "a cancelled ask cannot start a late inventory read")
    precondition(gate.permitsRead("another", now: 3))
    gate.shutdown()
    precondition(!gate.permitsRead("another", now: 4))
    precondition(set(["action": "brightness", "value": 40])?.value == .number(40))
    precondition(set(["action": "power", "value": 1]) == nil)
    precondition(set(["action": "brightness", "value": true]) == nil)
    precondition(set(["action": "pair", "value": 1]) == nil)
    precondition(set(["action": "hue", "value": Double.nan]) == nil)
    precondition(set(["action": "power", "value": true, "homeId": "Lake House"]) == nil)
    precondition(set(["action": "power", "value": true, "serviceId": NSNull()]) == nil)
    precondition(HomeSceneInput(["id": "ask", "homeId": "home-1", "sceneId": "scene-1"]) != nil)
    precondition(HomeSceneInput(["id": "ask", "homeId": "home-1"]) == nil)
    let read = HomeReadInput(["id": "ask", "homeId": "home-1", "offset": 2, "limit": 10, "live": true])!
    precondition(read.offset == 2 && read.limit == 10 && read.live && read.roomId == nil)
    precondition(HomeReadInput(["id": "ask", "limit": 51, "live": false]) == nil)
    precondition(HomeReadInput(["id": "ask", "offset": -1, "live": false]) == nil)
    precondition(HomeReadInput(["id": "ask", "offset": 1.5, "live": false]) == nil)
    precondition(HomeReadInput(["id": "ask"])?.limit == 50)

    // Encoding against the action and the characteristic's own format and range.
    let pct = HomeRange(min: 0, max: 100, step: 1)
    precondition(HomeRules.encode(.bool(true), for: .power, format: .bool, range: nil) == NSNumber(value: true))
    precondition(HomeRules.encode(.bool(true), for: .power, format: .int, range: HomeRange(min: 0, max: 1, step: 1)) == 1, "Active is 1 or 0")
    precondition(HomeRules.encode(.number(42), for: .brightness, format: .int, range: pct) == 42)
    precondition(HomeRules.encode(.number(42.5), for: .brightness, format: .int, range: pct) == nil)
    precondition(HomeRules.encode(.number(101), for: .brightness, format: .int, range: pct) == nil)
    precondition(HomeRules.encode(.number(30), for: .position, format: .int, range: HomeRange(min: 0, max: 20, step: 1)) == nil, "the device's range wins")
    precondition(HomeRules.encode(.number(21.5), for: .targetTemperature, format: .float, range: HomeRange(min: 10, max: 38, step: 0.1)) == 21.5)
    precondition(HomeRules.encode(.number(21.55), for: .targetTemperature, format: .float, range: HomeRange(min: 10, max: 38, step: 0.1)) == nil, "off the step grid")
    precondition(HomeRules.encode(.number(50), for: .targetTemperature, format: .float, range: HomeRange(min: 10, max: 38, step: 0.1)) == nil)
    precondition(HomeRules.encode(.number(20), for: .targetTemperature, format: .float, range: nil) == nil, "no range, no thermostat write")
    precondition(HomeRules.encode(.number(361), for: .hue, format: .float, range: nil) == nil)
    precondition(HomeRules.encode(.number(359.5), for: .hue, format: .float, range: HomeRange(min: 0, max: 360, step: nil)) == 359.5)
    precondition(HomeRules.encode(.number(1), for: .power, format: .bool, range: nil) == nil)
    precondition(HomeRules.encode(.bool(true), for: .speed, format: .float, range: pct) == nil)

    // Readback: the value the device reports, not the write's own completion.
    precondition(HomeRules.applied(NSNumber(value: true), expected: NSNumber(value: true), format: .bool, step: nil))
    precondition(!HomeRules.applied(NSNumber(value: false), expected: NSNumber(value: true), format: .bool, step: nil))
    precondition(HomeRules.applied(NSNumber(value: 1), expected: 1, format: .int, step: 1))
    precondition(!HomeRules.applied(NSNumber(value: 41), expected: 42, format: .int, step: 1))
    precondition(HomeRules.applied(NSNumber(value: 21.50000001), expected: 21.5, format: .float, step: 0.1))
    precondition(!HomeRules.applied(NSNumber(value: 21.6), expected: 21.5, format: .float, step: 0.1))
    precondition(!HomeRules.applied(nil, expected: 1, format: .int, step: 1))
    precondition(!HomeRules.applied("1", expected: 1, format: .int, step: 1))

    // Readings are scalars of the declared format only.
    precondition(HomeRules.scalar(NSNumber(value: true), format: .bool) as? Bool == true)
    precondition(HomeRules.scalar(NSNumber(value: 21.5), format: .float) as? Double == 21.5)
    precondition(HomeRules.scalar(NSNumber(value: Double.infinity), format: .float) == nil)
    precondition(HomeRules.scalar("secret", format: .float) == nil)
    precondition(HomeRules.scalar(nil, format: .int) == nil)

    // Errors are fixed words. Native text never crosses.
    precondition(HomeRules.error(code: 4) == "unreachable" && HomeRules.error(code: 9) == "unreachable" && HomeRules.error(code: 54) == "unreachable")
    precondition(HomeRules.error(code: 8) == "timeout")
    precondition(HomeRules.error(code: 47) == "unavailable" && HomeRules.error(code: 82) == "unavailable")
    precondition(HomeRules.error(code: 12345) == "failed" && HomeRules.error(code: nil) == "failed")

    // Names are display text: no controls or bidi overrides, bounded, never empty.
    precondition(HomeRules.clean("  Den\u{202E} lamp\n") == "Den lamp")
    precondition(HomeRules.clean(String(repeating: "a", count: 400))?.count == 256)
    precondition(HomeRules.clean(" \u{0007} ") == nil)
    precondition(HomeRules.isId("8C1E6F4A-0B65-4B71-9E2D-0D6E3C4B2A11") && !HomeRules.isId("a b") && !HomeRules.isId(""))

    // Scenes run only when every step is a plain write to a non-sensitive, non-authorized characteristic.
    precondition(HomeRules.sceneSafe([.write(sensitive: false, authorization: false), .write(sensitive: false, authorization: false)]))
    precondition(!HomeRules.sceneSafe([.write(sensitive: false, authorization: false), .write(sensitive: true, authorization: false)]), "a scene that unlocks a door")
    precondition(!HomeRules.sceneSafe([.write(sensitive: false, authorization: true)]))
    precondition(!HomeRules.sceneSafe([.other]), "shortcuts and other action kinds are unknown")
    precondition(!HomeRules.sceneSafe([]))
    precondition(HomeRules.sceneValue(NSNumber(value: 1), for: .power, format: .int, range: nil) == 1)
    precondition(HomeRules.sceneValue(NSNumber(value: 2), for: .power, format: .int, range: nil) == nil)
    precondition(HomeRules.sceneValue(NSNumber(value: 102), for: .brightness, format: .int, range: pct) == nil)
    precondition(HomeRules.sceneValue(NSNumber(value: 21), for: .targetTemperature, format: .float, range: nil) == nil)

    // Pages over accessories.
    precondition(HomeRules.page(total: 7, offset: 0, limit: 3) == HomePage(start: 0, end: 3, next: 3))
    precondition(HomeRules.page(total: 7, offset: 6, limit: 3) == HomePage(start: 6, end: 7, next: nil))
    precondition(HomeRules.page(total: 7, offset: 9, limit: 3) == HomePage(start: 7, end: 7, next: nil))
    precondition(HomeRules.ordered(["Lake", "Den", "Lamp", "b"], ["lake", "den", "lamp", "a"]) == false, "ids break ties between duplicate names")
    precondition(HomeRules.ordered(["Lake", "Den", "Lamp", "z"], ["Lake", "Office", "Lamp", "a"]))
    print("ok")
  }
}
