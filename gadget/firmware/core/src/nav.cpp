// The menus' state and gestures (botkins/nav.hpp): pages, slides, scrolling with momentum, sliders,
// and what each card does. The drawing is nav_draw.cpp.
#include "botkins/nav.hpp"

#include <algorithm>
#include <cmath>
#include <cstring>

#include "nav_layout.hpp"

namespace botkins {

using namespace nav_layout;

namespace {
const char* const kPageNames[kPages] = {"home", "settings", "sound", "display", "wifi", "battery", "status", "power"};

float clampf(float v, float lo, float hi) { return v < lo ? lo : v > hi ? hi : v; }
float ease_out(float u) {
  u = clampf(u, 0, 1);
  const float k = 1 - u;
  return 1 - k * k * k;
}
/** How far a list shows when pulled `d` past its end: less and less, never more than 110 units. */
float rubber(float d) { return d <= 0 ? 0 : 110.0f * (1.0f - 1.0f / (1.0f + d * 0.45f / 110.0f)); }

std::string percent(int v) { return std::to_string(v) + "%"; }
std::string seconds_name(int s) {
  if (s <= 0) return "Never";
  if (s < 60) return std::to_string(s) + " s";
  if (s % 60 == 0) return std::to_string(s / 60) + " min";
  return std::to_string(s) + " s";
}
const char* stage_name(View::Stage stage) {
  switch (stage) {
    case View::Stage::Setup: return "Not set up";
    case View::Stage::Joining: return "Joining Wi-Fi";
    case View::Stage::NoNetwork: return "No network";
    case View::Stage::Connecting: return "Connecting";
    case View::Stage::Online: return "Online";
    case View::Stage::Removed: return "Removed";
  }
  return "";
}
}  // namespace

const char* page_name(Page page) { return kPageNames[(int)page]; }
bool page_named(const std::string& name, Page& page) {
  for (int i = 0; i < kPages; i++)
    if (name == kPageNames[i]) {
      page = (Page)i;
      return true;
    }
  return false;
}

bool NavModel::operator==(const NavModel& o) const {
  return battery.shown == o.battery.shown && battery.known == o.battery.known && battery.percent == o.battery.percent &&
         battery.charging == o.battery.charging && battery_read == o.battery_read && cell_mv == o.cell_mv && vin_mv == o.vin_mv &&
         networks == o.networks && network_current == o.network_current && wifi_scanning == o.wifi_scanning &&
         wifi_scan_gen == o.wifi_scan_gen && scanned_networks == o.scanned_networks && board == o.board && firmware == o.firmware;
}

// ---------------------------------------------------------------------------------------------
// The pages' rows

namespace {
struct Builder {
  std::vector<NavRow> rows;
  float y = 0;
  NavRow& add(NavRow::Kind kind, NavRow::Id id, const char* icon, const std::string& label, const std::string& value = std::string()) {
    if (!rows.empty()) y += rows.back().kind == NavRow::Kind::Section ? kSectionGap : kGap;
    NavRow r;
    r.kind = kind, r.id = id, r.icon = icon, r.label = label, r.value = value;
    r.y = y;
    r.h = kind == NavRow::Kind::Slider ? kSliderH : kind == NavRow::Kind::Section ? kSectionH : kind == NavRow::Kind::Hero ? kHeroH : kRowH;
    if (kind == NavRow::Kind::Section && !rows.empty()) r.y = (y += kSectionLead - kGap);
    y += r.h;
    rows.push_back(r);
    return rows.back();
  }
};
}  // namespace

std::vector<NavRow> nav_rows(Page page, const NavFrame& f) {
  using K = NavRow::Kind;
  using I = NavRow::Id;
  Builder b;
  const View::Settings& s = f.settings;
  const BatteryGauge& g = f.model.battery;
  switch (page) {
    case Page::Home:
      break;
    case Page::Settings: {
      b.add(K::Action, I::NewChat, kIconChat, "New chat");
      b.add(K::Link, I::Sound, kIconSpeaker, "Sound", s.volume <= 0 ? "Muted" : percent(s.volume));
      b.add(K::Link, I::Display, kIconSun, "Display", percent(s.brightness));
      std::string wifi = f.stage == View::Stage::Joining ? "Joining" : !f.network.empty() ? f.network : !f.model.network_current.empty() ? f.model.network_current : "Not set";
      b.add(K::Link, I::Wifi, kIconWifi, "Wi-Fi", wifi);
      NavRow& battery = b.add(K::Link, I::Battery, kIconBattery, "Battery", g.shown && g.known ? percent(g.percent) : "\xE2\x80\x94");
      battery.bolt = g.shown && g.known && g.charging;
      if (battery.bolt) battery.tone = kHoney;
      else if (g.shown && g.known && g.percent <= kBatteryLow) battery.tone = kClay;
      NavRow& status = b.add(K::Link, I::Status, kIconInfo, "Status", stage_name(f.stage));
      if (f.stage == View::Stage::Online) status.tone = kTide;
      b.add(K::Link, I::Power, kIconPower, "Power");
      break;
    }
    case Page::Sound: {
      NavRow& mic = b.add(K::Toggle, I::Mic, s.mute ? kIconMicOff : kIconMic, "Microphone", s.mute ? "Muted" : "On");
      mic.on = !s.mute;
      NavRow& volume = b.add(K::Slider, I::Volume, kIconSpeaker, "Volume", s.volume <= 0 ? "Muted" : percent(s.volume));
      volume.arg = std::max(0, std::min(100, s.volume)), volume.lo = 0, volume.hi = 100;
      b.add(K::Section, I::None, nullptr, "Mic gain");
      const char* const gains[] = {"low", "normal", "high"};
      const char* const names[] = {"Low", "Normal", "High"};
      for (int i = 0; i < 3; i++) {
        NavRow& r = b.add(K::Option, I::Gain, nullptr, names[i]);
        r.arg = i, r.on = s.mic == gains[i];
      }
      break;
    }
    case Page::Display: {
      NavRow& light = b.add(K::Slider, I::Brightness, kIconSun, "Brightness", percent(s.brightness));
      light.arg = std::max(10, std::min(100, s.brightness)), light.lo = 10, light.hi = 100;
      b.add(K::Section, I::None, nullptr, "Dim after");
      for (int v : {0, 30, 60, 120, 300}) {
        NavRow& r = b.add(K::Option, I::DimAfter, nullptr, seconds_name(v));
        r.arg = v, r.on = s.dim_after == v;
      }
      b.add(K::Section, I::None, nullptr, "Screen off");
      for (int v : {0, 60, 120, 300, 600}) {
        NavRow& r = b.add(K::Option, I::OffAfter, nullptr, seconds_name(v));
        r.arg = v, r.on = s.off_after == v;
      }
      break;
    }
    case Page::Wifi: {
      const std::string& current = !f.model.network_current.empty() ? f.model.network_current : f.network;
      if (f.model.networks.empty()) b.add(K::Note, I::None, nullptr, "No saved networks");
      for (size_t i = 0; i < f.model.networks.size() && i < 12; i++) {
        const std::string& name = f.model.networks[i];
        const bool here = name == current;
        std::string value;
        if (here) value = f.stage == View::Stage::Joining ? "Joining" : f.stage == View::Stage::NoNetwork ? "Can't join" : "Connected";
        NavRow& r = b.add(K::Action, I::Network, kIconWifi, name, value);
        r.arg = (int)i;
        if (here) r.tone = f.stage == View::Stage::NoNetwork ? kClay : f.stage == View::Stage::Joining ? kHoney : kTide;
      }
      NavRow& scan = b.add(K::Action, I::WifiScan, kIconRestart, f.model.wifi_scanning ? "Scanning..." : "Scan for networks");
      if (f.model.wifi_scanning) scan.tone = kHoney, scan.label_toned = true;
      if (f.model.wifi_scanning || f.model.wifi_scan_gen > 0 || !f.model.scanned_networks.empty()) {
        b.add(K::Section, I::None, nullptr, "Nearby");
        size_t shown = 0;
        for (size_t i = 0; i < f.model.scanned_networks.size() && shown < 12; i++) {
          const ScannedNetwork& n = f.model.scanned_networks[i];
          const bool saved = std::find(f.model.networks.begin(), f.model.networks.end(), n.ssid) != f.model.networks.end();
          if (saved) continue;
          std::string value = n.open ? "Open" : "";
          if (n.rssi < 0) {
            if (!value.empty()) value += " ";
            value += std::to_string(n.rssi) + " dBm";
          }
          NavRow& r = b.add(n.open ? K::Action : K::Link, I::NearbyNetwork, kIconWifi, n.ssid, value);
          r.arg = (int)i;
          if (n.open) r.tone = kTide;
          shown++;
        }
        if (shown == 0) {
          if (f.model.wifi_scanning) b.add(K::Note, I::None, nullptr, "Looking for networks...");
          else if (!f.model.scanned_networks.empty()) b.add(K::Note, I::None, nullptr, "All nearby networks are saved");
          else b.add(K::Note, I::None, nullptr, "No networks found");
        }
      }
      b.add(K::Link, I::AddNetwork, kIconPlus, "Add network");
      break;
    }
    case Page::Battery: {
      if (!g.shown) {
        b.add(K::Note, I::None, nullptr, "This gadget has no battery");
        break;
      }
      NavRow& hero = b.add(K::Hero, I::Gauge, nullptr, g.known ? percent(g.percent) : "\xE2\x80\x94");
      hero.arg = g.known ? std::max(0, std::min(100, g.percent)) : -1;
      hero.bolt = g.known && g.charging;
      hero.tone = !g.known ? kMuted : g.charging ? kHoney : g.percent <= kBatteryLow ? kClay : kCream;
      const bool usb = f.model.battery_read && f.model.vin_mv > 4000;
      const std::string state = !g.known ? "Unknown" : g.charging ? "Charging" : usb ? (g.percent >= 100 ? "Full, on USB" : "On USB") : "Discharging";
      NavRow& st = b.add(K::Info, I::Info, kIconBolt, "State", state);
      if (g.charging) st.tone = kHoney;
      b.add(K::Info, I::Info, kIconBattery, "Cell", f.model.battery_read ? std::to_string(f.model.cell_mv) + " mV" : "\xE2\x80\x94");
      b.add(K::Info, I::Info, kIconPlug, "USB input", !f.model.battery_read ? "\xE2\x80\x94" : usb ? std::to_string(f.model.vin_mv) + " mV" : "None");
      break;
    }
    case Page::Status: {
      NavRow& st = b.add(K::Info, I::Info, kIconInfo, "Stage", stage_name(f.stage));
      if (f.stage == View::Stage::Online) st.tone = kTide;
      b.add(K::Info, I::Info, kIconChat, "Bot", f.bot.empty() ? "\xE2\x80\x94" : f.bot);
      b.add(K::Info, I::Info, kIconComputer, "Computer", f.computer.empty() ? "\xE2\x80\x94" : f.computer);
      b.add(K::Info, I::Info, kIconWifi, "Wi-Fi", !f.network.empty() ? f.network : f.model.network_current.empty() ? "\xE2\x80\x94" : f.model.network_current);
      b.add(K::Info, I::Info, kIconChip, "Board", f.model.board.empty() ? "\xE2\x80\x94" : f.model.board);
      b.add(K::Info, I::Info, kIconTag, "Firmware", f.model.firmware.empty() ? "\xE2\x80\x94" : f.model.firmware);
      break;
    }
    case Page::Power: {
      b.add(K::Action, I::Sleep, kIconMoon, "Sleep now");
      NavRow& restart = b.add(K::Action, I::Restart, kIconRestart, f.restart_armed ? "Tap again to restart" : "Restart");
      if (f.restart_armed) restart.tone = kClay, restart.label_toned = true;
      NavRow& off = b.add(K::Action, I::ShutDown, kIconPower, "Power off");
      off.tone = kClay, off.label_toned = true;
      break;
    }
  }
  return b.rows;
}

float nav_content_height(const std::vector<NavRow>& rows) {
  const float bottom = rows.empty() ? 0 : rows.back().y + rows.back().h;
  return bottom + kBottomPad;
}

// ---------------------------------------------------------------------------------------------
// Nav

Nav::Nav(int width, int height) : width_(width), height_(height) {
  scale_ = (float)std::min(width, height) / kSize;
  if (scale_ <= 0) scale_ = 1;
  ox_ = (width - kSize * scale_) / 2;
  oy_ = (height - kSize * scale_) / 2;
}

void Nav::set_view(const View& view, bool speaking) {
  const bool content = view.stage != stage_ || view.bot != bot_ || view.computer != computer_ || view.network != network_;
  stage_ = view.stage, bot_ = view.bot, computer_ = view.computer, network_ = view.network;
  request_ = !view.request.id.empty();
  speaking_ = speaking, live_ = view.live;
  const View::Settings& s = view.settings;
  const View::Settings& v = view_settings_;
  const bool settings_moved = s.volume != v.volume || s.mic != v.mic || s.mute != v.mute || s.brightness != v.brightness || s.dim_after != v.dim_after ||
                              s.off_after != v.off_after;
  view_settings_ = s;
  // A setting just changed here holds against the computer's copy for a moment (its echo may be older).
  if (settings_moved && slider_ < 0 && held_until_ == 0) settings_ = s;
  if (content || settings_moved) changed();
}

void Nav::set_model(const NavModel& model) {
  if (model == model_) return;
  model_ = model;
  changed();
}

void Nav::set_keyboard(bool open, int64_t now) {
  if (open || keyboard_) last_touch_ = now;  // typing, and the moment it ends, count as touches
  if (keyboard_ == open) return;
  keyboard_ = open;
  changed();
}

int Nav::row_at(Page p, float dx, float dy, float scroll) const {
  if (!is_list(p) || dy < kClipTop) return -1;
  const std::vector<NavRow> rows = nav_rows(p, base_frame());
  const float ly = dy - kListTop + scroll;
  const float x0 = kCardX - 6, x1 = kCardX + kCardW + 6;
  if (dx < x0 || dx > x1) return -1;
  for (size_t i = 0; i < rows.size(); i++) {
    const NavRow& r = rows[i];
    if (!r.clickable() && r.kind != NavRow::Kind::Slider) continue;
    if (ly >= r.y - kGap / 2 && ly < r.y + r.h + kGap / 2) return (int)i;
  }
  return -1;
}

float Nav::max_scroll(Page p) const {
  if (!is_list(p)) return 0;
  const float view = (kSize - kListTop);
  return std::max(0.0f, nav_content_height(nav_rows(p, base_frame())) - view);
}

float Nav::scroll_now(Page p, int64_t now) const {
  if (!glide_.active || glide_page_ != p) return scroll_[(int)p];
  const Glide& g = glide_;
  if (now < g.t1) {
    const float t = (float)(now - g.t0);
    return g.s0 + (g.end - g.s0) * (1 - std::exp(-t / g.tau));
  }
  if (!g.spring) return g.end;
  const float at1 = g.s0 + (g.end - g.s0) * (1 - std::exp(-(float)(g.t1 - g.t0) / g.tau));
  return at1 + (g.bound - at1) * ease_out((float)(now - g.t1) / g.spring_ms);
}

float Nav::slide_progress(int64_t now) const {
  if (!slide_.active) return 0;
  if (slide_.finger) return slide_.p;
  return slide_.a + (slide_.b - slide_.a) * ease_out((float)(now - slide_.t0) / (float)slide_.ms);
}

void Nav::start_slide(Page to, int dir, float from_p, int64_t now) {
  slide_ = Slide();
  slide_.active = true;
  slide_.from = page_, slide_.to = to, slide_.dir = dir;
  slide_.a = from_p, slide_.b = 1, slide_.t0 = now;
  slide_.ms = std::max(90, (int)std::lround(kSlideMs * std::sqrt(std::max(0.0f, 1 - from_p))));
  slide_id_++;
  changed();
}

void Nav::finish_slide(bool commit) {
  if (!slide_.active) return;
  const Page from = slide_.from, to = slide_.to;
  slide_.active = false;
  if (commit) {
    page_ = to;
    // A page left behind starts at its top next time; Home starts everything over.
    if (to == Page::Home)
      for (float& v : scroll_) v = 0;
    else if (from != Page::Home && from != Page::Settings)
      scroll_[(int)from] = 0;
    if (from == Page::Power) restart_until_ = 0;
  }
  changed();
}

void Nav::settle(int64_t now) {
  if (slide_.active && !slide_.finger) finish_slide(slide_.b >= 1);
  if (glide_.active) {
    scroll_[(int)glide_page_] = scroll_now(glide_page_, now);
    glide_.active = false;
    motion_++;
  }
}

void Nav::slide_shown(int64_t now) {
  // The first frame of a slide may take a while (its pages are drawn): the slide's time starts once it shows.
  if (slide_.active && !slide_.finger && !slide_.shown) {
    slide_.shown = true;
    if (slide_.a == 0 && now > slide_.t0) slide_.t0 = now;
  }
}

void Nav::push(NavAction::Kind kind, int value, const std::string& text) {
  NavAction a;
  a.kind = kind, a.value = value, a.text = text;
  actions_.push_back(a);
}

void Nav::push_settings(const Json& patch, int64_t now) {
  if (patch.has("volume")) settings_.volume = (int)patch["volume"].num();
  if (patch.has("brightness")) settings_.brightness = (int)patch["brightness"].num();
  if (patch.has("mute")) settings_.mute = patch["mute"].truthy();
  if (patch.has("mic")) settings_.mic = patch["mic"].str();
  if (patch.has("dimAfter")) settings_.dim_after = (int)patch["dimAfter"].num();
  if (patch.has("offAfter")) settings_.off_after = (int)patch["offAfter"].num();
  held_until_ = now + kHeldMs;
  NavAction a;
  a.kind = NavAction::Kind::Settings;
  a.patch = patch;
  actions_.push_back(a);
  changed();
}

std::vector<NavAction> Nav::take_actions() {
  std::vector<NavAction> out;
  out.swap(actions_);
  return out;
}

float Nav::velocity_x() const {
  if (touch_.count < 2) return 0;
  const Sample& last = touch_.samples[(touch_.count - 1) % 6];
  for (int i = std::max(0, touch_.count - 6); i < touch_.count - 1; i++) {
    const Sample& s = touch_.samples[i % 6];
    if (last.t - s.t <= 100 && last.t > s.t) return (float)(last.x - s.x) / (float)(last.t - s.t);
  }
  return 0;
}
float Nav::velocity_y() const {
  if (touch_.count < 2) return 0;
  const Sample& last = touch_.samples[(touch_.count - 1) % 6];
  for (int i = std::max(0, touch_.count - 6); i < touch_.count - 1; i++) {
    const Sample& s = touch_.samples[i % 6];
    if (last.t - s.t <= 100 && last.t > s.t) return (float)(last.y - s.y) / (float)(last.t - s.t);
  }
  return 0;
}

void Nav::down(int x, int y, int64_t now) {
  now_ = now;
  last_touch_ = now;
  settle(now);
  touch_ = Touch();
  touch_.down = true;
  touch_.claim = Claim::Pending;
  touch_.x0 = touch_.x = x, touch_.y0 = touch_.y = y, touch_.t0 = now;
  touch_.samples[0] = Sample{now, x, y};
  touch_.count = 1;
  if (keyboard_) {  // the board's keyboard has the screen
    touch_.claim = Claim::Ignore;
    return;
  }
  if (page_ == Page::Home) {
    if (speaking_ && !live_) {
      push(NavAction::Kind::StopSpeaking);
      touch_.no_talk = true;
    }
    if (request_ || stage_ != View::Stage::Online) touch_.no_talk = true;
    return;
  }
  const float dx = to_design_x(x), dy = to_design_y(y);
  if (page_ != Page::Settings && dy >= kHeaderTop && dy < kHeaderBottom) {
    touch_.back = true;
    back_pressed_ = true;
    changed();
    return;
  }
  touch_.row = row_at(page_, dx, dy, scroll_[(int)page_]);
  if (touch_.row >= 0) {
    const std::vector<NavRow> rows = nav_rows(page_, base_frame());
    if (rows[touch_.row].clickable()) {
      pressed_ = touch_.row;
      changed();
    }
  }
}

void Nav::move(int x, int y, int64_t now) {
  if (!touch_.down) return;
  now_ = now;
  last_touch_ = now;
  if (x == touch_.x && y == touch_.y) return;
  touch_.x = x, touch_.y = y;
  touch_.samples[touch_.count % 6] = Sample{now, x, y};
  touch_.count++;
  const int ddx = x - touch_.x0, ddy = y - touch_.y0;
  if (touch_.claim == Claim::Pending) {
    if (std::abs(ddx) <= kSlop && std::abs(ddy) <= kSlop) return;
    // Past the slop: a swipe, a scroll or a slider's drag; never the card under it, never talk.
    if (pressed_ >= 0 || back_pressed_) {
      pressed_ = -1, back_pressed_ = false;
      changed();
    }
    const bool across = std::abs(ddx) >= std::abs(ddy);
    bool slider_row = false;
    if (touch_.row >= 0) {
      const std::vector<NavRow> rows = nav_rows(page_, base_frame());
      slider_row = rows[touch_.row].kind == NavRow::Kind::Slider;
    }
    if (page_ == Page::Home) {
      touch_.claim = across && ddx < 0 ? Claim::Swipe : Claim::Ignore;
      if (touch_.claim == Claim::Swipe) {
        slide_ = Slide();
        slide_.active = slide_.finger = true;
        slide_.from = Page::Home, slide_.to = Page::Settings, slide_.dir = 1;
        slide_id_++;
      }
    } else if (across && slider_row && page_ != Page::Settings) {
      touch_.claim = Claim::Slider;
      slider_ = touch_.row;
      slider_tick_ = -1;
    } else if (across && ddx > 0) {
      touch_.claim = Claim::Swipe;
      slide_ = Slide();
      slide_.active = slide_.finger = true;
      slide_.from = page_, slide_.to = parent(page_), slide_.dir = -1;
      slide_id_++;
    } else if (across) {
      touch_.claim = Claim::Ignore;
    } else {
      touch_.claim = Claim::Scroll;
      touch_.scroll0 = scroll_[(int)page_];
    }
  }
  switch (touch_.claim) {
    case Claim::Swipe: {
      const float travel = slide_.dir > 0 ? (float)-ddx : (float)ddx;
      slide_.p = clampf(travel / (float)width_, 0, 1);
      motion_++;
      break;
    }
    case Claim::Scroll: {
      const float raw = touch_.scroll0 - ddy / scale_, top = max_scroll(page_);
      scroll_[(int)page_] = raw < 0 ? -rubber(-raw) : raw > top ? top + rubber(raw - top) : raw;
      motion_++;
      break;
    }
    case Claim::Slider: {
      const std::vector<NavRow> rows = nav_rows(page_, base_frame());
      if (slider_ >= 0 && slider_ < (int)rows.size()) slider_to(rows[slider_], x, false);
      break;
    }
    default:
      break;
  }
}

void Nav::slider_to(const NavRow& row, int x, bool final) {
  const float t = clampf((to_design_x(x) - kTrackX0) / (kTrackX1 - kTrackX0), 0, 1);
  const int value = row.lo + (int)std::lround(t * (row.hi - row.lo));
  if (row.id == NavRow::Id::Volume) {
    if (value != settings_.volume) {
      settings_.volume = value;
      push(NavAction::Kind::Volume, value);
      slider_revision_++;
      if (value / 10 != slider_tick_ && slider_tick_ >= 0) push(NavAction::Kind::Tick, value);
    }
    slider_tick_ = value / 10;
    if (final) {
      push(NavAction::Kind::Tick, value);
      push_settings(Json::object().set("volume", value), now_);
    }
  } else if (row.id == NavRow::Id::Brightness) {
    if (value != settings_.brightness) {
      settings_.brightness = value;
      push(NavAction::Kind::Brightness, value);
      slider_revision_++;
    }
    if (final) push_settings(Json::object().set("brightness", value), now_);
  }
}

void Nav::activate(int index, int64_t now) {
  const std::vector<NavRow> rows = nav_rows(page_, base_frame());
  if (index < 0 || index >= (int)rows.size()) return;
  const NavRow& r = rows[index];
  using I = NavRow::Id;
  static const char* const gains[] = {"low", "normal", "high"};
  switch (r.id) {
    case I::NewChat:
      push(NavAction::Kind::NewChat);
      start_slide(Page::Home, -1, 0, now);
      break;
    case I::Sound: start_slide(Page::Sound, 1, 0, now); break;
    case I::Display: start_slide(Page::Display, 1, 0, now); break;
    case I::Wifi:
      push(NavAction::Kind::WifiScan);
      start_slide(Page::Wifi, 1, 0, now);
      break;
    case I::Battery: start_slide(Page::Battery, 1, 0, now); break;
    case I::Status: start_slide(Page::Status, 1, 0, now); break;
    case I::Power: start_slide(Page::Power, 1, 0, now); break;
    case I::Mic: push_settings(Json::object().set("mute", !settings_.mute), now); break;
    case I::Gain: push_settings(Json::object().set("mic", gains[std::max(0, std::min(2, r.arg))]), now); break;
    case I::DimAfter: push_settings(Json::object().set("dimAfter", r.arg), now); break;
    case I::OffAfter: push_settings(Json::object().set("offAfter", r.arg), now); break;
    case I::Network:
      if (r.arg >= 0 && r.arg < (int)model_.networks.size()) push(NavAction::Kind::WifiJoin, 0, model_.networks[r.arg]);
      break;
    case I::WifiScan:
      if (!model_.wifi_scanning) push(NavAction::Kind::WifiScan);
      break;
    case I::NearbyNetwork:
      if (r.arg >= 0 && r.arg < (int)model_.scanned_networks.size()) {
        const ScannedNetwork& n = model_.scanned_networks[r.arg];
        push(NavAction::Kind::WifiPick, n.open ? 1 : 0, n.ssid);
      }
      break;
    case I::AddNetwork: push(NavAction::Kind::WifiAdd); break;
    case I::Sleep: push(NavAction::Kind::Sleep); break;
    case I::Restart:
      if (restart_until_ > now) {
        restart_until_ = 0;
        push(NavAction::Kind::Restart);
      } else {
        restart_until_ = now + kRestartMs;
      }
      changed();
      break;
    case I::ShutDown: push(NavAction::Kind::PowerOff); break;
    default: break;
  }
}

void Nav::up(int x, int y, int64_t now) {
  if (!touch_.down) return;
  move(x, y, now);
  now_ = now;
  last_touch_ = now;
  switch (touch_.claim) {
    case Claim::Pending:
      if (page_ == Page::Home) break;  // a short tap on Home: nothing (a hold talks)
      if (touch_.back) {
        start_slide(parent(page_), -1, 0, now);
      } else if (touch_.row >= 0 && !touch_.caught) {
        const std::vector<NavRow> rows = nav_rows(page_, base_frame());
        if (rows[touch_.row].kind == NavRow::Kind::Slider) {
          slider_to(rows[touch_.row], x, true);
        } else {
          activate(touch_.row, now);
        }
      }
      break;
    case Claim::Talk:
      push(NavAction::Kind::EndTalk);
      break;
    case Claim::Swipe: {
      const float v = velocity_x(), toward = slide_.dir > 0 ? -v : v;  // px/ms the way of the slide
      bool commit = slide_.p > 0.35f || (toward > 0.3f && slide_.p > 0.04f);
      if (toward < -0.2f) commit = false;
      const float from = slide_.p;
      slide_.finger = false;
      slide_.a = from, slide_.b = commit ? 1.0f : 0.0f, slide_.t0 = now;
      slide_.ms = std::max(90, (int)std::lround(kSlideMs * std::sqrt(std::fabs(slide_.b - from))));
      if (std::fabs(slide_.b - from) < 0.002f) finish_slide(commit);
      break;
    }
    case Claim::Scroll: {
      const float v = -velocity_y() / scale_;  // units/ms, the list's way
      const float s0 = scroll_[(int)page_], top = max_scroll(page_);
      glide_ = Glide();
      glide_page_ = page_;
      glide_.t0 = now, glide_.s0 = s0;
      if (s0 < 0 || s0 > top) {  // pulled past an end: spring back
        glide_.active = true, glide_.end = s0, glide_.t1 = now, glide_.spring = true, glide_.bound = clampf(s0, 0, top);
      } else if (std::fabs(v) > 0.05f) {
        constexpr float kTau = 325, kOver = 60;
        float end = s0 + v * kTau;
        if (end < 0) end = -std::min(kOver, -end * 0.3f);
        if (end > top) end = top + std::min(kOver, (end - top) * 0.3f);
        const float tau = std::max(60.0f, (end - s0) / v);
        glide_.active = true;
        glide_.end = end, glide_.tau = tau;
        const float span = std::fabs(end - s0);
        glide_.t1 = now + (int64_t)(span > 0.25f ? std::min(2500.0f, tau * std::log(span / 0.25f)) : 0);
        glide_.spring = end < 0 || end > top;
        glide_.bound = clampf(end, 0, top);
      }
      break;
    }
    case Claim::Slider: {
      const std::vector<NavRow> rows = nav_rows(page_, base_frame());
      if (slider_ >= 0 && slider_ < (int)rows.size()) slider_to(rows[slider_], x, true);
      slider_ = -1;
      break;
    }
    default:
      break;
  }
  touch_.down = false;
  touch_.claim = Claim::None;
  if (pressed_ >= 0 || back_pressed_) {
    pressed_ = -1, back_pressed_ = false;
    changed();
  }
  motion_++;
}

void Nav::tick(int64_t now) {
  now_ = now;
  if (touch_.down && touch_.claim == Claim::Pending && page_ == Page::Home && !touch_.no_talk && now - touch_.t0 >= kHoldMs) {
    touch_.claim = Claim::Talk;
    push(NavAction::Kind::BeginTalk);
  }
  if (slide_.active && !slide_.finger && now - slide_.t0 >= slide_.ms) finish_slide(slide_.b >= 1);
  if (glide_.active && now >= glide_.t1 + (glide_.spring ? glide_.spring_ms : 0)) {
    scroll_[(int)glide_page_] = glide_.spring ? glide_.bound : glide_.end;
    glide_.active = false;
    motion_++;
  }
  if (restart_until_ && now >= restart_until_) {
    restart_until_ = 0;
    changed();
  }
  if (held_until_ && now >= held_until_ && slider_ < 0) {
    held_until_ = 0;
    const View::Settings& s = view_settings_;
    const View::Settings& v = settings_;
    if (s.volume != v.volume || s.mic != v.mic || s.mute != v.mute || s.brightness != v.brightness || s.dim_after != v.dim_after ||
        s.off_after != v.off_after) {
      settings_ = view_settings_;
      changed();
    }
  }
  if (page_ != Page::Home && !touch_.down && !keyboard_ && !slide_.active && now - last_touch_ >= kIdleMs) start_slide(Page::Home, -1, 0, now);
}

void Nav::yellow(int64_t now) {
  settle(now);
  last_touch_ = now;
  if (touch_.down) return;
  if (page_ == Page::Home) start_slide(Page::Settings, 1, 0, now);
  else start_slide(parent(page_), -1, 0, now);
}

void Nav::home_now() {
  slide_.active = false;
  glide_.active = false;
  if (touch_.down && touch_.claim != Claim::Talk) touch_.claim = Claim::Ignore;
  pressed_ = -1, back_pressed_ = false, slider_ = -1;
  restart_until_ = 0;
  if (page_ != Page::Home) {
    page_ = Page::Home;
    for (float& v : scroll_) v = 0;
  }
  changed();
}

void Nav::go(Page page, int64_t now, bool slide) {
  settle(now);
  last_touch_ = now;
  if (page == page_) return;
  if (page == Page::Wifi && !model_.wifi_scanning) push(NavAction::Kind::WifiScan);
  if (slide) {
    const bool back = page == Page::Home || (page == Page::Settings && page_ != Page::Home);
    // A page under Settings from Home: Settings first, at once, then the push.
    if (!back && page != Page::Settings && page_ == Page::Home) page_ = Page::Settings;
    start_slide(page, back ? -1 : 1, 0, now);
  } else {
    page_ = page;
    changed();
  }
}

void Nav::set_scroll(float y) {
  glide_.active = false;
  scroll_[(int)page_] = clampf(y, 0, max_scroll(page_));
  changed();
}

bool Nav::moving(int64_t now) const {
  (void)now;
  return (slide_.active && !slide_.finger) || glide_.active;
}

NavFrame Nav::base_frame() const {
  NavFrame f;
  f.page = page_;
  for (int i = 0; i < kPages; i++) f.scroll[i] = scroll_[i];
  f.pressed = pressed_;
  f.back_pressed = back_pressed_;
  f.slider = slider_;
  f.restart_armed = restart_until_ != 0;
  f.keyboard = keyboard_;
  f.settings = settings_;
  f.stage = stage_;
  f.bot = bot_, f.computer = computer_, f.network = network_;
  f.model = model_;
  f.revision = revision_;
  f.slider_revision = slider_revision_;
  f.slide_id = slide_id_;
  f.motion = motion_;
  f.scrolling = touch_.down && touch_.claim == Claim::Scroll;
  f.width = width_, f.height = height_;
  return f;
}

NavFrame Nav::frame(int64_t now) const {
  NavFrame f = base_frame();
  if (glide_.active) f.scroll[(int)glide_page_] = scroll_now(glide_page_, now);
  if (slide_.active) {
    f.sliding = true;
    f.page = slide_.from, f.to = slide_.to, f.dir = slide_.dir;
    f.progress = clampf(slide_progress(now), 0, 1);
  }
  f.moving = moving(now);
  return f;
}

}  // namespace botkins
