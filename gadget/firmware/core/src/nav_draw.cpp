// The menus drawn (botkins/nav.hpp): a page's title and its column of cards, the page dots, and
// two pages side by side while sliding, copied a row at a time from two offscreen surfaces.
#include <algorithm>
#include <cmath>
#include <cstring>
#include <string>

#include "botkins/nav.hpp"
#include "nav_layout.hpp"

namespace botkins {

using namespace nav_layout;

namespace {

const char kEllipsis[] = "\xE2\x80\xA6";

/** The design's units on this canvas (as home.cpp's Frame). */
struct Units {
  float s, ox, oy;
  explicit Units(const Canvas& c) : s((float)std::min(c.width(), c.height()) / kSize), ox((c.width() - kSize * s) / 2), oy((c.height() - kSize * s) / 2) {}
  float x(float v) const { return ox + v * s; }
  float y(float v) const { return oy + v * s; }
  Type type(Typeface face, float size, bool bold = false, bool caps = false, float tracking = 0) const {
    Type t;
    t.face = face, t.bold = bold, t.caps = caps;
    t.px = std::max(size * s, std::min(size, 9.0f));
    t.tracking = tracking * s;
    return t;
  }
};

/** `text` cut to `width` pixels, ending in "…" when it was cut; never wrapped. */
std::string fit(Canvas& c, const std::string& text, const Type& type, float width) {
  if (width <= 0) return std::string();
  if (c.measure(text, type) <= width) return text;
  const float room = width - c.measure(kEllipsis, 3, type);
  size_t end = text.size();
  while (end > 0) {
    do end--;
    while (end > 0 && ((unsigned char)text[end] & 0xC0) == 0x80);
    if (c.measure(text.data(), end, type) <= room) break;
  }
  while (end > 0 && text[end - 1] == ' ') end--;
  return end ? text.substr(0, end) + kEllipsis : std::string();
}

/** The cap height of the sans, as a share of its size (Open Sans: 1462 of 2048). */
constexpr float kCaps = 0.714f;
/** The baseline that centres capitals of `type` on canvas row `mid`. */
float caps_baseline(const Type& type, float mid) { return mid + type.px * kCaps / 2; }

void icon(Canvas& c, Faces& faces, const Units& u, const char* svg, float cx, float cy, float size, Rgb color) {
  const int px = std::max(8, (int)std::lround(size * u.s));
  const uint8_t* mask = faces.icon(svg, px);
  c.blit_mask((int)std::lround(u.x(cx) - px / 2.0f), (int)std::lround(u.y(cy) - px / 2.0f), mask, px, px, px, color);
}

Rgb mix(Rgb a, Rgb b, float t) {
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Rgb{(uint8_t)std::lround(a.r + (b.r - a.r) * t), (uint8_t)std::lround(a.g + (b.g - a.g) * t), (uint8_t)std::lround(a.b + (b.b - a.b) * t)};
}

const char* title_of(Page p) {
  switch (p) {
    case Page::Settings: return "Settings";
    case Page::Sound: return "Sound";
    case Page::Display: return "Display";
    case Page::Wifi: return "Wi-Fi";
    case Page::Battery: return "Battery";
    case Page::Status: return "Status";
    case Page::Power: return "Power";
    default: return "";
  }
}

void header(Canvas& c, Faces& faces, const char* title, bool back, bool pressed) {
  const Units u(c);
  const Type t = u.type(Typeface::Sans, 20, true, true, 3);
  const float tw = c.measure(title, std::strlen(title), t) / u.s;
  const float chevron = back ? 22 : 0, gap = back ? 6 : 0;
  const float total = chevron + gap + tw, left = kSize / 2 - total / 2;
  if (pressed) c.fill_round_rect(u.x(left - 18), u.y(kTitleMid - 22), (total + 36) * u.s, 44 * u.s, 22 * u.s, kCardPressed);
  if (back) icon(c, faces, u, kIconChevronLeft, left + chevron / 2, kTitleMid, 22, kHoney);
  c.text(u.x(left + chevron + gap), caps_baseline(t, u.y(kTitleMid)), title, std::strlen(title), t, kHoney);
}

/** One row of a list page with its top at design row `top` (scroll applied). */
void row(Canvas& c, Faces& faces, const Units& u, const NavRow& r, float top, bool pressed, bool dragging) {
  using K = NavRow::Kind;
  const float x0 = kCardX, w = kCardW;
  if (r.kind == K::Section) {
    const Type t = u.type(Typeface::Sans, 13, true, true, 1.6f);
    c.text(u.x(x0 + kPad), caps_baseline(t, u.y(top + r.h / 2 + 2)), r.label.data(), r.label.size(), t, kMuted);
    return;
  }
  if (r.kind == K::Note) {
    const Type t = u.type(Typeface::Sans, 17);
    const std::string shown = fit(c, r.label, t, w * u.s);
    const float tw = c.measure(shown, t);
    c.text(u.x(kSize / 2) - tw / 2, c.baseline(u.y(top), t, r.h * u.s), shown.data(), shown.size(), t, kMuted);
    return;
  }
  if (r.kind == K::Hero) {
    // The battery: a large percent (a bolt before it while charging) and a bar under it.
    const Type big = u.type(Typeface::Serif, 50);
    const float tw = c.measure(r.label, big) / u.s, bolt = r.bolt ? 30 : 0, total = tw + (bolt ? bolt + 6 : 0);
    float x = kSize / 2 - total / 2;
    if (bolt) {
      icon(c, faces, u, kIconBolt, x + bolt / 2, top + 36, bolt, kHoney);
      x += bolt + 6;
    }
    c.text(u.x(x), caps_baseline(big, u.y(top + 36)), r.label.data(), r.label.size(), big, r.tone);
    const float bx = x0 + 24, bw = w - 48, by = top + 82, bh = 14;
    c.fill_round_rect(u.x(bx), u.y(by), bw * u.s, bh * u.s, bh / 2 * u.s, kCard);
    if (r.arg > 0) c.fill_round_rect(u.x(bx), u.y(by), std::max(bh, bw * r.arg / 100.0f) * u.s, bh * u.s, bh / 2 * u.s, r.tone);
    return;
  }
  c.fill_round_rect(u.x(x0), u.y(top), w * u.s, r.h * u.s, kRadius * u.s, pressed ? kCardPressed : kCard);
  const float mid = r.kind == K::Slider ? top + 29 : top + r.h / 2;
  float left = x0 + kPad;
  const float right = x0 + w - kPad;
  if (r.icon) {
    icon(c, faces, u, r.icon, left + kIcon / 2, mid, kIcon, r.label_toned ? r.tone : kHoney);
    left += kIcon + kIconGap;
  }
  // What sits at the right: a chevron, a switch, a check, or nothing; then the value before it.
  float value_right = right;
  if (r.kind == K::Link) {
    icon(c, faces, u, kIconChevronRight, right - 8, mid, 18, kMuted);
    value_right = right - 22;
  } else if (r.kind == K::Toggle) {
    const float tw = 50, th = 30, tx = right - tw, ty = mid - th / 2;
    c.fill_round_rect(u.x(tx), u.y(ty), tw * u.s, th * u.s, th / 2 * u.s, r.on ? kTide : kToggleOff);
    const float knob = th / 2 - 3, kx = r.on ? tx + tw - th / 2 : tx + th / 2;
    c.fill_circle(u.x(kx), u.y(mid), knob * u.s, r.on ? kCream : kMuted);
    value_right = tx - 12;
  } else if (r.kind == K::Option) {
    if (r.on) icon(c, faces, u, kIconCheck, right - 12, mid, 24, kHoney);
    value_right = right - 30;
  }
  const Type label = u.type(Typeface::Sans, 20), value = u.type(Typeface::Sans, 16);
  const float room = (value_right - left) * u.s;
  // The label first, leaving the value at least a little room; the value takes the rest.
  const float value_w = r.value.empty() ? 0 : c.measure(r.value, value);
  const float label_room = r.value.empty() ? room : std::max(room * 0.55f, room - value_w - 12 * u.s);
  const std::string shown_label = fit(c, r.label, label, label_room);
  const float lw = c.measure(shown_label, label);
  const Rgb label_tone = r.label_toned ? r.tone : (r.kind == K::Option && r.on ? kCream : kCream);
  c.text(u.x(left), caps_baseline(label, u.y(mid)), shown_label.data(), shown_label.size(), label, label_tone);
  if (!r.value.empty()) {
    const float bolt = r.bolt ? 16 * u.s : 0;
    const std::string shown = fit(c, r.value, value, room - lw - 12 * u.s - (bolt ? bolt + 3 * u.s : 0));
    const float vw = c.measure(shown, value);
    const float vx = u.x(value_right) - vw;
    if (bolt) icon(c, faces, u, kIconBolt, (vx - 3 * u.s - bolt / 2 - u.ox) / u.s, mid, 16, kHoney);
    c.text(vx, caps_baseline(value, u.y(mid)), shown.data(), shown.size(), value, r.tone);
  }
  if (r.kind == K::Slider) {
    const float ty = top + kTrackDy, th = 8;
    const float t = r.hi > r.lo ? (float)(r.arg - r.lo) / (float)(r.hi - r.lo) : 0;
    const float tx = kTrackX0 + (kTrackX1 - kTrackX0) * std::max(0.0f, std::min(1.0f, t));
    c.fill_round_rect(u.x(kTrackX0), u.y(ty - th / 2), (kTrackX1 - kTrackX0) * u.s, th * u.s, th / 2 * u.s, kTrackOff);
    c.fill_round_rect(u.x(kTrackX0), u.y(ty - th / 2), std::max(th, tx - kTrackX0) * u.s, th * u.s, th / 2 * u.s, kHoney);
    const float knob = dragging ? 15 : 12;
    c.fill_circle(u.x(tx), u.y(ty), knob * u.s, kCream);
  }
}

/** A list's scroll in whole pixels (every frame of a scroll lands on the same pixels as a page drawn still). */
float whole_scroll(const Units& u, float scroll) { return std::lround(scroll * u.s) / u.s; }

/** The fade under the title, over rows the list already filled. */
void fade(Canvas& c, const Units& u) {
  const int y0 = (int)std::floor(u.y(kClipTop)), n = std::max(2, (int)std::lround(14 * u.s));
  const int x0 = (int)std::floor(u.x(kCardX)), x1 = (int)std::ceil(u.x(kCardX + kCardW));
  for (int y = y0; y < y0 + n; y++) {
    const int alpha = 255 - 255 * (y - y0 + 1) / (n + 1);
    for (int x = x0; x < x1; x++) c.blend(x, y, kBlack, alpha);
  }
}
int fade_end(const Units& u) { return (int)std::floor(u.y(kClipTop)) + std::max(2, (int)std::lround(14 * u.s)); }

void list_page(Canvas& c, Faces& faces, const NavFrame& f, Page p, int pressed, bool back_pressed, bool dots) {
  const Units u(c);
  c.clear(kBlack);
  const std::vector<NavRow> rows = nav_rows(p, f);
  const float scroll = whole_scroll(u, f.scroll[(int)p]);
  c.set_clip(0, (int)std::floor(u.y(kClipTop)), c.width(), c.height());
  for (size_t i = 0; i < rows.size(); i++) {
    const float top = kListTop + rows[i].y - scroll;
    if (top > kSize || top + rows[i].h < kClipTop) continue;
    row(c, faces, u, rows[i], top, (int)i == pressed, (int)i == f.slider && p == f.page);
  }
  c.reset_clip();
  // Cards scrolled up under the title fade out over a few rows instead of ending in a hard line.
  if (scroll > 0) fade(c, u);
  header(c, faces, title_of(p), p != Page::Settings, back_pressed);
  if (dots) draw_page_dots(c, 1);
}

/** Rows [y0, y1) of a list page drawn again (black, then the cards there): under the dots, a slider. */
void list_band(Canvas& c, Faces& faces, const NavFrame& f, Page p, int y0, int y1, int only = -1) {
  const Units u(c);
  const std::vector<NavRow> rows = nav_rows(p, f);
  const float scroll = whole_scroll(u, f.scroll[(int)p]);
  y0 = std::max(y0, (int)std::floor(u.y(kClipTop)));
  if (y1 <= y0) return;
  c.set_clip(0, y0, c.width(), y1);
  c.fill_rect(0, y0, c.width(), y1 - y0, kBlack);
  for (size_t i = 0; i < rows.size(); i++) {
    if (only >= 0 && (int)i != only) continue;
    const float top = kListTop + rows[i].y - scroll;
    row(c, faces, u, rows[i], top, false, (int)i == f.slider && p == f.page);
  }
  c.reset_clip();
}

}  // namespace

void draw_page_dots(Canvas& c, float settings) {
  const Units u(c);
  for (int i = 0; i < 2; i++) {
    const float on = i == 0 ? 1 - settings : settings;
    c.fill_circle(u.x(kSize / 2 + (i - 0.5f) * kDotPitch), u.y(kDotY), kDotD / 2 * u.s, mix(kDotOff, kCream, on));
  }
}

void draw_nav_header(Canvas& canvas, Faces& faces, const char* title, bool back) { header(canvas, faces, title, back, false); }

void NavRenderer::page(Canvas& c, Faces& faces, const NavFrame& f, Page p, const View& view, const HomeOptions& home, int pressed, bool back) {
  if (p == Page::Home) {
    draw_home(c, view, faces, home);
    return;
  }
  list_page(c, faces, f, p, pressed, back, false);
}

void NavRenderer::slide_row(uint16_t* d, const uint16_t* a, const uint16_t* b, int w, int shift, int dir) {
  if (dir > 0) {  // the old page moves left, the new one follows from the right
    if (w - shift > 0) std::memcpy(d, a + shift, (size_t)(w - shift) * 2);
    if (shift > 0) std::memcpy(d + (w - shift), b, (size_t)shift * 2);
  } else {  // the old page moves right, the one under it comes back from the left
    if (shift > 0) std::memcpy(d, b + (w - shift), (size_t)shift * 2);
    if (w - shift > 0) std::memcpy(d + shift, a, (size_t)(w - shift) * 2);
  }
}

void NavRenderer::scroll_row(uint16_t* d, const Result& r, int y, int w) {
  const int at = y + r.offset;
  if (at >= 0 && at < r.content_rows) std::memcpy(d, r.content + (size_t)at * w, (size_t)w * 2);
  else std::memset(d, 0, (size_t)w * 2);  // black, as the canvas packs it either way round
}

NavRenderer::Result NavRenderer::render(Canvas& canvas, Faces& faces, const NavFrame& f, const View& view, const HomeOptions& home) {
  Result out;
  out.y0 = 0, out.y1 = canvas.height();
  const int w = canvas.width(), h = canvas.height();
  uint16_t* const target = canvas.pixels();
  const Units u(canvas);

  if (f.sliding && surface_[0] && surface_[1]) {
    out.kind = Result::Kind::Composite;
    const bool tiles = (f.page == Page::Home && f.to == Page::Settings) || (f.page == Page::Settings && f.to == Page::Home);
    const Page pages[2] = {f.page, f.to};
    // Home is the slow one to draw (its Botkin): one already in a surface, or on the panel, is kept.
    auto home_in = [&](int i) { return key_[i].valid && key_[i].page == Page::Home && key_[i].view == view.revision; };
    for (int i = 0; i < 2; i++)
      if (pages[i] == Page::Home && !home_in(i) && home_in(1 - i)) {
        std::swap(surface_[0], surface_[1]);
        std::swap(key_[0], key_[1]);
        break;
      }
    // Each page of the slide is drawn once, when the slide starts, and copied from then on.
    for (int i = 0; i < 2; i++) {
      Key k;
      k.valid = true, k.page = pages[i], k.revision = f.slide_id, k.view = pages[i] == Page::Home ? view.revision : 0;
      if (key_[i].valid && key_[i].page == k.page && (key_[i].revision == f.slide_id || (k.page == Page::Home && key_[i].view == view.revision))) {
        key_[i].revision = f.slide_id;
        continue;
      }
      canvas.set_pixels(surface_[i]);
      const bool on_panel = last_.valid && last_.page == pages[i] && (pages[i] == Page::Home || i == 0);
      if (on_panel) {
        // On the panel already (a page left keeps its pressed card): copied, its dots taken off if they
        // must stay put while the pages move.
        std::memcpy(surface_[i], target, (size_t)w * h * 2);
        const int d0 = (int)std::floor(u.y(kDotY - kDotD)), d1 = (int)std::ceil(u.y(kDotY + kDotD));
        if (pages[i] == Page::Home) canvas.fill_rect(0, d0, w, d1 - d0, kBlack);
        else if (pages[i] == Page::Settings && tiles) list_band(canvas, faces, f, Page::Settings, d0, d1);
      } else if (pages[i] == Page::Home) {
        draw_home(canvas, view, faces, home);
      } else {
        list_page(canvas, faces, f, pages[i], -1, false, pages[i] == Page::Settings && !tiles);
      }
      canvas.set_pixels(target);
      key_[i] = k;
      out.pages_drawn = true;
    }
    const int shift = std::max(0, std::min(w, (int)std::lround(f.progress * w)));
    out.from = surface_[0], out.to = surface_[1], out.shift = shift, out.dir = f.dir;
    int y0 = 0, y1 = h;
    if (deferred_) {  // only the dots' rows here; the board's flush takes the rest from the surfaces
      out.deferred = true;
      y0 = y1 = 0;
      if (tiles) y0 = std::max(0, (int)std::floor(u.y(kDotY - kDotD))), y1 = std::min(h, (int)std::ceil(u.y(kDotY + kDotD)));
    }
    for (int y = y0; y < y1; y++)
      slide_row(target + (size_t)y * w, surface_[0] + (size_t)y * w, surface_[1] + (size_t)y * w, w, shift, f.dir);
    if (tiles) draw_page_dots(canvas, f.page == Page::Home ? f.progress : 1 - f.progress);
    out.y0 = y0, out.y1 = y1;
    last_ = Key();
    head_key_ = Key();
    return out;
  }

  const Page shown = f.sliding ? (f.progress >= 0.5f ? f.to : f.page) : f.page;
  Key k;
  k.valid = true, k.page = shown, k.revision = f.revision, k.view = shown == Page::Home ? view.revision : 0;
  k.scroll = shown == Page::Home ? 0 : whole_scroll(u, f.scroll[(int)shown]);
  k.pressed = f.pressed + (f.back_pressed ? 1000 : 0);

  // A list in motion: its cards drawn once into the tall surface, each frame its rows at the scroll.
  if (!f.sliding && shown != Page::Home && tall_ && (f.scrolling || f.moving) && f.pressed < 0 && f.slider < 0) {
    const std::vector<NavRow> rows = nav_rows(shown, f);
    const float origin = u.oy + kListTop * u.s;  // the list's top on screen at no scroll
    const int base = (int)std::floor(origin);
    const int content_rows = (int)std::ceil((origin - base) + nav_content_height(rows) * u.s) + 1;
    if (content_rows <= tall_rows_) {
      Key ck;
      ck.valid = true, ck.page = shown, ck.revision = f.revision;
      if (!(tall_key_ == ck)) {
        // In screen-sized pieces, with the canvas over each in turn: the cards' pixels as a still page has them.
        for (int top = 0; top < content_rows; top += h) {
          canvas.set_pixels(tall_ + (size_t)top * w);
          canvas.clear(kBlack);
          for (size_t i = 0; i < rows.size(); i++) {
            const float px = (origin - base) + rows[i].y * u.s - top;  // the card's top in this piece
            if (px > h || px + rows[i].h * u.s < 0) continue;
            row(canvas, faces, u, rows[i], (px - u.oy) / u.s, false, false);
          }
        }
        canvas.set_pixels(target);
        tall_key_ = ck;
        out.pages_drawn = true;
      }
      out.kind = Result::Kind::Scroll;
      out.content = tall_, out.content_rows = content_rows;
      const float scroll = whole_scroll(u, f.scroll[(int)shown]);
      out.offset = (int)std::lround(scroll * u.s) - base;
      // The canvas's own rows: the title over black, the fade under it, and the dots on Settings.
      const int top_end = std::min(h, fade_end(u)), clip = (int)std::floor(u.y(kClipTop));
      if (!(head_key_ == ck)) {  // the title over black: the same each frame of a scroll
        canvas.fill_rect(0, 0, w, clip, kBlack);
        header(canvas, faces, title_of(shown), shown != Page::Settings, false);
        head_key_ = ck;
      }
      for (int y = clip; y < top_end; y++) scroll_row(target + (size_t)y * w, out, y, w);
      if (scroll > 0) fade(canvas, u);
      out.y0 = 0, out.y1 = top_end;
      if (shown == Page::Settings) {
        out.y2 = std::max(top_end, (int)std::floor(u.y(kDotY - kDotD))), out.y3 = std::min(h, (int)std::ceil(u.y(kDotY + kDotD)));
        for (int y = out.y2; y < out.y3; y++) scroll_row(target + (size_t)y * w, out, y, w);
        draw_page_dots(canvas, 1);
      }
      if (!deferred_) {
        for (int y = top_end; y < h; y++)
          if (y < out.y2 || y >= out.y3) scroll_row(target + (size_t)y * w, out, y, w);
      } else {
        out.deferred = true;
      }
      last_ = k;
      last_slider_ = -1;
      return out;
    }
  }

  // Only a dragged slider moved: draw its card alone and send its rows.
  if (!f.sliding && k == last_ && f.slider >= 0 && last_slider_ == f.slider) {
    const std::vector<NavRow> rows = nav_rows(shown, f);
    if (f.slider < (int)rows.size()) {
      const NavRow& r = rows[f.slider];
      const float top = kListTop + r.y - whole_scroll(u, f.scroll[(int)shown]);
      const int y0 = std::max((int)std::floor(u.y(std::max(top, kClipTop))), 0);
      const int y1 = std::min((int)std::ceil(u.y(top + r.h)) + 1, h);
      list_band(canvas, faces, f, shown, y0, y1, f.slider);
      out.kind = Result::Kind::Band;
      out.y0 = y0, out.y1 = std::max(y0, y1);
      return out;
    }
  }
  head_key_ = Key();
  if (shown == Page::Home) {
    draw_home(canvas, view, faces, home);
    draw_page_dots(canvas, 0);
  } else {
    list_page(canvas, faces, f, shown, f.sliding ? -1 : f.pressed, !f.sliding && f.back_pressed, shown == Page::Settings);
  }
  last_ = k;
  last_slider_ = f.slider;
  return out;
}

}  // namespace botkins
