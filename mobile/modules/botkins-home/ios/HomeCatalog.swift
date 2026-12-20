import HomeKit
import Foundation

/// Apple Home v2 against real HomeKit objects, by the plain rules in HomeCatalogRules.swift.
/// Cameras, microphones, accessory information, pairing and setup never appear here, and nothing that
/// needs authorization data, is hidden, or carries data, TLV8, array, dictionary or string values.
@MainActor
enum HomeCatalog {
  private static let hiddenServices: Set<String> = [
    HMServiceTypeAccessoryInformation, HMServiceTypeCameraRTPStreamManagement, HMServiceTypeCameraControl,
    HMServiceTypeMicrophone, HMServiceTypeSpeaker, HMServiceTypeLabel, HMServiceTypeWiFiRouter, HMServiceTypeWiFiSatellite,
  ]
  /// Never written, directly or by a scene: what secures or opens the home.
  private static let sensitiveServices: Set<String> = [
    HMServiceTypeLockMechanism, HMServiceTypeLockManagement, HMServiceTypeSecuritySystem,
    HMServiceTypeDoor, HMServiceTypeGarageDoorOpener, HMServiceTypeWindow,
  ]
  private static let fans: Set<String> = [HMServiceTypeFan, HMServiceTypeVentilationFan, HMServiceTypeAirPurifier]
  private static let activePower: Set<String> = fans.union([HMServiceTypeHeaterCooler, HMServiceTypeHumidifierDehumidifier])
  /// Power State is written only on these. An unknown service's power is read only.
  private static let powerState: Set<String> = [HMServiceTypeLightbulb, HMServiceTypeOutlet, HMServiceTypeSwitch, HMServiceTypeFan]

