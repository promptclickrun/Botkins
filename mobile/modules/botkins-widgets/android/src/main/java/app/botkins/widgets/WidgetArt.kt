package app.botkins.widgets

import android.graphics.Bitmap
import android.graphics.BlurMaskFilter
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Shader
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin

// Custom artwork a bot gave a saved widget (render_widget `art`, desktop/desktop/widget-art.mjs).
// The host has checked it: #rrggbb or #rrggbbaa colors, paths in absolute M, L, C, Q and Z, at
// most 48 layers. This draws it into a bitmap with the layout math of desktop/src/shared/widgetArt.ts.
// Anything it can't read leaves the widget on its stock style.

/** #rrggbb, or #rrggbbaa as CSS writes alpha last (Android's parseColor wants it first). */
internal fun artColor(hex: String): Int {
  val digits = hex.removePrefix("#")
  val rgb = Color.parseColor("#" + digits.take(6))
  if (digits.length != 8) return rgb
  return Color.argb(digits.substring(6, 8).toInt(16), Color.red(rgb), Color.green(rgb), Color.blue(rgb))
}

internal class WidgetArt private constructor(private val art: JSONObject) {
  /** Text colors, only when all three parse; otherwise the widget keeps its stock palette. */
  val palette = art.optJSONObject("palette")?.let { p ->
    runCatching { Triple(p.getString("bg"), p.getString("fg"), p.getString("accent")).also { (a, b, c) -> artColor(a); artColor(b); artColor(c) } }.getOrNull()
  }
  private val box = art.optJSONArray("box")
  private val bw = box?.optDouble(0, 340.0)?.toFloat() ?: 340f
  private val bh = box?.optDouble(1, 160.0)?.toFloat() ?: 160f

  /** Extra padding, in pixels of a w×h widget, that keeps text off the reserved side: [left, top, right, bottom]. */
  fun reserve(w: Int, h: Int): IntArray {
    val r = art.optJSONObject("reserve") ?: return IntArray(4)
    val f = r.optDouble("fraction", 0.4).toFloat()
    return when (r.optString("side")) {
      "left" -> intArrayOf((w * f).toInt(), 0, 0, 0)
      "right" -> intArrayOf(0, 0, (w * f).toInt(), 0)
      "top" -> intArrayOf(0, (h * f).toInt(), 0, 0)
      "bottom" -> intArrayOf(0, 0, 0, (h * f).toInt())
      else -> IntArray(4)
    }
  }

