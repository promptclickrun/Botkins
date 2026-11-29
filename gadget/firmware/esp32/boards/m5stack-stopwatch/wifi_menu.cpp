#include "wifi_menu.hpp"

#include <algorithm>
#include <array>
#include <string_view>
#include <tuple>

#include "botkins/nav.hpp"

namespace stopwatch {
namespace {
using Page = WifiMenu::Page;

constexpr int kRows = 3;
constexpr int64_t kMultiTapMs = 1000;
constexpr int64_t kHoldDigitMs = 600;
constexpr int64_t kHoldEraseMs = 450;
constexpr int64_t kEraseRepeatMs = 160;
constexpr int kHitPad = 4;    // bleed halfway across the 8 px key gaps so no tap drops on a hairline
constexpr int kMovePad = 14;  // forgive slight finger wobble before cancelling a pressed key

enum Mode { kLower = 0, kUpper = 1, kDigits = 2, kSymbols = 3 };

// Logical key IDs for the keypad pages (Name / Password).
enum KeyId {
  // 0..11 = 4x3 main keypad grid (row * 3 + col)
  kKeyShift = 9,
  kKeySpace = 10,
  kKeyErase = 11,
  // 12..14 = bottom inset action row
  kKeyMode = 12,
  kKeyShow = 13,
  kKeySubmit = 14,
  // 15 = top "< TITLE" back header
  kKeyBack = 15,
};

struct Box {
  int x, y, w, h;
  bool hit(int px, int py, int pad = 0) const {
    return px >= x - pad && px < x + w + pad && py >= y - pad && py < y + h + pad;
  }
};

// Legacy Networks / Result page boxes.
constexpr Box list_row(int i) { return {57, 118 + i * 49, 352, 44}; }
constexpr Box previous_box{91, 318, 84, 40}, forward_box{291, 318, 84, 40};
constexpr Box back_box{119, 367, 106, 42}, next_box{241, 367, 106, 42};

// Muse-style 12-key keypad geometry sized for the 466x466 round AMOLED (all corners well inside R=233).
constexpr Box header_box{80, 12, 306, 60};
constexpr Box input_box{76, 78, 314, 48};

constexpr Box grid_box(int index) {
  const int r = index / 3;
  const int c = index % 3;
  constexpr int y0[4] = {138, 198, 258, 318};
  constexpr int x0[4] = {45, 36, 36, 63};
  constexpr int kw[4] = {120, 126, 126, 108};
  constexpr int gap = 8;
  return {x0[r] + c * (kw[r] + gap), y0[r], kw[r], 52};
}

constexpr Box mode_box(bool password) { return password ? Box{115, 378, 72, 50} : Box{115, 378, 104, 50}; }
constexpr Box show_box{195, 378, 72, 50};
constexpr Box submit_box(bool password) { return password ? Box{275, 378, 76, 50} : Box{227, 378, 124, 50}; }

struct KeyDef {
  const char* label;
  const char* sub;    // subtle digit hint shown on letter keys (also the long-press character)
  const char* chars;  // characters cycled by multi-tap (empty for special keys)
  char hold_digit;    // character emitted on 600 ms hold, or '\0'
};

constexpr std::array<KeyDef, 12> kLowerKeys{{
    {".-_@", "1", ".-_@1", '1'},
    {"abc", "2", "abc2", '2'},
    {"def", "3", "def3", '3'},
    {"ghi", "4", "ghi4", '4'},
    {"jkl", "5", "jkl5", '5'},
    {"mno", "6", "mno6", '6'},
    {"pqrs", "7", "pqrs7", '7'},
    {"tuv", "8", "tuv8", '8'},
    {"wxyz", "9", "wxyz9", '9'},
    {"Aa", "", "", '\0'},
    {"space", "0", " 0", '0'},
    {"Del", "", "", '\0'},
}};

constexpr std::array<KeyDef, 12> kUpperKeys{{
    {".-_@", "1", ".-_@1", '1'},
    {"ABC", "2", "ABC2", '2'},
    {"DEF", "3", "DEF3", '3'},
    {"GHI", "4", "GHI4", '4'},
    {"JKL", "5", "JKL5", '5'},
    {"MNO", "6", "MNO6", '6'},
    {"PQRS", "7", "PQRS7", '7'},
    {"TUV", "8", "TUV8", '8'},
    {"WXYZ", "9", "WXYZ9", '9'},
    {"AA", "", "", '\0'},
    {"space", "0", " 0", '0'},
    {"Del", "", "", '\0'},
}};

constexpr std::array<KeyDef, 12> kDigitKeys{{
    {"1", "", "1", '\0'},
    {"2", "", "2", '\0'},
    {"3", "", "3", '\0'},
    {"4", "", "4", '\0'},
    {"5", "", "5", '\0'},
    {"6", "", "6", '\0'},
    {"7", "", "7", '\0'},
    {"8", "", "8", '\0'},
    {"9", "", "9", '\0'},
    {".", "", ".", '\0'},
    {"0", "", "0", '\0'},
    {"Del", "", "", '\0'},
}};

constexpr std::array<KeyDef, 12> kSymbolKeys{{
    {".,?!", "", ".,?!", '\0'},
    {"@#$%", "", "@#$%", '\0'},
    {"&*+=", "", "&*+=", '\0'},
    {"-_/\\", "", "-_/\\", '\0'},
    {"()[]", "", "()[]", '\0'},
    {"{}<>", "", "{}<>", '\0'},
    {"'\"`", "", "'\"`", '\0'},
    {":;|", "", ":;|", '\0'},
    {"^~", "", "^~", '\0'},
    {"abc", "", "", '\0'},
    {"space", "", " ", '\0'},
    {"Del", "", "", '\0'},
}};

const std::array<KeyDef, 12>& keymap(int mode) {
  switch (mode) {
    case kUpper: return kUpperKeys;
    case kDigits: return kDigitKeys;
    case kSymbols: return kSymbolKeys;
    default: return kLowerKeys;
  }
}

const char* mode_button_label(int mode) {
  switch (mode) {
    case kDigits: return "#+=";
    case kSymbols: return "abc";
    default: return "123";
  }
}

int64_t steady_ms() {
  return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now().time_since_epoch()).count();
}

void erase_password(std::string& value) {
  volatile char* bytes = value.data();
  for (size_t i = 0; i < value.size(); ++i) bytes[i] = 0;
  value.clear();
}

void pop_secure(std::string& value) {
  if (value.empty()) return;
  volatile char* last = &value.back();
  *last = 0;
  value.pop_back();
}
}  // namespace

