// The StopWatch's screen as the core draws it (botkins/draw.hpp, botkins/nav.hpp): one Canvas over
// the display's frame, the two fonts the core component embeds, the Botkin's faces, and the menus'
// renderer with its two offscreen surfaces in PSRAM for slides.
#pragma once
#include <cstddef>
#include <cstdint>
#include <memory>

#include "botkins/nav.hpp"
#include "wifi_menu.hpp"

namespace stopwatch {

class Screen {
 public:
  /** Nav: the menus (Home, Settings and its pages) as `frame` has them; the rest are the board's own. */
  enum class Mode { Nav, Dimmed, PowerOff, Wifi };
  /**
   * `frame` is the display's (466x466, byte-swapped RGB565, in PSRAM). The two slide surfaces are
   * allocated here, in PSRAM (2 x 434 KB). False when the fonts can't be read.
   */
  bool begin(uint16_t* frame, int width, int height);
  /** "Botkins / Starting", before the gadget has a view. */
  void boot();
  /** One of the board's own screens (not Mode::Nav). */
  void draw(const botkins::View& view, Mode mode, float slider_pos = 0.0f, bool powering_off = false);
  /** The menus: a page, a slider's band, or a slide's frame. What changed comes back, for the flush. */
  botkins::NavRenderer::Result draw_nav(const botkins::View& view, const botkins::NavFrame& frame);
  void set_wifi(const WifiMenu::Shown& wifi) { wifi_ = wifi; }
  /**
   * Draws one screen the gadget hasn't shown yet with the bot's faces (a pose, or dimmed) into an
   * offscreen surface, so the first time that pose comes up it isn't held up by drawing its face
   * (about 2 s each on this chip). The panel's frame is untouched. Call while nothing else waits.
   * False when there is nothing left to draw ahead.
   */
  bool warm(const botkins::View& shown);
  /**
   * While one lives, every allocation prefers PSRAM, small ones too (the whole heap's setting): for the
   * draw task's copies of what it draws, so a frame takes no internal RAM from Wi-Fi and the live voice.
   */
  struct PsramScope {
    PsramScope();
    ~PsramScope();
  };
  /** The slide surfaces are in PSRAM: slides are copied, not drawn each frame. */
  bool can_slide() const { return surfaces_ != nullptr; }
  /** Bytes the faces' rasters hold. */
  size_t face_memory() const { return faces_.memory(); }

 private:
  void paint(const botkins::View& view, Mode mode, float slider_pos = 0.0f, bool powering_off = false);
  void paint_power_off(float slider_pos, bool powering_off);
  std::unique_ptr<botkins::Canvas> canvas_;
  botkins::Faces faces_;
  botkins::NavRenderer nav_;
  uint16_t* surfaces_ = nullptr;  // two frames, PSRAM
  uint16_t* tall_ = nullptr;      // a scrolling list's cards, three frames tall, PSRAM
  const void* warm_faces_ = nullptr;  // the face set drawn ahead
  int warm_next_ = 0;
  WifiMenu::Shown wifi_;
};

}  // namespace stopwatch
