// Copyright (c) 2026 Hermes Gadget SDK contributors
// SPDX-License-Identifier: MIT
// Adapted from Hermes Gadget firmware/drivers/battery_curve.hpp (percent_on_curve, BatteryPercent, and
// the StopWatch's measured discharge and charge curves) and firmware/drivers/stopwatch.cpp
// (StopWatchControl::read: the M5PM1 readings and their thresholds).
//
// The StopWatch's battery as the quick controls show it (botkins::BatteryGauge), from three M5PM1
// readings taken every few seconds. No ESP-IDF here: the computer build checks it
// (firmware/host/battery_test.cpp, tests/battery.test.mjs).
//
// What is measured and what is estimated:
// - The cell's and VIN's voltages are the M5PM1's own measurements, in millivolts (M5Stack's M5PM1
//   library, src/M5PM1.h: VBAT_L/H at 0x22, VIN_L/H at 0x24; M5PM1::readVbat and readVin read each as
//   one 16-bit little-endian value). The header calls the high byte "high 4 bits", but a unit reads
//   5082 mV for VIN, which 12 bits cannot hold.
// - Charging is the charger's own signal: its CHG_STAT line, on the M5PM1's GPIO2 (GPIO_IN 0x12, bit 2),
//   low while charge current flows (the StopWatch's schematic, as the Hermes firmware's hardware notes
//   have it). It is shown only with VIN present and the line low. The charger has no "done" signal and
//   rests now and then below a full cell; that is not shown as charging.
// - The percent is an estimate: the cell's voltage (median of about a minute's readings) on a curve
//   measured on one StopWatch's 450 mAh cell, never rising on battery, never falling while charging.
#pragma once
#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <optional>

#include "botkins/draw.hpp"

namespace stopwatch {
namespace battery {

// M5PM1 registers (M5Stack's M5PM1 library, src/M5PM1.h).
constexpr uint8_t kGpioInReg = 0x12;  // M5PM1_REG_GPIO_IN: [4:0] input level, one bit per pin
constexpr uint8_t kCellReg = 0x22;    // M5PM1_REG_VBAT_L, then VBAT_H
constexpr uint8_t kVinReg = 0x24;     // M5PM1_REG_VIN_L, then VIN_H
constexpr uint8_t kChargeStatus = 1 << 2;  // GPIO2: CHG_STAT, low while charge current flows

// A reading outside a single Li-ion cell's range means there is no cell to measure.
constexpr uint16_t kMinCellMv = 2600, kMaxCellMv = 4450;
// The lowest the cell read on USB with the charger resting was 4094 mV.
constexpr uint16_t kFullMv = 4050;
constexpr uint16_t kVinPresentMv = 4000;
// I2C reads that may fail in a row before the gauge says "Unknown".
constexpr int kFailuresToUnknown = 3;

/** Two register bytes, low first: millivolts. */
inline uint16_t millivolts(const uint8_t* raw) { return static_cast<uint16_t>(raw[0] | (raw[1] << 8)); }

struct Sample {
  uint16_t cell_mv = 0;
  uint16_t vin_mv = 0;
  uint8_t gpio_in = 0;
};

struct CurvePoint {
  uint16_t mv;
  uint8_t percent;
};
// Points ordered from full to empty. Linear between points; above the first its percent, below the last its percent.
struct Curve {
  const CurvePoint* points = nullptr;
  size_t size = 0;
};

inline uint8_t percent_on_curve(Curve curve, uint16_t mv) {
  const CurvePoint* c = curve.points;
  const size_t n = curve.size;
  if (mv >= c[0].mv) return c[0].percent;
  if (mv <= c[n - 1].mv) return c[n - 1].percent;
  for (size_t i = 1; i < n; ++i) {
    const CurvePoint hi = c[i - 1], lo = c[i];
    if (mv >= lo.mv) {
      const uint32_t span = hi.mv - lo.mv, into = mv - lo.mv;
      return static_cast<uint8_t>(lo.percent + ((hi.percent - lo.percent) * into + span / 2) / span);
    }
  }
  return c[n - 1].percent;
}

// The StopWatch's 450 mAh cell: one full discharge, 6 h 25 min from unplugging at full to the device
// switching off at 3000 mV, on Wi-Fi with light use. Percent = share of the time left until shutdown;
// voltage = median of the 11 readings (30 s apart) around that time, read by the M5PM1.
inline constexpr CurvePoint kDischargePoints[] = {
    {4138, 100}, {4076, 95}, {4018, 90}, {3910, 80}, {3814, 70}, {3724, 60}, {3652, 50}, {3610, 40},
    {3574, 30},  {3518, 20}, {3476, 15}, {3436, 10}, {3366, 5},  {3208, 2},  {3072, 0},
};
// The same cell charging from empty on USB: 2 h 37 min from plugging in at 3146 mV to the charger first
// resting. Percent = share of that time; voltage = median of the readings within a minute of it, under
// charge current. Tops out at 99 until the charger rests.
inline constexpr CurvePoint kChargePoints[] = {
    {4162, 99}, {4148, 98}, {4100, 94}, {4057, 90}, {4020, 86}, {3978, 82}, {3942, 78}, {3902, 74}, {3868, 70},
    {3836, 66}, {3806, 62}, {3774, 58}, {3748, 54}, {3728, 50}, {3712, 46}, {3698, 42}, {3686, 38}, {3672, 34},
    {3658, 30}, {3641, 26}, {3620, 22}, {3589, 18}, {3554, 14}, {3528, 10}, {3493, 6},  {3432, 4},  {3328, 2},
    {3146, 0},
};
inline constexpr Curve kDischarge{kDischargePoints, sizeof kDischargePoints / sizeof kDischargePoints[0]};
inline constexpr Curve kCharge{kChargePoints, sizeof kChargePoints / sizeof kChargePoints[0]};

/**
 * The percent from readings every few seconds, with the median of the last kWindow voltages on the
 * curve for the direction of flow: on battery the discharge curve, never rising; charging the charge
 * curve, never falling, at most 99, from no lower than battery showed before; done, 100.
 */
class Percent {
 public:
  static constexpr size_t kWindow = 12;
  enum class Charge { Discharging, Charging, Done };