bool WifiMenu::Shown::operator!=(const Shown& b) const {
  return std::tie(page, keys, pressed, pending, show_password, more, names, title, current, input, note, state, fallback) !=
         std::tie(b.page, b.keys, b.pressed, b.pending, b.show_password, b.more, b.names, b.title, b.current, b.input, b.note, b.state, b.fallback);
}

bool WifiMenu::is_open() {
  std::lock_guard<std::mutex> lock(mutex_);
  return page_ != Page::Closed;
}

WifiMenu::Page WifiMenu::page() {
  std::lock_guard<std::mutex> lock(mutex_);
  return page_;
}

void WifiMenu::reset_input_state() {
  pressed_key_ = -1;
  press_at_ = 0;
  hold_fired_ = false;
  last_repeat_ = 0;
  pending_key_ = -1;
  pending_idx_ = 0;
  pending_at_ = 0;
}

void WifiMenu::commit_pending_locked() {
  pending_key_ = -1;
  pending_idx_ = 0;
  pending_at_ = 0;
}

std::string& WifiMenu::active_text_locked() { return page_ == Page::Name ? name_ : password_; }

size_t WifiMenu::active_max_len_locked() const { return page_ == Page::Name ? 32u : 64u; }

void WifiMenu::add(botkins::Gadget&) {
  std::lock_guard<std::mutex> lock(mutex_);
  last_touch_ = std::chrono::steady_clock::now();
  standalone_list_ = false;
  direct_password_ = false;
  show_password_ = false;
  name_.clear();
  erase_password(password_);
  note_.clear();
  keys_ = kLower;
  reset_input_state();
  page_ = Page::Name;
}

