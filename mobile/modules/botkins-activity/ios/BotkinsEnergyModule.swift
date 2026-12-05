// MetricKit for Settings › About › Energy readout (src/state/energy.ts).
//
//   setEnabled(on)          subscribes to MXMetricManager (and keeps doing so at each launch) or stops
//   latest() -> json?       the newest daily payload's figures, or null when iOS has sent none yet
//
// iOS sends a payload about once a day, for the day before, and only on a real device. Only plain
// numbers are kept (CPU, GPU, display, network, cellular condition), never the payload as a whole.
import ExpoModulesCore
import Foundation
#if canImport(MetricKit)
import MetricKit
#endif

private let enabledKey = "botkins.energy.enabled"
private let latestKey = "botkins.energy.latest"

#if canImport(MetricKit)
final class EnergyMetricsSubscriber: NSObject, MXMetricManagerSubscriber {
  static let shared = EnergyMetricsSubscriber()
  private var subscribed = false
  private let lock = NSLock()

  func start() {
    lock.lock()
    defer { lock.unlock() }
    guard !subscribed else { return }
    subscribed = true
    MXMetricManager.shared.add(self)
    // A payload iOS already delivered before this launch subscribed.
    if let last = MXMetricManager.shared.pastPayloads.max(by: { $0.timeStampEnd < $1.timeStampEnd }) { keep(last) }
  }

  func stop() {
    lock.lock()
    defer { lock.unlock() }
    guard subscribed else { return }
    subscribed = false
    MXMetricManager.shared.remove(self)
  }

  func didReceive(_ payloads: [MXMetricPayload]) {
    if let last = payloads.max(by: { $0.timeStampEnd < $1.timeStampEnd }) { keep(last) }
  }

  private func keep(_ payload: MXMetricPayload) {
    var out: [String: Any] = [
      "begin": payload.timeStampBegin.timeIntervalSince1970 * 1000,
      "end": payload.timeStampEnd.timeIntervalSince1970 * 1000,
      "appVersion": payload.latestApplicationVersion,
    ]
    if let cpu = payload.cpuMetrics {
      out["cpuSeconds"] = cpu.cumulativeCPUTime.converted(to: .seconds).value
      out["cpuInstructions"] = cpu.cumulativeCPUInstructions.value
    }
    if let gpu = payload.gpuMetrics {
      out["gpuSeconds"] = gpu.cumulativeGPUTime.converted(to: .seconds).value
    }
    if let display = payload.displayMetrics, let luminance = display.averagePixelLuminance {
      out["displayLuminance"] = luminance.averageMeasurement.value
    }
    if let time = payload.applicationTimeMetrics {
      out["foregroundSeconds"] = time.cumulativeForegroundTime.converted(to: .seconds).value
      out["backgroundSeconds"] = time.cumulativeBackgroundTime.converted(to: .seconds).value
    }
    if let network = payload.networkTransferMetrics {
      out["wifiUpBytes"] = network.cumulativeWifiUpload.converted(to: .bytes).value
      out["wifiDownBytes"] = network.cumulativeWifiDownload.converted(to: .bytes).value
      out["cellUpBytes"] = network.cumulativeCellularUpload.converted(to: .bytes).value
      out["cellDownBytes"] = network.cumulativeCellularDownload.converted(to: .bytes).value
    }
    if let cellular = payload.cellularConditionMetrics {
      var bars: [[String: Double]] = []
      for bucket in cellular.histogrammedCellularConditionTime.bucketEnumerator {
        guard let bucket = bucket as? MXHistogramBucket<MXUnitSignalBars> else { continue }
        bars.append(["bars": bucket.bucketStart.value, "count": Double(bucket.bucketCount)])
      }
      out["cellBars"] = bars
    }
    if let data = try? JSONSerialization.data(withJSONObject: out), let json = String(data: data, encoding: .utf8) {
      UserDefaults.standard.set(json, forKey: latestKey)
    }
  }
}
#endif

public final class BotkinsEnergyModule: Module {
  public func definition() -> ModuleDefinition {
    Name("BotkinsEnergy")

    OnCreate {
      // Payloads come at launch: subscribe before JavaScript reads the switch, when it was on.
      #if canImport(MetricKit)
      if UserDefaults.standard.bool(forKey: enabledKey) { EnergyMetricsSubscriber.shared.start() }
      #endif
    }

    Function("available") { () -> Bool in
      #if canImport(MetricKit)
      return true
      #else
      return false
      #endif
    }

    Function("setEnabled") { (on: Bool) in
      UserDefaults.standard.set(on, forKey: enabledKey)
      #if canImport(MetricKit)
      if on {
        EnergyMetricsSubscriber.shared.start()
      } else {
        EnergyMetricsSubscriber.shared.stop()
        UserDefaults.standard.removeObject(forKey: latestKey)
      }
      #endif
    }

    Function("latest") { () -> String? in
      UserDefaults.standard.string(forKey: latestKey)
    }
  }
}