  private static let serviceNames: [String: String] = [
    HMServiceTypeLightbulb: "lightbulb", HMServiceTypeFan: "fan", HMServiceTypeVentilationFan: "ventilationFan",
    HMServiceTypeOutlet: "outlet", HMServiceTypeSwitch: "switch", HMServiceTypeThermostat: "thermostat",
    HMServiceTypeHeaterCooler: "heaterCooler", HMServiceTypeHumidifierDehumidifier: "humidifierDehumidifier",
    HMServiceTypeAirPurifier: "airPurifier", HMServiceTypeWindowCovering: "windowCovering", HMServiceTypeWindow: "window",
    HMServiceTypeDoor: "door", HMServiceTypeGarageDoorOpener: "garageDoorOpener", HMServiceTypeLockMechanism: "lockMechanism",
    HMServiceTypeLockManagement: "lockManagement", HMServiceTypeSecuritySystem: "securitySystem",
    HMServiceTypeTemperatureSensor: "temperatureSensor", HMServiceTypeHumiditySensor: "humiditySensor",
    HMServiceTypeLightSensor: "lightSensor", HMServiceTypeMotionSensor: "motionSensor", HMServiceTypeOccupancySensor: "occupancySensor",
    HMServiceTypeContactSensor: "contactSensor", HMServiceTypeLeakSensor: "leakSensor", HMServiceTypeSmokeSensor: "smokeSensor",
    HMServiceTypeCarbonMonoxideSensor: "carbonMonoxideSensor", HMServiceTypeCarbonDioxideSensor: "carbonDioxideSensor",
    HMServiceTypeAirQualitySensor: "airQualitySensor", HMServiceTypeBattery: "battery", HMServiceTypeFilterMaintenance: "filterMaintenance",
    HMServiceTypeValve: "valve", HMServiceTypeFaucet: "faucet", HMServiceTypeIrrigationSystem: "irrigationSystem", HMServiceTypeSlats: "slats",
    HMServiceTypeDoorbell: "doorbell", HMServiceTypeStatelessProgrammableSwitch: "programmableSwitch",
    HMServiceTypeStatefulProgrammableSwitch: "statefulSwitch", HMServiceTypeTelevision: "television", HMServiceTypeInputSource: "inputSource",
  ]
  private static let characteristicNames: [String: String] = [
    HMCharacteristicTypePowerState: "power", HMCharacteristicTypeActive: "active", HMCharacteristicTypeBrightness: "brightness",
    HMCharacteristicTypeHue: "hue", HMCharacteristicTypeSaturation: "saturation", HMCharacteristicTypeColorTemperature: "colorTemperature",
    HMCharacteristicTypeRotationSpeed: "rotationSpeed", HMCharacteristicTypeRotationDirection: "rotationDirection", HMCharacteristicTypeSwingMode: "swingMode",
    HMCharacteristicTypeCurrentPosition: "currentPosition", HMCharacteristicTypeTargetPosition: "targetPosition", HMCharacteristicTypePositionState: "positionState",
    HMCharacteristicTypeCurrentTemperature: "currentTemperature", HMCharacteristicTypeTargetTemperature: "targetTemperature",
    HMCharacteristicTypeCurrentHeatingCooling: "currentHeatingCooling", HMCharacteristicTypeTargetHeatingCooling: "targetHeatingCooling",
    HMCharacteristicTypeTemperatureUnits: "temperatureUnits", HMCharacteristicTypeCoolingThreshold: "coolingThreshold", HMCharacteristicTypeHeatingThreshold: "heatingThreshold",
    HMCharacteristicTypeCurrentHeaterCoolerState: "currentHeaterCoolerState", HMCharacteristicTypeCurrentRelativeHumidity: "currentRelativeHumidity",
    HMCharacteristicTypeTargetRelativeHumidity: "targetRelativeHumidity", HMCharacteristicTypeCurrentLightLevel: "currentLightLevel",
    HMCharacteristicTypeMotionDetected: "motionDetected", HMCharacteristicTypeOccupancyDetected: "occupancyDetected", HMCharacteristicTypeContactState: "contactState",
    HMCharacteristicTypeLeakDetected: "leakDetected", HMCharacteristicTypeSmokeDetected: "smokeDetected", HMCharacteristicTypeCarbonMonoxideDetected: "carbonMonoxideDetected",
    HMCharacteristicTypeCarbonDioxideDetected: "carbonDioxideDetected", HMCharacteristicTypeCarbonDioxideLevel: "carbonDioxideLevel", HMCharacteristicTypeAirQuality: "airQuality",
    HMCharacteristicTypePM2_5Density: "pm25Density", HMCharacteristicTypePM10Density: "pm10Density", HMCharacteristicTypeVolatileOrganicCompoundDensity: "vocDensity",
    HMCharacteristicTypeBatteryLevel: "batteryLevel", HMCharacteristicTypeChargingState: "chargingState", HMCharacteristicTypeStatusLowBattery: "lowBattery",
    HMCharacteristicTypeStatusActive: "statusActive", HMCharacteristicTypeStatusFault: "fault", HMCharacteristicTypeStatusTampered: "tampered",
    HMCharacteristicTypeStatusJammed: "jammed", HMCharacteristicTypeOutletInUse: "outletInUse", HMCharacteristicTypeInUse: "inUse",
    HMCharacteristicTypeCurrentLockMechanismState: "currentLockState", HMCharacteristicTypeTargetLockMechanismState: "targetLockState",
    HMCharacteristicTypeCurrentDoorState: "currentDoorState", HMCharacteristicTypeTargetDoorState: "targetDoorState",
    HMCharacteristicTypeObstructionDetected: "obstructionDetected", HMCharacteristicTypeCurrentSecuritySystemState: "currentSecurityState",
    HMCharacteristicTypeTargetSecuritySystemState: "targetSecurityState", HMCharacteristicTypeCurrentFanState: "currentFanState",
    HMCharacteristicTypeTargetFanState: "targetFanState", HMCharacteristicTypeCurrentAirPurifierState: "currentAirPurifierState",
    HMCharacteristicTypeFilterLifeLevel: "filterLifeLevel", HMCharacteristicTypeFilterChangeIndication: "filterChange",
    HMCharacteristicTypeWaterLevel: "waterLevel", HMCharacteristicTypeOutputState: "outputState", HMCharacteristicTypeInputEvent: "inputEvent",
  ]

  static func format(_ characteristic: HMCharacteristic) -> HomeFormat {
    switch characteristic.metadata?.format ?? "" {
    case HMCharacteristicMetadataFormatBool: return .bool
    case HMCharacteristicMetadataFormatInt, HMCharacteristicMetadataFormatUInt8, HMCharacteristicMetadataFormatUInt16,
         HMCharacteristicMetadataFormatUInt32, HMCharacteristicMetadataFormatUInt64: return .int
    case HMCharacteristicMetadataFormatFloat: return .float
    default: return .other
    }
  }

