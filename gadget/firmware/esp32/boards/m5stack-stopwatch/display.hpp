#pragma once
#include <cstdint>
#include <functional>

#include "esp_lcd_types.h"

namespace stopwatch {

/** The round 466x466 AMOLED. Pixels are RGB565 with their two bytes swapped (big-endian on the wire). */
class Display {
 public:
  static constexpr int kWidth = 466, kHeight = 466;
  bool begin();
  uint16_t* frame() { return frame_; }
  /** Sends the whole frame (about 30 ms): bands through two DMA buffers, one filled while the other goes. */
  void flush() { flush_rows(0, kHeight); }
  /**
   * Sends rows [y0, y1) only (a slider's card, a band of the screen), widened to even rows as the
   * CO5300 asks. The rest of the panel keeps what it showed.
   */
  void flush_rows(int y0, int y1);
  /**
   * Sends the whole screen with each row written by `row(y, out)` straight into the DMA band (a
   * slide's two pages side by side), not from the frame.
   */
  void flush_from(const std::function<void(int y, uint16_t* out)>& row);
  /** The panel's own brightness (DCS 0x51, Write Display Brightness), 0 to 100. */
  bool brightness(uint8_t percent);
  /** The panel's output on or off (DCS 0x29 / 0x28). Off keeps the panel's memory: drawing goes on. */
  bool output(bool on);

 private:
  void send(int y0, int y1, const std::function<void(int y, uint16_t* out)>* row);
  uint16_t* frame_ = nullptr;
  uint16_t* band_[2] = {nullptr, nullptr};
  esp_lcd_panel_handle_t panel_ = nullptr;
};

}  // namespace stopwatch
