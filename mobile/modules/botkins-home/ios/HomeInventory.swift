import HomeKit
import Foundation

enum HomeAuthorization: String {
  case granted, denied, undetermined, unavailable
}

struct HomeTarget {
  let accessory: HMAccessory
  let power: HomeEndpoint?
  let brightness: HomeEndpoint?

  func endpoint(for operation: HomeOperation) -> HomeEndpoint? {
    switch operation {
    case .power: return power
    case .brightness: return brightness
    }
  }

}

struct HomeEndpoint {
  let characteristic: HMCharacteristic
  let format: Format

  enum Format: Equatable { case power, active, brightness }

  @MainActor
  func read(_ finish: @escaping @MainActor (HomeOperation?) -> Void) {
    characteristic.readValue { [characteristic, format] error in
      let read = error == nil
      DispatchQueue.main.async {
        guard read, let number = characteristic.value as? NSNumber else { return finish(nil) }
        if format == .brightness {
          finish(HomeOperation.percent(number.doubleValue).map(HomeOperation.brightness))
        } else {
          finish((number.doubleValue == 0 || number.doubleValue == 1) ? .power(number.boolValue) : nil)
        }
      }
    }
  }

  @MainActor
  func submit(_ operation: HomeOperation, _ finish: @escaping @MainActor (Bool) -> Void) {
    let value: NSNumber
    switch operation {
    case .power(let on): value = format == .active ? NSNumber(value: on ? 1 : 0) : NSNumber(value: on)
    case .brightness(let percent): value = NSNumber(value: percent)
    }
    characteristic.writeValue(value) { error in
      let written = error == nil
      DispatchQueue.main.async { finish(written) }
    }
  }
}

@MainActor
final class HomeInventory: NSObject, HMHomeManagerDelegate {
  private var manager: HMHomeManager?
  private var loaded = false
  var changed: (() -> Void)?

  static var available: Bool {
    guard let usage = Bundle.main.object(forInfoDictionaryKey: "NSHomeKitUsageDescription") as? String else { return false }
    return !usage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var authorization: HomeAuthorization {
    guard Self.available else { return .unavailable }
    guard let manager else { return .undetermined }
    let status = manager.authorizationStatus
    if status.contains(.restricted) { return .denied }
    if status.contains(.authorized) { return .granted }
    return status.contains(.determined) ? .denied : .undetermined
  }

  var ready: Bool { authorization == .granted && loaded }
  var homes: [HMHome] { ready ? manager?.homes ?? [] : [] }

  func connect() {
    guard manager == nil, Self.available else { return }
    let manager = HMHomeManager()
    self.manager = manager
    manager.delegate = self
  }

  nonisolated func homeManagerDidUpdateHomes(_ manager: HMHomeManager) {
    onMain { inventory in
      guard inventory.manager != nil else { return }
      inventory.loaded = true
      inventory.changed?()
    }
  }

  nonisolated func homeManager(_ manager: HMHomeManager, didUpdate status: HMHomeManagerAuthorizationStatus) {
    onMain { $0.changed?() }
  }

  nonisolated private func onMain(_ action: @escaping @MainActor (HomeInventory) -> Void) {
    if Thread.isMainThread { MainActor.assumeIsolated { action(self) } }
    else { DispatchQueue.main.async { [weak self] in if let self { action(self) } } }
  }

  func room(for accessory: HMAccessory, in home: HMHome) -> HMRoom {
    accessory.room ?? home.roomForEntireHome()
  }

  func match(_ input: HomeControlInput) -> HomeTarget? {
    let matches = homes.flatMap { home in
      home.accessories.filter { accessory in
        let room = self.room(for: accessory, in: home)
        return input.matches(home: home.name, room: room.name, accessory: accessory.name)
      }
    }
    // Count even unsupported accessories before deciding whether a name is unique.
    guard let accessory = HomeControlInput.only(matches),
          let target = HomeControlInput.only(targets(for: accessory)),
          target.endpoint(for: input.operation) != nil else { return nil }
    return target
  }

  private func targets(for accessory: HMAccessory) -> [HomeTarget] {
    accessory.services.compactMap { service in
      let family: (kind: String, isFan: Bool, dims: Bool)
      switch (accessory.category.categoryType, service.serviceType) {
      case (HMAccessoryCategoryTypeLightbulb, HMServiceTypeLightbulb): family = ("Light", false, true)
      case (HMAccessoryCategoryTypeFan, HMServiceTypeFan),
           (HMAccessoryCategoryTypeFan, HMServiceTypeVentilationFan): family = ("Fan", true, false)
      case (HMAccessoryCategoryTypeOutlet, HMServiceTypeOutlet): family = ("Outlet", false, false)
      case (HMAccessoryCategoryTypeSwitch, HMServiceTypeSwitch): family = ("Switch", false, false)
      default: return nil
      }

      func endpoint(_ type: String, _ format: HomeEndpoint.Format) -> HomeEndpoint? {
        let candidates = service.characteristics.filter { $0.characteristicType == type }
        guard let characteristic = HomeControlInput.only(candidates),
              characteristic.properties.contains(HMCharacteristicPropertyReadable),
              characteristic.properties.contains(HMCharacteristicPropertyWritable) else { return nil }
        return HomeEndpoint(characteristic: characteristic, format: format)
      }

      let power = endpoint(HMCharacteristicTypePowerState, .power) ?? (family.isFan ? endpoint(HMCharacteristicTypeActive, .active) : nil)
      let brightness = family.dims ? endpoint(HMCharacteristicTypeBrightness, .brightness) : nil
      guard power != nil || brightness != nil else { return nil }
      return HomeTarget(accessory: accessory, power: power, brightness: brightness)
    }
  }
}