  static func range(_ characteristic: HMCharacteristic) -> HomeRange {
    let metadata = characteristic.metadata
    return HomeRange(min: metadata?.minimumValue?.doubleValue, max: metadata?.maximumValue?.doubleValue, step: metadata?.stepValue?.doubleValue)
  }

  private static func unit(_ characteristic: HMCharacteristic) -> String? {
    switch characteristic.metadata?.units ?? "" {
    case HMCharacteristicMetadataUnitsCelsius: return "celsius"
    case HMCharacteristicMetadataUnitsFahrenheit: return "fahrenheit"
    case HMCharacteristicMetadataUnitsPercentage: return "percent"
    case HMCharacteristicMetadataUnitsArcDegree: return "arcdegrees"
    case HMCharacteristicMetadataUnitsSeconds: return "seconds"
    case HMCharacteristicMetadataUnitsLux: return "lux"
    case HMCharacteristicMetadataUnitsPartsPerMillion: return "ppm"
    case HMCharacteristicMetadataUnitsMicrogramsPerCubicMeter: return "ugm3"
    default: return nil
    }
  }

  /// The one action v2 may take on this characteristic, or nil. Sensors stay read only.
  static func setAction(_ characteristic: HMCharacteristic, in service: HMService) -> HomeSetAction? {
    let properties = characteristic.properties
    let kind = service.serviceType
    guard properties.contains(HMCharacteristicPropertyReadable), properties.contains(HMCharacteristicPropertyWritable),
          !properties.contains(HMCharacteristicPropertyRequiresAuthorizationData), !properties.contains(HMCharacteristicPropertyHidden),
          !sensitiveServices.contains(kind), !hiddenServices.contains(kind) else { return nil }
    let format = format(characteristic)
    let numeric = format == .int || format == .float
    switch characteristic.characteristicType {
    case HMCharacteristicTypePowerState: return powerState.contains(kind) && format == .bool ? .power : nil
    case HMCharacteristicTypeActive: return activePower.contains(kind) && format == .int ? .power : nil
    case HMCharacteristicTypeBrightness: return kind == HMServiceTypeLightbulb && numeric ? .brightness : nil
    case HMCharacteristicTypeHue: return kind == HMServiceTypeLightbulb && numeric ? .hue : nil
    case HMCharacteristicTypeSaturation: return kind == HMServiceTypeLightbulb && numeric ? .saturation : nil
    case HMCharacteristicTypeTargetPosition: return kind == HMServiceTypeWindowCovering && numeric ? .position : nil
    case HMCharacteristicTypeRotationSpeed: return fans.contains(kind) && numeric ? .speed : nil
    case HMCharacteristicTypeTargetTemperature: return kind == HMServiceTypeThermostat && numeric ? .targetTemperature : nil
    default: return nil
    }
  }

  /// Hidden, authorization-data and non-scalar characteristics are neither listed nor read.
  private static func shown(_ characteristic: HMCharacteristic) -> Bool {
    let properties = characteristic.properties
    return !properties.contains(HMCharacteristicPropertyHidden) && !properties.contains(HMCharacteristicPropertyRequiresAuthorizationData) &&
      format(characteristic) != .other
  }

  private static func shown(_ service: HMService) -> Bool {
    !hiddenServices.contains(service.serviceType) && service.characteristics.contains(where: shown)
  }

  private static func name(_ value: String, _ fallback: String) -> String { HomeRules.clean(value) ?? fallback }
  private static func ref(_ id: UUID) -> String { id.uuidString }

  // MARK: Reading

  enum Reading { case value(Any), error(String) }

  /// Reads every characteristic at once and answers once with what arrived, at most `readSeconds` later.
  /// Touched only on the main queue.
  private final class Batch: @unchecked Sendable {
    var readings: [UUID: Reading] = [:]
    var left: Int
    var done: ((([UUID: Reading]) -> Void))?
    init(_ count: Int, _ done: @escaping ([UUID: Reading]) -> Void) { left = count; self.done = done }
    func settle() { let finish = done; done = nil; finish?(readings) }
  }

