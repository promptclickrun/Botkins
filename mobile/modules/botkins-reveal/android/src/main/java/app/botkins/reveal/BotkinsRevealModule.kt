package app.botkins.reveal

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.RectF
import android.graphics.Shader
import android.icu.text.BreakIterator
import android.text.Layout
import android.widget.TextView
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.views.ExpoView

class BotkinsRevealModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("BotkinsReveal")

    View(RevealView::class) {
      Prop("on") { view: RevealView, on: Boolean -> view.on = on }
      Prop("release") { view: RevealView, release: List<Double> -> view.release = release }
      OnViewDidUpdateProps { view: RevealView -> view.changed() }
    }
  }
}

/** How long one letter takes. REPLY_FADE.LETTER_MS in replyPace.ts. */
private const val LETTER = 350.0

/** Letters [from] to [to]: one starts every [pace] ms, from [start]. */
private data class Run(val from: Int, val to: Int, val start: Double, val pace: Double) {
  val end get() = start + (to - from) * pace + LETTER
}

/** New letters on one line, written in one direction. They start over [spread] ms from [start]. */
private class Piece(val box: RectF, val rtl: Boolean, val start: Double, val spread: Double)

/** Fades in the new letters of the React Native text inside it. See README.md. */
class RevealView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  var on = false
  /** When the first new letter starts (ms since 1970), ms between letters, and letters already seen when this view is new. */
  var release: List<Double> = emptyList()

  private var text: String? = null
  private var runs: List<Run> = emptyList()
  private var changed = false
  private var laidOut: Layout? = null
  private var pieces: List<Piece> = emptyList()

  private val shader = LinearGradient(0f, 0f, 1f, 0f, Color.BLACK, Color.TRANSPARENT, Shader.TileMode.CLAMP)
  private val matrix = Matrix()
  private val paint = Paint().apply { xfermode = PorterDuffXfermode(PorterDuff.Mode.DST_IN) }

  /** The text inside may change after this view's props in the same update. Both are there by the next draw. */
  fun changed() {
    changed = true
    invalidate()
  }

  // React Native sizes and places the text. ExpoView is a LinearLayout: its own layout would make the text 0 by 0.
  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) =
    setMeasuredDimension(MeasureSpec.getSize(widthMeasureSpec), MeasureSpec.getSize(heightMeasureSpec))

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) = Unit

  override fun onDetachedFromWindow() {
    runs = emptyList()
    super.onDetachedFromWindow()
  }

  override fun dispatchDraw(canvas: Canvas) {
    val child = getChildAt(0) as? TextView
    val layout = child?.layout
    if (layout == null) return super.dispatchDraw(canvas)
    val now = System.currentTimeMillis().toDouble()
    if (changed) {
      changed = false
      settle(layout.text.toString(), now)
      laidOut = null
    }
    if (runs.none { it.end > now }) {
      runs = emptyList()
      pieces = emptyList()
      return super.dispatchDraw(canvas)
    }
    if (laidOut !== layout) {
      laidOut = layout
      pieces = piecesOf(layout)
    }
    val x = (child.left + child.compoundPaddingLeft).toFloat()
    val y = (child.top + child.extendedPaddingTop).toFloat()
    val top = y + layout.getLineTop(layout.getLineForOffset(runs.first().from))
    val spill = 40 * resources.displayMetrics.density

    // The lines above are drawn as they are.
    canvas.save()
    canvas.clipRect(-spill, -spill, width + spill, top)
    super.dispatchDraw(canvas)
    canvas.restore()

    val layer = canvas.saveLayer(-spill, top, width + spill, height + spill, null)
    super.dispatchDraw(canvas)
    for (piece in pieces) {
      // Letters start one after the other and each fades for LETTER: across the line, a gradient moving at one speed.
      val width = piece.box.width()
      val soft = (width * LETTER / piece.spread).toFloat()
      val along = (width * (now - piece.start) / piece.spread).toFloat()
      if (along - soft >= width) continue
      if (piece.rtl) {
        matrix.setScale(-soft, 1f)
        matrix.postTranslate(x + piece.box.right - along + soft, 0f)
      } else {
        matrix.setScale(soft, 1f)
        matrix.postTranslate(x + piece.box.left + along - soft, 0f)
      }
      shader.setLocalMatrix(matrix)
      paint.shader = shader
      canvas.drawRect(x + piece.box.left, y + piece.box.top, x + piece.box.right, y + piece.box.bottom, paint)
    }
    canvas.restoreToCount(layer)
    postInvalidateOnAnimation()
  }

  private fun settle(next: String, now: Double) {
    val before = text
    text = next
    if (!on) {
      runs = emptyList()
      return
    }
    if (before == next) return
    var same = if (before != null) next.commonPrefixWith(before).length
      else if (release.size == 3) release[2].toInt().coerceIn(0, next.length) else next.length
    if (same in 1 until next.length) {
      val from = maxOf(0, same - 40)
      val near = BreakIterator.getCharacterInstance().apply { setText(next.substring(from, minOf(next.length, same + 40))) }
      if (!near.isBoundary(same - from)) same = from + near.preceding(same - from)
    }
    val kept = runs.filter { it.from < same && it.end > now }.map { it.copy(to = minOf(it.to, same)) }
    if (same == next.length || release.size != 3) {
      runs = kept
      return
    }
    // A changed clock must not hold letters back.
    val start = release[0].coerceIn(now - 2000, now + 600)
    val after = kept.lastOrNull()?.let { it.start + (it.to - it.from) * it.pace } ?: 0.0
    runs = kept + Run(same, next.length, maxOf(start, minOf(after, now + 450)), maxOf(0.0, release[1]))
  }

  private fun piecesOf(layout: Layout): List<Piece> {
    val out = mutableListOf<Piece>()
    val length = layout.text.length
    for (run in runs) {
      if (run.from >= length) continue
      for (line in layout.getLineForOffset(run.from)..layout.getLineForOffset(minOf(run.to, length))) {
        val end = minOf(run.to, layout.getLineVisibleEnd(line))
        var from = maxOf(run.from, layout.getLineStart(line))
        while (from < end) {
          val rtl = layout.isRtlCharAt(from)
          var to = from + 1
          while (to < end && layout.isRtlCharAt(to) == rtl) to++
          val box = boxOf(layout, line, from, to, rtl)
          if (box.width() > 0) out += Piece(box, rtl, run.start + (from - run.from) * run.pace, maxOf(1.0, (to - from) * run.pace))
          from = to
        }
      }
    }
    return out
  }

  private fun boxOf(layout: Layout, line: Int, from: Int, to: Int, rtl: Boolean): RectF {
    val spill = 40 * resources.displayMetrics.density
    val box = RectF()
    if (layout.getLineForOffset(to) == line) {
      val path = Path()
      layout.getSelectionPath(from, to, path)
      path.computeBounds(box, true)
    } else {
      // The offset after a line without a space at its end belongs to the next line.
      val at = layout.getPrimaryHorizontal(from)
      if (rtl) box.set(layout.getLineLeft(line), 0f, at, 0f) else box.set(at, 0f, layout.getLineRight(line), 0f)
    }
    // The ends of the line reach a little past the text, for italics.
    if (box.width() > 0) {
      if (box.left <= layout.getLineLeft(line) + 1) box.left -= spill / 5
      if (box.right >= layout.getLineRight(line) - 1) box.right += spill / 5
    }
    box.top = layout.getLineTop(line).toFloat()
    box.bottom = layout.getLineBottom(line) + if (line == layout.lineCount - 1) spill else 0f
    return box
  }
}
