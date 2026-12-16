package app.botkins.widgets

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import java.text.NumberFormat
import kotlin.math.ceil
import kotlin.math.roundToInt
import kotlin.math.sqrt

internal data class Frame(val family: String, val width: Int, val height: Int) {
  val below get() = family == "large" || family == "tall"
}

internal fun frameOf(saved: String, w: Int, h: Int): Frame {
  val width = w.takeIf { it > 0 } ?: when (saved) { "small" -> 170; "extraLarge" -> 740; else -> 360 }
  val height = h.takeIf { it > 0 } ?: when (saved) { "large", "extraLarge" -> 360; "tall" -> 740; else -> 170 }
  val family = when {
    width >= 480 && height >= 210 && width >= height * 1.35 -> "extraLarge"
    height >= 420 && height >= width * 1.35 -> "tall"
    width < 210 -> "small"
    height >= 210 -> "large"
    else -> "medium"
  }
  return Frame(family, width, height)
}

internal fun SavedWidget.history() = items.drop(1).mapNotNull { it.value?.toDouble()?.takeIf(Double::isFinite) }

internal fun SavedWidget.progressLabel(): String? {
  val value = items.firstOrNull()?.value?.toDouble() ?: return null
  val target = goal ?: return null
  return if (value >= target) "100%" else "${(value / target * 100).roundToInt().coerceIn(0, 99)}%"
}

internal fun Item.weatherName() = when (condition) {
  "sun" -> "Sunny"
  "partly-cloudy" -> "Partly cloudy"
  "cloud" -> "Cloudy"
  "wind" -> "Windy"
  else -> condition.orEmpty().replaceFirstChar { it.uppercase() }
}

internal fun Item.rangeText(): String {
  val numbers = NumberFormat.getNumberInstance()
  return if (low == null || high == null) "" else "${numbers.format(low)}° / ${numbers.format(high)}°"
}

// RemoteViews can't host a custom View. Draw only the secondary data into the space the
// launcher gave it. Keep the headline and all actions as native, accessible text controls.
internal data class Plot(val image: Bitmap, val description: String)