void WifiMenu::password(botkins::Gadget&, const std::string& ssid) {
  std::lock_guard<std::mutex> lock(mutex_);
  last_touch_ = std::chrono::steady_clock::now();
  standalone_list_ = false;
  direct_password_ = true;
  show_password_ = false;
  name_ = ssid;
  erase_password(password_);
  note_.clear();
  keys_ = kLower;
  reset_input_state();
  page_ = Page::Password;
}

std::string WifiMenu::join_open(botkins::Gadget& gadget, const std::string& ssid) {
  std::lock_guard<std::mutex> lock(mutex_);
  last_touch_ = std::chrono::steady_clock::now();
  standalone_list_ = false;
  direct_password_ = false;
  show_password_ = false;
  name_ = ssid;
  erase_password(password_);
  note_.clear();
  reset_input_state();
  std::string empty;
  start(gadget, ssid, &empty);
  return note_;
}

std::string WifiMenu::join(botkins::Gadget& gadget, const std::string& ssid) {
  std::lock_guard<std::mutex> lock(mutex_);
  last_touch_ = std::chrono::steady_clock::now();
  standalone_list_ = false;
  direct_password_ = false;
  show_password_ = false;
  note_.clear();
  reset_input_state();
  start(gadget, ssid, nullptr);
  return note_;
}

void WifiMenu::list(botkins::Gadget& gadget) {
  page_ = Page::Networks;
  offset_ = 0;
  names_ = gadget.saved_networks(&current_);
  note_.clear();
  reset_input_state();
}

void WifiMenu::open(botkins::Gadget& gadget) {
  std::lock_guard<std::mutex> lock(mutex_);
  last_touch_ = std::chrono::steady_clock::now();
  standalone_list_ = true;
  direct_password_ = false;
  show_password_ = false;
  reset_input_state();
  const std::string state = gadget.network_trial()["state"].str();
  if (state == "trying" || state == "rolling-back") page_ = Page::Result;
  else list(gadget);
}

void WifiMenu::close_locked() {
  page_ = Page::Closed;
  standalone_list_ = false;
  direct_password_ = false;
  show_password_ = false;
  erase_password(password_);
  name_.clear();
  note_.clear();
  reset_input_state();
}

void WifiMenu::close() {
  std::lock_guard<std::mutex> lock(mutex_);
  close_locked();
}

void WifiMenu::expire() {
  std::lock_guard<std::mutex> lock(mutex_);
  if (page_ != Page::Closed && std::chrono::steady_clock::now() - last_touch_ > std::chrono::minutes(3)) close_locked();
}

void WifiMenu::start(botkins::Gadget& gadget, const std::string& ssid, const std::string* password) {
  note_ = gadget.try_network(ssid, password);
  if (note_.empty()) {
    erase_password(password_);
    show_password_ = false;
    reset_input_state();
    page_ = Page::Result;
  }
}

int WifiMenu::hit_test_locked(int x, int y, int pad) const {
  if (page_ != Page::Name && page_ != Page::Password) return -1;
  const bool password = page_ == Page::Password;
  if (header_box.hit(x, y, pad)) return kKeyBack;
  for (int i = 0; i < 12; ++i) {
    if (grid_box(i).hit(x, y, pad)) return i;
  }
  if (mode_box(password).hit(x, y, pad)) return kKeyMode;
  if (password && show_box.hit(x, y, pad)) return kKeyShow;
  if (submit_box(password).hit(x, y, pad)) return kKeySubmit;
  return -1;
}