  private static func read(_ items: [(HMCharacteristic, HMAccessory)], _ done: @escaping @MainActor ([UUID: Reading]) -> Void) {
    let batch = Batch(items.count) { done($0) }
    if items.isEmpty { return batch.settle() }
    for (characteristic, accessory) in items {
      let id = characteristic.uniqueIdentifier
      guard accessory.isReachable else {
        batch.readings[id] = .error("unreachable")
        batch.left -= 1
        continue
      }
      let format = format(characteristic)
      characteristic.readValue { error in
        DispatchQueue.main.async {
          guard batch.done != nil else { return }
          if let error = error as NSError? {
            batch.readings[id] = .error(HomeRules.error(code: error.domain == HMErrorDomain ? error.code : nil))
          } else if let value = HomeRules.scalar(characteristic.value, format: format) {
            batch.readings[id] = .value(value)
          }
          batch.left -= 1
          if batch.left == 0 { batch.settle() }
        }
      }
    }
    if batch.left == 0 { return batch.settle() }
    DispatchQueue.main.asyncAfter(deadline: .now() + HomeRules.readSeconds) {
      for (characteristic, _) in items where batch.readings[characteristic.uniqueIdentifier] == nil {
        batch.readings[characteristic.uniqueIdentifier] = .error("timeout")
      }
      batch.settle()
    }
  }

  /// Homes, rooms, scenes and one page of accessories, sorted by home, room and name with ids breaking ties.
  static func snapshot(_ allHomes: [HMHome], _ input: HomeReadInput, _ done: @escaping @MainActor ([String: Any]) -> Void) {
    let homes = allHomes.filter { input.homeId == nil || ref($0.uniqueIdentifier) == input.homeId }
      .sorted { HomeRules.ordered([$0.name, ref($0.uniqueIdentifier)], [$1.name, ref($1.uniqueIdentifier)]) }
    typealias Entry = (home: HMHome, room: HMRoom, accessory: HMAccessory, key: [String])
    var entries: [Entry] = []
    for home in homes {
      for accessory in home.accessories {
        let room = accessory.room ?? home.roomForEntireHome()
        guard input.roomId == nil || ref(room.uniqueIdentifier) == input.roomId,
              input.accessoryId == nil || ref(accessory.uniqueIdentifier) == input.accessoryId else { continue }
        entries.append((home, room, accessory, [home.name, room.name, accessory.name, ref(home.uniqueIdentifier), ref(accessory.uniqueIdentifier)]))
      }
    }
    entries.sort { HomeRules.ordered($0.key, $1.key) }
    let page = HomeRules.page(total: entries.count, offset: input.offset, limit: input.limit)
    let shownEntries = Array(entries[page.start..<page.end])
    let items = input.live ? shownEntries.flatMap { entry in
      entry.accessory.services.filter(shown).flatMap { $0.characteristics.filter { shown($0) && $0.properties.contains(HMCharacteristicPropertyReadable) } }
        .map { ($0, entry.accessory) }
    } : []
    let unfiltered = input.roomId == nil && input.accessoryId == nil && page.start == 0

    read(items) { readings in
      let output = homes.compactMap { home -> [String: Any]? in
        let mine = shownEntries.filter { $0.home === home }
        guard !mine.isEmpty || unfiltered else { return nil }
        let rooms = (home.rooms + [home.roomForEntireHome()]).map { ["id": ref($0.uniqueIdentifier), "name": name($0.name, "Room")] }
        let scenes = home.actionSets.filter { $0.actionSetType != HMActionSetTypeTriggerOwned }
          .map { ["id": ref($0.uniqueIdentifier), "name": name($0.name, "Scene")] }
        return ["id": ref(home.uniqueIdentifier), "name": name(home.name, "Home"), "rooms": rooms, "scenes": scenes,
                "accessories": mine.map { describe($0.accessory, room: $0.room, readings: input.live ? readings : nil) }]
      }
      var result: [String: Any] = ["homes": output]
      if let next = page.next { result["nextOffset"] = next }
      done(result)
    }
  }

