// The StopWatch's battery gauge (esp32/boards/m5stack-stopwatch/battery.hpp), on this computer: what
// three M5PM1 readings mean for the quick controls. Prints "battery checks ok", or each check that
// failed and exits 1. Run by tests/battery.test.mjs.
#include <cstdio>
#include <string>

#include "battery.hpp"

namespace {
int failed = 0;
void check(bool ok, const std::string& what) {
  if (!ok) {
    std::printf("FAILED: %s\n", what.c_str());
    failed++;
  }
}

using stopwatch::battery::Meter;
using stopwatch::battery::Sample;
constexpr uint8_t kPinHigh = stopwatch::battery::kChargeStatus;  // CHG_STAT high: no charge current
constexpr uint8_t kPinLow = 0;                                    // CHG_STAT low: charge current flows
constexpr uint16_t kUsb = 5082, kNoUsb = 0;

std::string show(const botkins::BatteryGauge& g) {
  return std::string("{shown ") + (g.shown ? "1" : "0") + ", known " + (g.known ? "1" : "0") + ", percent " + std::to_string(g.percent) +
         ", charging " + (g.charging ? "1" : "0") + "}";
}
}  // namespace

int main() {
  // The M5PM1's voltages are 16-bit little-endian millivolts (M5PM1::readVbat reads VBAT_L/H with _readReg16).
  {
    const uint8_t cell[] = {0x4E, 0x10}, vin[] = {0xDA, 0x13};
    check(stopwatch::battery::millivolts(cell) == 4174, "0x104E is 4174 mV");
    check(stopwatch::battery::millivolts(vin) == 5082, "0x13DA is 5082 mV (more than 12 bits hold)");
  }

  // No reading yet: shown (the board has a battery) but unknown, never charging.
  {
    Meter m;
    const auto g = m.gauge();
    check(g.shown && !g.known && !g.charging, "before a reading: unknown " + show(g));
  }

  // A cell reading out of a Li-ion cell's range is no battery: unknown, even with USB and the charge pin low.
  for (uint16_t mv : {0, 1200, 2599, 4451, 5000}) {
    Meter m;
    const auto g = m.update(Sample{mv, kUsb, kPinLow});
    check(g.shown && !g.known && !g.charging, "cell " + std::to_string(mv) + " mV is no battery " + show(g));
  }

  // On battery: the discharge curve, never charging, whatever the pin says (no VIN, no charge current).
  {
    Meter m;
    const auto g = m.update(Sample{3652, kNoUsb, kPinLow});
    check(g.known && g.percent == 50 && !g.charging, "3652 mV on battery is 50% " + show(g));
  }
  {
    Meter m;
    check(m.update(Sample{4300, kNoUsb, kPinHigh}).percent == 100, "above the curve's top: 100");
    Meter low;
    check(low.update(Sample{2900, kNoUsb, kPinHigh}).percent == 0, "below the curve's foot: 0");
  }

  // On battery the percent never rises (a lighter load lifts the voltage, not the charge).
  {
    Meter m;
    m.update(Sample{3652, kNoUsb, kPinHigh});
    const auto g = m.update(Sample{3724, kNoUsb, kPinHigh});
    check(g.percent == 50, "a voltage rise on battery keeps 50 " + show(g));
  }

  // One low reading among many is the median's, not the gauge's.
  {
    Meter m;
    for (int i = 0; i < 12; i++) m.update(Sample{3652, kNoUsb, kPinHigh});
    const auto g = m.update(Sample{3300, kNoUsb, kPinHigh});
    check(g.percent == 50, "a single dip is ignored " + show(g));
  }

  // Charging only with positive evidence: VIN present AND the charger's status pin low (current flows).
  {
    Meter m;
    const auto g = m.update(Sample{3728, kUsb, kPinLow});
    check(g.known && g.charging && g.percent == 50, "USB, charge current, 3728 mV: charging 50% on the charge curve " + show(g));
  }
  {
    // On USB the charger may pause below a full cell: an estimate is shown, but not "charging".
    Meter m;
    const auto g = m.update(Sample{3900, kUsb, kPinHigh});
    check(g.known && !g.charging, "USB with the charger resting below full: not shown as charging " + show(g));
  }
  {
    Meter m;
    const auto g = m.update(Sample{4100, kUsb, kPinHigh});
    check(g.known && !g.charging && g.percent == 100, "USB, charger resting, cell at 4100 mV: full " + show(g));
  }
  {
    // While charging the estimate tops out at 99 until the charger rests at a full cell.
    Meter m;
    const auto g = m.update(Sample{4200, kUsb, kPinLow});
    check(g.charging && g.percent == 99, "charging tops out at 99 " + show(g));
  }
  {
    // Plugging in keeps what battery showed as a floor.
    Meter m;
    m.update(Sample{3652, kNoUsb, kPinHigh});
    const auto g = m.update(Sample{3660, kUsb, kPinLow});
    check(g.charging && g.percent >= 50, "plugging in at 50 doesn't drop the gauge " + show(g));
  }

  // A failed I2C read or two keeps the last gauge; three in a row make it unknown; a reading brings it back.
  {
    Meter m;
    m.update(Sample{3652, kNoUsb, kPinHigh});
    m.failed();
    check(m.failed().known, "two failed reads keep the gauge");
    const auto g = m.failed();
    check(g.shown && !g.known && !g.charging, "three failed reads: unknown " + show(g));
    check(m.update(Sample{3652, kNoUsb, kPinHigh}).known, "a good read: known again");
  }

  // Packing for the board's atomic: a round trip.
  for (const botkins::BatteryGauge g : {botkins::BatteryGauge{true, true, 82, false}, botkins::BatteryGauge{true, true, 100, true},
                                        botkins::BatteryGauge{true, false, 0, false}, botkins::BatteryGauge{}}) {
    const auto back = stopwatch::battery::unpack(stopwatch::battery::pack(g));
    check(back.shown == g.shown && back.known == g.known && back.percent == g.percent && back.charging == g.charging, "pack round trip " + show(g));
  }

  if (failed) return 1;
  std::printf("battery checks ok\n");
  return 0;
}