void WifiMenu::activate_key_locked(int key, botkins::Gadget& gadget, int64_t now_ms) {
  note_.clear();
  if (key == kKeyBack) {
    commit_pending_locked();
    if (page_ == Page::Password) {
      erase_password(password_);
      show_password_ = false;
      if (direct_password_) close_locked();
      else {
        page_ = Page::Name;
        keys_ = kLower;
        reset_input_state();
      }
    } else if (standalone_list_) {
      list(gadget);
    } else {
      close_locked();
    }
    return;
  }
  if (key == kKeySubmit) {
    commit_pending_locked();
    if (page_ == Page::Name) {
      if (name_.empty()) note_ = "Enter a network name";
      else {
        page_ = Page::Password;
        show_password_ = false;
        keys_ = kLower;
        reset_input_state();
      }
    } else {
      start(gadget, name_, &password_);
    }
    return;
  }
  if (key == kKeyMode) {
    commit_pending_locked();
    if (keys_ == kLower || keys_ == kUpper) keys_ = kDigits;
    else if (keys_ == kDigits) keys_ = kSymbols;
    else keys_ = kLower;
    return;
  }
  if (key == kKeyShow && page_ == Page::Password) {
    show_password_ = !show_password_;
    return;
  }
  if (key == kKeyErase) {
    commit_pending_locked();
    pop_secure(active_text_locked());
    return;
  }
  if (key == kKeyShift && (keys_ == kLower || keys_ == kUpper || keys_ == kSymbols)) {
    commit_pending_locked();
    if (keys_ == kLower) keys_ = kUpper;
    else keys_ = kLower;
    return;
  }
  if (key < 0 || key >= 12) return;
  const KeyDef& def = keymap(keys_)[key];
  const std::string_view chars(def.chars);
  if (chars.empty()) return;
  std::string& text = active_text_locked();
  const size_t max_len = active_max_len_locked();
  if (chars.size() == 1) {
    commit_pending_locked();
    if (text.size() < max_len) text += chars[0];
    return;
  }
  if (pending_key_ == key && now_ms - pending_at_ < kMultiTapMs && !text.empty()) {
    pending_idx_ = (pending_idx_ + 1) % (int)chars.size();
    text.back() = chars[pending_idx_];
    pending_at_ = now_ms;
  } else {
    commit_pending_locked();
    if (text.size() < max_len) {
      text += chars[0];
      pending_key_ = key;
      pending_idx_ = 0;
      pending_at_ = now_ms;
    }
  }
}

bool WifiMenu::touch_down(int x, int y, botkins::Gadget&, int64_t now_ms) {
  std::lock_guard<std::mutex> lock(mutex_);
  if (page_ == Page::Closed) return false;
  last_touch_ = std::chrono::steady_clock::now();
  if (page_ != Page::Name && page_ != Page::Password) {
    pressed_key_ = -1;
    return false;
  }
  const int hit = hit_test_locked(x, y, kHitPad);
  pressed_key_ = hit;
  press_at_ = now_ms;
  hold_fired_ = false;
  last_repeat_ = 0;
  return hit >= 0;
}

bool WifiMenu::touch_move(int x, int y, int64_t) {
  std::lock_guard<std::mutex> lock(mutex_);
  if (pressed_key_ < 0 || (page_ != Page::Name && page_ != Page::Password)) return false;
  last_touch_ = std::chrono::steady_clock::now();
  const bool password = page_ == Page::Password;
  Box box{};
  if (pressed_key_ == kKeyBack) box = header_box;
  else if (pressed_key_ == kKeyMode) box = mode_box(password);
  else if (pressed_key_ == kKeyShow) box = show_box;
  else if (pressed_key_ == kKeySubmit) box = submit_box(password);
  else if (pressed_key_ >= 0 && pressed_key_ < 12) box = grid_box(pressed_key_);
  else return false;
  if (!box.hit(x, y, kMovePad)) {
    pressed_key_ = -1;
    hold_fired_ = false;
    return true;
  }
  return false;
}

bool WifiMenu::touch_up(int x, int y, botkins::Gadget& gadget, int64_t now_ms) {
  std::lock_guard<std::mutex> lock(mutex_);
  if (page_ == Page::Closed) return false;
  last_touch_ = std::chrono::steady_clock::now();
  if (page_ == Page::Result) {
    if (back_box.hit(x, y, kHitPad)) {
      if (standalone_list_) list(gadget);
      else close_locked();
      return true;
    }
    if (next_box.hit(x, y, kHitPad)) {
      close_locked();
      return true;
    }
    return false;
  }
  if (page_ == Page::Networks) {
    note_.clear();
    if (back_box.hit(x, y, kHitPad)) close_locked();
    else if (next_box.hit(x, y, kHitPad)) {
      name_.clear();
      erase_password(password_);
      show_password_ = false;
      direct_password_ = false;
      keys_ = kLower;
      reset_input_state();
      page_ = Page::Name;
    } else if (previous_box.hit(x, y, kHitPad) && offset_ >= kRows) {
      offset_ -= kRows;
    } else if (forward_box.hit(x, y, kHitPad) && offset_ + kRows < (int)names_.size()) {
      offset_ += kRows;
    } else {
      for (int i = 0; i < kRows && offset_ + i < (int)names_.size(); ++i) {
        if (list_row(i).hit(x, y, kHitPad)) {
          start(gadget, names_[offset_ + i], nullptr);
          break;
        }
      }
    }
    return true;
  }
  const int key = pressed_key_;
  const bool held = hold_fired_;
  pressed_key_ = -1;
  hold_fired_ = false;
  if (key < 0 || held) return true;
  activate_key_locked(key, gadget, now_ms);
  return true;
}