  private static func describe(_ accessory: HMAccessory, room: HMRoom, readings: [UUID: Reading]?) -> [String: Any] {
    let services = accessory.services.filter(shown).map { service -> [String: Any] in
      let characteristics = service.characteristics.filter(shown).map { characteristic -> [String: Any] in
        let properties = characteristic.properties
        var out: [String: Any] = [
          "id": ref(characteristic.uniqueIdentifier), "type": characteristicNames[characteristic.characteristicType] ?? "other",
          "readable": properties.contains(HMCharacteristicPropertyReadable), "writable": properties.contains(HMCharacteristicPropertyWritable),
        ]
        if let action = setAction(characteristic, in: service) { out["action"] = action.rawValue }
        if let unit = unit(characteristic) { out["unit"] = unit }
        let range = range(characteristic)
        for (key, value) in [("min", range.min), ("max", range.max), ("step", range.step)] {
          if let value, value.isFinite { out[key] = value }
        }
        switch readings?[characteristic.uniqueIdentifier] {
        case .value(let value)?: out["value"] = value
        case .error(let word)?: out["error"] = word
        case nil: break
        }
        return out
      }
      let kind = serviceNames[service.serviceType] ?? "other"
      return ["id": ref(service.uniqueIdentifier), "name": name(service.name, kind), "type": kind, "characteristics": characteristics]
    }
    return ["id": ref(accessory.uniqueIdentifier), "name": name(accessory.name, "Accessory"), "roomId": ref(room.uniqueIdentifier),
            "reachable": accessory.isReachable, "services": services]
  }

  // MARK: Writing

  struct Write {
    let accessory: HMAccessory
    let characteristic: HMCharacteristic
    let value: NSNumber
    let format: HomeFormat
    let step: Double?
  }

  /// The exact characteristic under home > accessory > service, if it takes this action with this value.
  static func target(_ homes: [HMHome], _ input: HomeSetInput) -> Write? {
    guard let home = homes.first(where: { ref($0.uniqueIdentifier) == input.homeId }),
          let accessory = home.accessories.first(where: { ref($0.uniqueIdentifier) == input.accessoryId }),
          let service = accessory.services.first(where: { ref($0.uniqueIdentifier) == input.serviceId }),
          let characteristic = service.characteristics.first(where: { ref($0.uniqueIdentifier) == input.characteristicId }),
          setAction(characteristic, in: service) == input.action else { return nil }
    let format = format(characteristic)
    let range = range(characteristic)
    guard let value = HomeRules.encode(input.value, for: input.action, format: format, range: range) else { return nil }
    return Write(accessory: accessory, characteristic: characteristic, value: value, format: format, step: range.step)
  }

  struct Scene {
    let home: HMHome
    let set: HMActionSet
    let checks: [Write]
  }

  /// A scene that only makes writes `phone_home_set` could make itself, with what each should read back.
  static func scene(_ homes: [HMHome], _ input: HomeSceneInput) -> Scene? {
    guard let home = homes.first(where: { ref($0.uniqueIdentifier) == input.homeId }),
          let set = home.actionSets.first(where: { ref($0.uniqueIdentifier) == input.sceneId && $0.actionSetType != HMActionSetTypeTriggerOwned })
    else { return nil }
    var steps: [HomeSceneStep] = []
    var checks: [Write] = []
    for action in set.actions {
      guard let write = action as? HMCharacteristicWriteAction<NSCopying>, let service = write.characteristic.service,
            let accessory = service.accessory, let expected = write.targetValue as? NSNumber else { steps.append(.other); continue }
      let characteristic = write.characteristic
      let format = format(characteristic)
      let bounds = range(characteristic)
      guard accessory.isReachable, let operation = setAction(characteristic, in: service),
            let target = HomeRules.sceneValue(expected, for: operation, format: format, range: bounds) else { return nil }
      steps.append(.write(sensitive: sensitiveServices.contains(service.serviceType),
                          authorization: characteristic.properties.contains(HMCharacteristicPropertyRequiresAuthorizationData)))
      checks.append(Write(accessory: accessory, characteristic: characteristic, value: target, format: format, step: bounds.step))
    }
    return HomeRules.sceneSafe(steps) ? Scene(home: home, set: set, checks: checks) : nil
  }

  /// Whether every write reads back as intended, from the value each fresh read returned.
  static func verify(_ writes: [Write], _ done: @escaping @MainActor (Bool) -> Void) {
    read(writes.map { ($0.characteristic, $0.accessory) }) { readings in
      done(!writes.isEmpty && writes.allSatisfy { write in
        guard case .value(let value)? = readings[write.characteristic.uniqueIdentifier] else { return false }
        return HomeRules.applied(value, expected: write.value, format: write.format, step: write.step)
      })
    }
  }
}
