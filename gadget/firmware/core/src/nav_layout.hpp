// The menus' geometry and colours (botkins/nav.hpp), shared by the gestures (nav.cpp) and the
// drawing (nav_draw.cpp). Design units: a 466-pixel round screen, scaled to the canvas. The list's
// measures are Muse's (muse_settings_ui.c): a 330-wide column (the chord at its first card less 14 a
// side), cards 58 high with a radius of 18, 10 apart from 84 down, 16 inside, a 24 icon and a 12 gap,
// the title's capitals at 42, and a quarter of the screen's height left under the last card.
#pragma once
#include "botkins/draw.hpp"

namespace botkins {
namespace nav_layout {

constexpr float kSize = 466;
constexpr float kListTop = 84;       // the first card's top, unscrolled
constexpr float kClipTop = 76;       // the list is cut here, under the title
constexpr float kHeaderTop = 12, kHeaderBottom = 74;  // a sub-page's back target: 62 tall, the whole width
constexpr float kTitleMid = 50;      // the title's capitals are centred here (their top near 42)
constexpr float kCardW = 330, kCardX = (kSize - kCardW) / 2;
constexpr float kRowH = 58, kGap = 10, kRadius = 18, kPad = 16, kIcon = 24, kIconGap = 12;
constexpr float kSliderH = 98;       // a slider's card: its label and value, then the track
constexpr float kHeroH = 120;        // the battery's large percent and bar
constexpr float kSectionH = 30, kSectionLead = 18, kSectionGap = 2;  // a section's small capitals over its cards
constexpr float kBottomPad = kSize / 4;  // the last card scrolls up into the wide middle
constexpr float kTrackX0 = kCardX + 26, kTrackX1 = kCardX + kCardW - 26;  // a slider's track ends
constexpr float kTrackDy = 70;       // the track's centre below the slider card's top
constexpr float kDotY = 446, kDotD = 8, kDotPitch = 20;  // the page dots
constexpr int kBatteryLow = 15;

constexpr Rgb kBlack = hex(0x000000), kCream = hex(0xFFF8EA), kMuted = hex(0xB9AE9C), kHoney = hex(0xE8A945), kClay = hex(0xE07A55),
              kTide = hex(0x6FA596), kCard = hex(0x1B1715), kCardPressed = hex(0x2F2824), kDotOff = hex(0x46403B), kTrackOff = hex(0x3A332E),
              kToggleOff = hex(0x46403B);

#define NAV_ICON(body)                                                                                                                           \
  "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\" width=\"24\" height=\"24\"><g fill=\"none\" stroke=\"#fff\" stroke-width=\"2\" " \
  "stroke-linecap=\"round\" stroke-linejoin=\"round\">" body "</g></svg>"
inline constexpr char kIconChat[] = NAV_ICON("<path d=\"M4 5h16v11H9l-5 4V5z\"/><path d=\"M12 8v5M9.5 10.5h5\"/>");
inline constexpr char kIconSpeaker[] = NAV_ICON("<path d=\"M4 9v6h4l5 4V5L8 9H4z\"/><path d=\"M16 9a4 4 0 0 1 0 6\"/><path d=\"M18.5 6.5a7.5 7.5 0 0 1 0 11\"/>");
inline constexpr char kIconSun[] = NAV_ICON("<circle cx=\"12\" cy=\"12\" r=\"4\"/><path d=\"M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4\"/>");
inline constexpr char kIconWifi[] = NAV_ICON("<path d=\"M5 12.5a10 10 0 0 1 14 0\"/><path d=\"M2 9a15 15 0 0 1 20 0\"/><path d=\"M8.5 16a5 5 0 0 1 7 0\"/><path d=\"M12 19.5h.01\"/>");
inline constexpr char kIconBattery[] = NAV_ICON("<rect x=\"2.5\" y=\"7\" width=\"17\" height=\"10\" rx=\"2\"/><path d=\"M22 11v2\"/><path d=\"M6 10.5v3M9.5 10.5v3\"/>");
inline constexpr char kIconInfo[] = NAV_ICON("<circle cx=\"12\" cy=\"12\" r=\"9\"/><path d=\"M12 11v5M12 8h.01\"/>");
inline constexpr char kIconPower[] = NAV_ICON("<path d=\"M12 3v8\"/><path d=\"M6.34 6.34a8 8 0 1 0 11.32 0\"/>");
inline constexpr char kIconMic[] = NAV_ICON("<rect x=\"9\" y=\"3\" width=\"6\" height=\"11\" rx=\"3\"/><path d=\"M5 11a7 7 0 0 0 14 0M12 18v3\"/>");
inline constexpr char kIconMicOff[] = NAV_ICON("<rect x=\"9\" y=\"3\" width=\"6\" height=\"11\" rx=\"3\"/><path d=\"M5 11a7 7 0 0 0 14 0M12 18v3M4 4l16 16\"/>");
inline constexpr char kIconPlus[] = NAV_ICON("<path d=\"M12 5v14M5 12h14\"/>");
inline constexpr char kIconBolt[] = NAV_ICON("<path d=\"M13 3L6 13h5l-1 8 7-10h-5l1-8z\"/>");
inline constexpr char kIconPlug[] = NAV_ICON("<path d=\"M9 3v5M15 3v5\"/><path d=\"M6 8h12v3a6 6 0 0 1-12 0V8z\"/><path d=\"M12 17v4\"/>");
inline constexpr char kIconComputer[] = NAV_ICON("<rect x=\"3\" y=\"4\" width=\"18\" height=\"12\" rx=\"2\"/><path d=\"M8 20h8M12 16v4\"/>");
inline constexpr char kIconChip[] = NAV_ICON("<rect x=\"6\" y=\"6\" width=\"12\" height=\"12\" rx=\"2\"/><path d=\"M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4\"/>");
inline constexpr char kIconTag[] = NAV_ICON("<path d=\"M3 12V4h8l10 10-8 8L3 12z\"/><path d=\"M7.5 7.5h.01\"/>");
inline constexpr char kIconMoon[] = NAV_ICON("<path d=\"M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z\"/>");
inline constexpr char kIconRestart[] = NAV_ICON("<path d=\"M20 12a8 8 0 1 1-2.34-5.66\"/><path d=\"M20 4v5h-5\"/>");
inline constexpr char kIconCheck[] = NAV_ICON("<path d=\"M5 12.5l4.5 4.5L19 7.5\"/>");
inline constexpr char kIconChevronRight[] = NAV_ICON("<path d=\"M9.5 6l6 6-6 6\"/>");
inline constexpr char kIconChevronLeft[] = NAV_ICON("<path d=\"M14.5 6l-6 6 6 6\"/>");
#undef NAV_ICON

}  // namespace nav_layout
}  // namespace botkins