bool WifiMenu::tick(int64_t now_ms) {
  std::lock_guard<std::mutex> lock(mutex_);
  if (page_ != Page::Name && page_ != Page::Password) return false;
  bool changed = false;
  if (pending_key_ >= 0 && now_ms - pending_at_ >= kMultiTapMs) {
    commit_pending_locked();
    changed = true;
  }
  if (pressed_key_ >= 0 && !hold_fired_) {
    if (pressed_key_ == kKeyErase && now_ms - press_at_ >= kHoldEraseMs) {
      commit_pending_locked();
      pop_secure(active_text_locked());
      hold_fired_ = true;
      last_repeat_ = now_ms;
      changed = true;
    } else if (pressed_key_ >= 0 && pressed_key_ < 12) {
      const char digit = keymap(keys_)[pressed_key_].hold_digit;
      if (digit != '\0' && now_ms - press_at_ >= kHoldDigitMs) {
        commit_pending_locked();
        std::string& text = active_text_locked();
        if (text.size() < active_max_len_locked()) text += digit;
        hold_fired_ = true;
        changed = true;
      }
    }
  } else if (pressed_key_ == kKeyErase && hold_fired_ && now_ms - last_repeat_ >= kEraseRepeatMs) {
    pop_secure(active_text_locked());
    last_repeat_ = now_ms;
    changed = true;
  }
  return changed;
}

bool WifiMenu::active_input() {
  std::lock_guard<std::mutex> lock(mutex_);
  return (page_ == Page::Name || page_ == Page::Password) && (pressed_key_ >= 0 || pending_key_ >= 0);
}

void WifiMenu::tap(int x, int y, botkins::Gadget& gadget, int64_t now_ms) {
  const int64_t t = now_ms >= 0 ? now_ms : steady_ms();
  touch_down(x, y, gadget, t);
  touch_up(x, y, gadget, t);
}

WifiMenu::Shown WifiMenu::shown(botkins::Gadget& gadget) {
  std::lock_guard<std::mutex> lock(mutex_);
  Shown view;
  view.page = page_;
  view.keys = keys_;
  view.pressed = pressed_key_;
  view.pending = pending_key_;
  view.show_password = show_password_;
  view.note = note_;
  if (page_ == Page::Networks) {
    view.title = "Wi-Fi";
    view.current = current_;
    view.more = offset_ + kRows < (int)names_.size();
    for (int i = offset_; i < std::min(offset_ + kRows, (int)names_.size()); ++i) view.names.push_back(names_[i]);
    // The paint code doesn't need to know the page number, only whether Back is available.
    view.keys = offset_;
  } else if (page_ == Page::Name) {
    view.title = "Network";
    view.input = name_;
  } else if (page_ == Page::Password) {
    view.title = name_.empty() ? "Password" : name_;
    if (show_password_) {
      view.input = password_;
    } else if (!password_.empty()) {
      // Mask every committed character; briefly reveal only the uncommitted multi-tap character.
      if (pending_key_ >= 0) {
        view.input.assign(password_.size() - 1, '*');
        view.input += password_.back();
      } else {
        view.input.assign(password_.size(), '*');
      }
    }
  } else if (page_ == Page::Result) {
    view.title = "Wi-Fi";
    const auto trial = gadget.network_trial();
    view.state = trial["state"].str();
    view.fallback = trial["fallback"].str();
    view.input = trial["ssid"].str();
  }
  return view;
}