  uint8_t update(uint16_t mv, Charge charge) {
    if (charge == Charge::Done) {
      flow_ = Flow::Full;
      shown_ = 100;
      return 100;
    }
    const Flow flow = charge == Charge::Charging ? Flow::In : Flow::Out;
    if (flow != flow_) {
      // Plugging in keeps what battery showed as a floor, and a top-up after done keeps 100; unplugging starts afresh.
      if (!(flow == Flow::In && (flow_ == Flow::Out || flow_ == Flow::Full))) shown_.reset();
      flow_ = flow;
      count_ = 0;
    }
    window_[next_] = mv;
    next_ = (next_ + 1) % kWindow;
    if (count_ < kWindow) ++count_;
    std::array<uint16_t, kWindow> sorted{};
    for (size_t i = 0; i < count_; ++i) sorted[i] = window_[(next_ + kWindow - count_ + i) % kWindow];
    std::sort(sorted.begin(), sorted.begin() + count_);
    const uint16_t median = sorted[count_ / 2];
    const uint8_t now = percent_on_curve(flow == Flow::In ? kCharge : kDischarge, median);
    shown_ = !shown_ ? now : flow == Flow::In ? std::max(*shown_, now) : std::min(*shown_, now);
    return *shown_;
  }
  void reset() { *this = Percent(); }

 private:
  enum class Flow { None, Out, In, Full };
  std::array<uint16_t, kWindow> window_{};
  size_t next_ = 0, count_ = 0;
  Flow flow_ = Flow::None;
  std::optional<uint8_t> shown_;
};

/** The gauge from each reading (update) or failed read (failed). */
class Meter {
 public:
  Meter() { gauge_.shown = true; }

  botkins::BatteryGauge update(const Sample& s) {
    failures_ = 0;
    const bool usb = s.vin_mv > kVinPresentMv;
    if (s.cell_mv < kMinCellMv || s.cell_mv > kMaxCellMv) {
      percent_.reset();
      gauge_.known = gauge_.charging = false;
      gauge_.percent = 0;
      return gauge_;
    }
    // Shown as charging only on the charger's own word: VIN there and CHG_STAT low.
    const bool current = usb && !(s.gpio_in & kChargeStatus);
    // For the estimate, as the curves were measured: on USB, a rest below a full cell is a pause in the
    // charge (the charge curve still applies); a rest at a full cell is done.
    using Charge = Percent::Charge;
    const Charge charge = !usb ? Charge::Discharging : !current && s.cell_mv >= kFullMv ? Charge::Done : Charge::Charging;
    gauge_.percent = percent_.update(s.cell_mv, charge);
    gauge_.known = true;
    gauge_.charging = current;
    return gauge_;
  }

  botkins::BatteryGauge failed() {
    if (++failures_ >= kFailuresToUnknown) {
      failures_ = kFailuresToUnknown;
      percent_.reset();
      gauge_.known = gauge_.charging = false;
      gauge_.percent = 0;
    }
    return gauge_;
  }

  botkins::BatteryGauge gauge() const { return gauge_; }

 private:
  botkins::BatteryGauge gauge_;
  Percent percent_;
  int failures_ = 0;
};

/** The gauge in one word, for an atomic shared between the key task and the draw task. */
inline uint32_t pack(const botkins::BatteryGauge& g) {
  const uint32_t percent = (uint32_t)std::max(0, std::min(100, g.percent));
  return (g.shown ? 1u : 0u) | (g.known ? 2u : 0u) | (g.charging ? 4u : 0u) | percent << 3;
}
inline botkins::BatteryGauge unpack(uint32_t v) {
  botkins::BatteryGauge g;
  g.shown = v & 1, g.known = v & 2, g.charging = v & 4;
  g.percent = (int)(v >> 3) & 0x7F;
  return g;
}

}  // namespace battery
}  // namespace stopwatch