  /** The scene in a w×h bitmap with rounded corners of radius `corner`, all in pixels. */
  fun render(w: Int, h: Int, corner: Float, first: Double?, stock: Int): Bitmap {
    val bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bitmap)
    val clip = Path().apply { addRoundRect(RectF(0f, 0f, w.toFloat(), h.toFloat()), corner, corner, Path.Direction.CW) }
    canvas.clipPath(clip)
    val background = art.opt("background").takeUnless { it == JSONObject.NULL } ?: palette?.first
    val full = RectF(0f, 0f, w.toFloat(), h.toFloat())
    if (background != null) canvas.drawRect(full, fill(background, full)) else canvas.drawColor(stock)
    val side = art.optJSONObject("reserve")?.optString("side")
    val protect = when (side) {
      "left", "right" -> h / bh > w / bw
      "top", "bottom" -> w / bw > h / bh
      else -> false
    }
    val scale = if (art.optString("fit") == "contain" || protect) min(w / bw, h / bh) else max(w / bw, h / bh)
    val sw = bw * scale
    val sh = bh * scale
    val anchor = if (protect) side else art.optString("anchor", "center")
    val x = when (anchor) { "left" -> 0f; "right" -> w - sw; else -> (w - sw) / 2 }
    val y = when (anchor) { "top" -> 0f; "bottom" -> h - sh; else -> (h - sh) / 2 }
    canvas.translate(x, y)
    canvas.scale(scale, scale)
    val layers = art.optJSONArray("layers") ?: JSONArray()
    for (i in 0 until layers.length()) layers.optJSONObject(i)?.let { draw(canvas, it, scale, first) }
    return bitmap
  }

  private fun fill(paint: Any, bounds: RectF, style: Paint.Style = Paint.Style.FILL) = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    this.style = style
    when (paint) {
      is String -> color = artColor(paint)
      is JSONObject -> {
        val colors = paint.getJSONArray("colors").let { list -> IntArray(list.length()) { artColor(list.getString(it)) } }
        val r = Math.toRadians(paint.optDouble("angle", 90.0))
        val c = (cos(r) / 2).toFloat()
        val s = (sin(r) / 2).toFloat()
        shader = LinearGradient(bounds.left + bounds.width() * (0.5f - c), bounds.top + bounds.height() * (0.5f - s),
          bounds.left + bounds.width() * (0.5f + c), bounds.top + bounds.height() * (0.5f + s), colors, null, Shader.TileMode.CLAMP)
      }
    }
  }

  private fun JSONObject.f(key: String, default: Double = 0.0) = optDouble(key, default).toFloat()

  private fun draw(canvas: Canvas, layer: JSONObject, scale: Float, first: Double?) {
    val opacity = layer.optDouble("opacity", 1.0).toFloat()
    val blur = layer.f("blur")
    val width = layer.f("width", 1.0)
    fun Paint.finish(): Paint = apply {
      alpha = (alpha * opacity).toInt()
      // The canvas is already scaled, and the mask follows it. Never past 40 dp-ish on screen.
      if (blur > 0) maskFilter = BlurMaskFilter(min(blur, 80f / scale), BlurMaskFilter.Blur.NORMAL)
      if (style == Paint.Style.STROKE) { strokeWidth = width; strokeCap = Paint.Cap.ROUND; strokeJoin = Paint.Join.ROUND }
    }
    fun shape(path: Path) {
      val bounds = RectF().also { path.computeBounds(it, true) }
      layer.opt("fill").takeUnless { it == JSONObject.NULL }?.let { canvas.drawPath(path, fill(it, bounds).finish()) }
      layer.opt("stroke").takeUnless { it == JSONObject.NULL }?.let { canvas.drawPath(path, fill(it, bounds, Paint.Style.STROKE).finish()) }
    }
    when (layer.optString("type")) {
      "rect" -> {
        val r = layer.f("r")
        shape(Path().apply { addRoundRect(RectF(layer.f("x"), layer.f("y"), layer.f("x") + layer.f("w"), layer.f("y") + layer.f("h")), r, r, Path.Direction.CW) })
      }
      "circle" -> shape(Path().apply { addCircle(layer.f("cx"), layer.f("cy"), layer.f("r"), Path.Direction.CW) })
      "path" -> shape(path(layer.optString("d")))
      "text" -> {
        val color = (layer.opt("fill") as? String) ?: palette?.second ?: "#ffffff"
        val paint = fill(color, RectF()).finish().apply {
          textSize = layer.f("size", 16.0)
          textAlign = Paint.Align.CENTER
          isFakeBoldText = layer.optString("weight") == "bold"
        }
        val metrics = paint.fontMetrics
        canvas.drawText(layer.optString("text"), layer.f("x"), layer.f("y") - (metrics.ascent + metrics.descent) / 2, paint)
      }
      "ring" -> {
        val cx = layer.f("cx")
        val cy = layer.f("cy")
        val r = layer.f("r")
        val oval = RectF(cx - r, cy - r, cx + r, cy + r)
        layer.optString("track").takeIf { it.isNotEmpty() }?.let {
          canvas.drawOval(oval, fill(it, oval, Paint.Style.STROKE).finish())
        }
        val value = if (layer.optString("bind") == "first") first else layer.optDouble("value").takeUnless { it.isNaN() }
        val max = layer.optDouble("max", 100.0)
        val ink = layer.opt("stroke").takeUnless { it == JSONObject.NULL } ?: layer.opt("fill").takeUnless { it == JSONObject.NULL }
        if (value == null || max <= 0 || value <= 0 || ink == null) return
        val share = min(1.0, value / max).toFloat()
        canvas.drawArc(oval, -90f, 360f * share, false, fill(ink, oval, Paint.Style.STROKE).finish())
      }
    }
  }

  companion object {
    fun from(raw: JSONObject?): WidgetArt? = try {
      raw?.takeIf { it.has("layers") || it.has("palette") || it.has("background") }?.let(::WidgetArt)
    } catch (_: Exception) {
      null
    }

    /** Reads the host's normalized path data: absolute M, L, C, Q and Z with numbers between them. */
    fun path(d: String): Path {
      val path = Path()
      val parts = d.split(' ')
      var i = 0
      fun n(): Float? = parts.getOrNull(i)?.toFloatOrNull()?.also { i++ }
      while (i < parts.size) {
        when (parts[i++]) {
          "M" -> { val x = n() ?: return path; val y = n() ?: return path; path.moveTo(x, y) }
          "L" -> { val x = n() ?: return path; val y = n() ?: return path; path.lineTo(x, y) }
          "Q" -> {
            val a = n() ?: return path; val b = n() ?: return path; val x = n() ?: return path; val y = n() ?: return path
            path.quadTo(a, b, x, y)
          }
          "C" -> {
            val a = n() ?: return path; val b = n() ?: return path; val c = n() ?: return path
            val e = n() ?: return path; val x = n() ?: return path; val y = n() ?: return path
            path.cubicTo(a, b, c, e, x, y)
          }
          "Z" -> path.close()
          else -> return path
        }
      }
      return path
    }
  }
}
