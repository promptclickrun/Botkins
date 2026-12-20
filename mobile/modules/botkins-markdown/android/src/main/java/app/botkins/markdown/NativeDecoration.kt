package app.botkins.markdown

import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Typeface
import android.text.Editable
import android.text.Spanned
import android.text.TextPaint
import android.text.style.MetricAffectingSpan
import android.text.style.ReplacementSpan
import android.view.KeyEvent
import android.view.ViewGroup
import android.view.inputmethod.BaseInputConnection
import android.widget.EditText

internal data class StyleRun(val kind: String, val start: Int, val end: Int)
internal data class Plan(val source: String, val runs: List<StyleRun>)

// Don't clear RN's own font spans, spell checking or IME markers.
private interface DecorationSpan

private class Marker(private val glyph: String) : ReplacementSpan(), DecorationSpan {
  override fun getSize(p: Paint, text: CharSequence, start: Int, end: Int, fm: Paint.FontMetricsInt?) =
    kotlin.math.ceil(p.measureText(glyph)).toInt()

  override fun draw(canvas: Canvas, text: CharSequence, start: Int, end: Int, x: Float, top: Int, y: Int, bottom: Int, paint: Paint) {
    if (glyph.isNotEmpty()) canvas.drawText(glyph, x, y.toFloat(), paint)
  }
}

private class FormatSpan(private val kind: String) : MetricAffectingSpan(), DecorationSpan {
  override fun updateMeasureState(p: TextPaint) {
    when (kind) {
      "bold", "number", "heading", "mention" -> p.isFakeBoldText = true
      "italic", "quote" -> p.textSkewX = -0.2f
      "code", "fence" -> p.typeface = Typeface.MONOSPACE
    }
  }

  override fun updateDrawState(p: TextPaint) {
    updateMeasureState(p)
    when (kind) {
      "strike" -> p.isStrikeThruText = true
      "link" -> p.isUnderlineText = true
      "mention", "code", "fence" -> p.bgColor = (p.color and 0x00ffffff) or 0x19000000
    }
  }
}

internal class NativeDecoration(private val parent: ViewGroup, private val onFormat: (Map<String, Any>) -> Unit) {
  fun refresh() {
    parent.removeCallbacks(applyPlan)
    parent.post(applyPlan)
  }

  fun detach() {
    parent.removeCallbacks(applyPlan)
  }

  private var pending: Plan? = null
  private var styled = false
  private val applyPlan = Runnable { render() }

  fun update(value: Plan) {
    pending = value
    refresh()
  }

  private fun render() {
    val plan = pending ?: return
    val field = parent.getChildAt(0) as? EditText ?: return
    val buffer: Editable = field.text
    if (!plan.source.contentEquals(buffer)) return
    if (BaseInputConnection.getComposingSpanStart(buffer) >= 0) {
      if (parent.isAttachedToWindow) parent.postDelayed(applyPlan, 150)
      return
    }
    pending = null
    if (!styled && plan.runs.isEmpty()) return
    field.beginBatchEdit()
    try {
      buffer.getSpans(0, buffer.length, DecorationSpan::class.java).forEach { buffer.removeSpan(it) }
      for (run in plan.runs) {
        if (run.start < 0 || run.end > buffer.length || run.end <= run.start) continue
        val span = when (run.kind) {
          "hide" -> Marker("")
          "dot" -> Marker("•")
          "bar" -> Marker("┃")
          else -> FormatSpan(run.kind)
        }
        buffer.setSpan(span, run.start, run.end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
      }
      styled = plan.runs.isNotEmpty()
    } finally {
      field.endBatchEdit()
    }
  }

  fun shortcut(event: KeyEvent): Boolean {
    val field = parent.getChildAt(0) as? EditText
    if (field != null && field.hasFocus() && (event.isCtrlPressed || event.isMetaPressed)
        && BaseInputConnection.getComposingSpanStart(field.text) < 0) {
      val action = when(event.keyCode) {
        KeyEvent.KEYCODE_B -> "bold"
        KeyEvent.KEYCODE_I -> "italic"
        KeyEvent.KEYCODE_K -> "link"
        KeyEvent.KEYCODE_GRAVE -> "code"
        KeyEvent.KEYCODE_S -> if (event.isShiftPressed) "strike" else null
        KeyEvent.KEYCODE_M -> if (event.isShiftPressed) "source" else null
        KeyEvent.KEYCODE_Z -> if (event.isShiftPressed) "redo" else "undo"
        else -> null
      }
      if (action != null) {
        if (event.action == KeyEvent.ACTION_DOWN)
          onFormat(mapOf("action" to action, "start" to field.selectionStart, "end" to field.selectionEnd))
        return true
      }
    }
    return false
  }
}
