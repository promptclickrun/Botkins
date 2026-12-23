# Botkins Reveal

A view around one React Native `Text`. When the text grows, its new letters fade in along the reading order as a soft moving edge (Settings › Chat › Animate replies). `desktop/src/shared/replyPace.ts` decides when text comes and how fast its letters start. `src/ui/Reveal.tsx` is the JavaScript side.

The text is laid out in its final place before anything fades, so nothing reflows. Only lines with new letters are masked. Letters settle after 0.35 s and the mask goes away.

- **iOS** masks the paragraph with one gradient layer per line of new letters. Core Animation moves the gradients. The app does no work per frame.
- **Android** draws the lines with new letters through a gradient in `dispatchDraw`, and asks for another frame only while a letter is still fading. A view that isn't drawn asks for none.

JavaScript runs once for each piece of text, never per frame. The start times are absolute, so new text never restarts letters on their way.

An app built without this module shows the paced text without the fade.

The look follows [Hermex](https://github.com/uzairansaruzi/hermex)'s streamed text fade (MIT). None of its code is here.