internal fun SavedWidget.plot(frame: Frame, colors: Palette): Plot? {
  val large = frame.below || frame.family == "extraLarge"
  val series = history().takeLast(if (large) 39 else 14)
  val gauge = kind == "progress" && goal != null && (!large || series.isEmpty())
  val weather = kind == "forecast"
  val days = when (frame.family) {
    "tall" -> items.take(10)
    "extraLarge" -> items.take(8)
    "large" -> items.take(6)
    else -> items.drop(1).take(3)
  }
  if (frame.family == "small" || (weather && days.isEmpty()) || (!weather && !gauge && series.isEmpty())) return null
  val width = ((frame.width - 28) / if (frame.below) 1 else 2).coerceIn(1, 720)
  val height = ((frame.height - 76) * if (frame.below) 2 / 3f else 1f).coerceIn(1f, 480f)
  if (width < 74 || height < 36) return null
  val scale = minOf(2f, sqrt(90_000f / (width * height)))
  val bitmap = Bitmap.createBitmap((width * scale).roundToInt(), (height * scale).roundToInt(), Bitmap.Config.ARGB_8888)
  val canvas = Canvas(bitmap).apply { scale(scale, scale) }
  val ink = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = colors.accent; strokeCap = Paint.Cap.ROUND }
  val track = Paint(ink).apply { alpha = 48 }
  val w = width.toFloat()
  val h = height
  val label = Paint(ink).apply { color = colors.text; textSize = 13f }
  if (weather) {
    val rows = days.filter { it.low != null && it.high != null }.take((height / 22).toInt().coerceAtLeast(1))
    if (rows.isEmpty()) return null
    val low = rows.minOf { it.low!! }
    val high = rows.maxOf { it.high!! }
    val dy = h / rows.size
    rows.forEachIndexed { i, day ->
      val y = (i + .5f) * dy
      fun write(text: String, x: Float, available: Float) {
        canvas.drawText(text, 0, label.breakText(text, true, available, null), x, y + 4, label)
      }
      write(day.label, 0f, w * .22f)
      val detail = large && w >= 245
      if (detail) write(day.weatherName(), w * .23f, w * .27f)
      val left = if (detail) w * .51f else w * .25f
      val right = w - 80
      if (right > left + 10) {
        fun at(n: Double) = if (high == low) (left + right) / 2 else left + (right - left) * ((n - low) / (high - low)).toFloat()
        ink.strokeWidth = 5f
        track.strokeWidth = 5f
        canvas.drawLine(left, y, right, y, track)
        val a = at(day.low!!); val b = at(day.high!!)
        if (a == b) canvas.drawCircle(a, y, 2.5f, ink) else canvas.drawLine(a, y, b, y, ink)
      }
      val x = maxOf(left, w - 72)
      write(day.rangeText(), x, w - x)
    }
    return Plot(bitmap, rows.joinToString { "${it.label} ${it.weatherName()} ${it.rangeText()}" })
  }
  if (gauge) {
    val value = items.firstOrNull()?.value?.toDouble() ?: return null
    val target = goal ?: return null
    val share = (value / target).coerceIn(0.0, 1.0).toFloat()
    when (shape) {
      "bar" -> {
        val r = minOf(12f, h / 7)
        canvas.drawRoundRect(0f, h / 2 - r, w, h / 2 + r, r, r, track)
        canvas.drawRoundRect(0f, h / 2 - r, w * share, h / 2 + r, r, r, ink)
      }
      "marks" -> {
        val count = ceil(target).toInt().coerceIn(1, 40)
        val done = if (value >= target) count else (value * count / target).toInt().coerceIn(0, count - 1)
        val columns = ceil(sqrt(count * w / h)).toInt().coerceIn(1, count)
        val dx = w / columns; val dy = h / ((count + columns - 1) / columns)
        repeat(count) { i ->
          val x = i % columns * dx; val y = i / columns * dy
          canvas.drawRoundRect(x + dx * .12f, y + dy * .12f, x + dx * .88f, y + dy * .88f, 3f, 3f, if (i < done) ink else track)
        }
      }
      else -> {
        val radius = minOf(w, h) * .44f
        val bounds = RectF(w/2 - radius, h/2 - radius, w/2 + radius, h/2 + radius)
        for (p in listOf(ink, track)) { p.style = Paint.Style.STROKE; p.strokeWidth = radius * .21f }
        canvas.drawOval(bounds, track)
        if (share > 0) canvas.drawArc(bounds, -90f, 360f * share, false, ink)
        label.textAlign = Paint.Align.CENTER
        label.textSize = radius * .42f
        canvas.drawText(progressLabel().orEmpty(), w/2, h/2 + label.textSize * .34f, label)
      }
    }
    return Plot(bitmap, progressLabel().orEmpty())
  }
  val low = series.min(); val high = series.max()
  fun x(i: Int) = if (series.size == 1) w / 2 else 5 + (w - 10) * i / (series.size - 1)
  fun y(n: Double) = if (low == high) h / 2 else 5 + (h - 10) * ((high - n) / (high - low)).toFloat()
  val path = Path()
  if (low < 0 && high > 0) canvas.drawLine(0f, y(0.0), w, y(0.0), track)
  series.forEachIndexed { i, value -> if (i == 0) path.moveTo(x(i), y(value)) else path.lineTo(x(i), y(value)) }
  ink.strokeWidth = 2.5f
  ink.style = Paint.Style.STROKE
  canvas.drawPath(path, ink)
  ink.style = Paint.Style.FILL
  canvas.drawCircle(x(series.lastIndex), y(series.last()), 4f, ink)
  return Plot(bitmap, series.joinToString())
}