void WifiMenu::draw(botkins::Canvas& c, botkins::Faces& faces, const Shown& view) {
  const auto cream = botkins::hex(0xFFF8EA), muted = botkins::hex(0xB9AE9C), honey = botkins::hex(0xE8A945), tide = botkins::hex(0x6FA596);
  const auto card = botkins::hex(0x1B1715), card_pressed = botkins::hex(0x382F29), card_active = botkins::hex(0x2B241F);
  const auto primary_bg = botkins::hex(0x27483F), primary_pressed = botkins::hex(0x3A685B);
  const auto border_dim = botkins::hex(0x352E29);
  c.clear({});

  auto centered = [&](std::string value, Box b, int px, botkins::Rgb color, bool bold = false) {
    botkins::Type type;
    type.px = px;
    type.bold = bold;
    float width = c.measure(value, type);
    if (width > b.w - 10) {
      while (!value.empty() && c.measure(value + "...", type) > b.w - 10) {
        size_t end = value.size() - 1;
        while (end > 0 && ((unsigned char)value[end] & 0xC0) == 0x80) --end;
        value.resize(end);
      }
      value += "...";
      width = c.measure(value, type);
    }
    c.text(b.x + (b.w - width) / 2.0f, c.baseline(b.y, type, b.h), value.data(), value.size(), type, color);
  };

  auto bordered_rect = [&](Box b, int radius, botkins::Rgb fill_col, botkins::Rgb border_col, int t = 2) {
    c.fill_round_rect(b.x, b.y, b.w, b.h, radius, border_col);
    c.fill_round_rect(b.x + t, b.y + t, b.w - t * 2, b.h - t * 2, std::max(0, radius - t), fill_col);
  };

  auto button = [&](Box b, const std::string& words, bool primary = false, bool pressed = false, bool highlight = false, int px = 18) {
    const int radius = std::min(14, b.h / 2);
    const auto bg = primary ? (pressed ? primary_pressed : primary_bg) : (pressed ? card_pressed : highlight ? card_active : card);
    if (pressed || highlight) bordered_rect(b, radius, bg, pressed ? honey : tide, 2);
    else c.fill_round_rect(b.x, b.y, b.w, b.h, radius, bg);
    centered(words, b, px, highlight && !primary ? honey : cream, primary);
  };

  if (view.page == Page::Networks) {
    botkins::draw_nav_header(c, faces, "Wi-Fi", true);
    if (view.names.empty()) centered("No saved networks", list_row(0), 19, muted);
    for (int i = 0; i < (int)view.names.size(); ++i) {
      const bool current = view.names[i] == view.current;
      button(list_row(i), view.names[i] + (current ? "  (current)" : ""), current);
    }
    if (!view.note.empty()) centered(view.note, {47, 268, 372, 33}, 15, tide);
    if (view.keys > 0) button(previous_box, "Prev");
    if (view.more) button(forward_box, "More");
    button(back_box, "Close");
    button(next_box, "Add", true);
  } else if (view.page == Page::Name || view.page == Page::Password) {
    const bool password = view.page == Page::Password;
    // Truncate long SSID titles so the "< TITLE" header always fits cleanly inside the top arc.
    std::string header = view.title.empty() ? (password ? "Password" : "Network") : view.title;
    if (header.size() > 14) header = header.substr(0, 13) + "...";
    botkins::draw_nav_header(c, faces, header.c_str(), true);

    // Input field: always shows the tail of the typed text plus a honey cursor bar.
    bordered_rect(input_box, 14, card, view.pending >= 0 ? honey : border_dim, 2);
    if (!view.note.empty()) {
      centered(view.note, input_box, 17, honey);
    } else if (view.input.empty()) {
      centered(password ? "Enter password" : "Network name", input_box, 18, muted);
    } else {
      botkins::Type type;
      type.px = 21;
      std::string shown_text = view.input;
      const float avail = (float)input_box.w - 28.0f;
      if (c.measure(shown_text, type) > avail) {
        size_t start = 1;
        while (start < shown_text.size() && c.measure("..." + shown_text.substr(start), type) > avail) ++start;
        shown_text = "..." + shown_text.substr(start);
      }
      const float tx = input_box.x + 14.0f;
      const float ty = c.baseline(input_box.y, type, input_box.h);
      if (view.pending >= 0 && !shown_text.empty()) {
        // Highlight the uncommitted multi-tap character in honey so cycling is obvious.
        const std::string head = shown_text.substr(0, shown_text.size() - 1);
        const std::string tail = shown_text.substr(shown_text.size() - 1);
        c.text(tx, ty, head.data(), head.size(), type, cream);
        const float hx = tx + c.measure(head, type);
        c.text(hx, ty, tail.data(), tail.size(), type, honey);
        const float cx = hx + c.measure(tail, type) + 2.0f;
        c.fill_rect((int)cx, input_box.y + 11, 2, input_box.h - 22, honey);
      } else {
        c.text(tx, ty, shown_text.data(), shown_text.size(), type, cream);
        const float cx = tx + c.measure(shown_text, type) + 2.0f;
        c.fill_rect((int)cx, input_box.y + 11, 2, input_box.h - 22, honey);
      }
    }

    // 4x3 large Muse-style multi-tap grid.
    const auto& keys = keymap(view.keys);
    for (int i = 0; i < 12; ++i) {
      const Box b = grid_box(i);
      const KeyDef& def = keys[i];
      const bool pressed = view.pressed == i;
      const bool pending = view.pending == i;
      const bool caps_on = (i == kKeyShift && view.keys == kUpper);
      const auto bg = pressed ? card_pressed : pending ? card_active : card;
      if (pressed || pending || caps_on) bordered_rect(b, 14, bg, honey, 2);
      else c.fill_round_rect(b.x, b.y, b.w, b.h, 14, bg);
      if (def.sub[0] != '\0') {
        // Main letters centered + small hold-digit hint in top-right corner.
        botkins::Type main_type;
        main_type.px = (i == kKeySpace) ? 18 : 22;
        main_type.bold = (pending || pressed);
        const float mw = c.measure(def.label, main_type);
        c.text(b.x + (b.w - mw) / 2.0f - 4.0f, c.baseline(b.y + 2, main_type, b.h - 2), def.label, std::string_view(def.label).size(), main_type,
               pending ? honey : cream);

        botkins::Type sub_type;
        sub_type.px = 13;
        const float sw = c.measure(def.sub, sub_type);
        c.text(b.x + b.w - sw - 9.0f, c.baseline(b.y + 4, sub_type, 16), def.sub, std::string_view(def.sub).size(), sub_type, muted);
      } else {
        const int px = (view.keys == kDigits && i < 11) ? 24 : 20;
        const auto col = caps_on || pending ? honey : (i == kKeyErase ? muted : cream);
        centered(def.label, b, px, col, caps_on || pending);
      }
    }

    // Bottom inset row: Mode, optional Show/Hide, primary Next/Join.
    button(mode_box(password), mode_button_label(view.keys), false, view.pressed == kKeyMode, false, 17);
    if (password) {
      button(show_box, view.show_password ? "Hide" : "Show", false, view.pressed == kKeyShow, view.show_password, 17);
    }
    button(submit_box(password), password ? "Join" : "Next", true, view.pressed == kKeySubmit, false, 18);
  } else if (view.page == Page::Result) {
    botkins::draw_nav_header(c, faces, "Wi-Fi", false);
    centered(view.input, {55, 134, 356, 40}, 20, muted);
    const char* heading = "Joining...";
    const char* detail = "The previous network stays saved";
    if (view.state == "joined") {
      heading = "Connected";
      detail = "Network saved";
    } else if (view.state == "rolling-back") {
      heading = "Couldn't connect";
      detail = "Reconnecting to previous Wi-Fi...";
    } else if (view.state == "rolled-back") {
      heading = "Couldn't connect";
      detail = view.fallback == "on" ? "Back on previous Wi-Fi" : view.fallback == "unreachable" ? "Previous Wi-Fi is also unavailable" : "No previous Wi-Fi was saved";
    } else if (view.state == "cancelled") {
      heading = "Switch cancelled";
      detail = "Wi-Fi settings changed elsewhere";
    }
    centered(heading, {48, 190, 370, 50}, 27, cream, true);
    centered(detail, {48, 243, 370, 45}, 17, muted);
    button(back_box, "Networks");
    button(next_box, "Done", true);
  }
}

}  // namespace stopwatch
