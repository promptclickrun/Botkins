package app.botkins.widgets

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.Typeface
import android.os.Build
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.cos
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt

// The host's checked display list for a custom layout (desktop/desktop/widget-tree.mjs, #1120).
// Every face is already laid out in design points. This only paints it: no layout, markup,
// URLs or code from the bot. Anything it cannot read exactly returns null so the widget keeps
// its readable list. A newer version does the same, one widget at a time.

/** One appearance color. Android has no tinted Home Screen, so only light and dark apply. */
internal data class Ink(val light: Int, val dark: Int) {
  fun pick(dark: Boolean) = if (dark) this.dark else light
  val adaptive get() = light != dark
}

/** A solid color, or 2 to 4 colors along [angle] (0° left to right, 90° top to bottom). */
internal data class Fill(val colors: List<Ink>, val angle: Float? = null) {
  val adaptive get() = colors.any { it.adaptive }
}

internal sealed class Shape {
  data class Rect(val radius: Float) : Shape()
  object Circle : Shape()
  data class Outline(val ops: List<FloatArray>, val stroke: Ink?, val strokeWidth: Float) : Shape()
  data class Line(val text: String, val size: Float, val weight: Int, val design: String, val digits: Boolean, val align: String) : Shape()
  class Picture(val png: ByteArray, val label: String) : Shape()
  data class Action(val target: String, val label: String) : Shape()
}

internal data class Layer(
  val x: Float, val y: Float, val w: Float, val h: Float,
  val rotation: Float, val opacity: Float, val fill: Fill?, val shape: Shape
)

internal data class Face(val width: Float, val height: Float, val background: Fill, val layers: List<Layer>) {
  val adaptive get() = background.adaptive || layers.any { l ->
    l.fill?.adaptive == true || (l.shape as? Shape.Outline)?.stroke?.adaptive == true
  }

  /**
   * What a screen reader says for the picture: text and image labels in reading order, top to
   * bottom then leading to trailing. The host paints text in a plane above shapes, so painting
   * order is not reading order.
   */
  fun description(): String = layers.mapNotNull { l ->
    when (val s = l.shape) {
      is Shape.Line -> Triple(l.y + l.h / 2, l.x, s.text)
      is Shape.Picture -> Triple(l.y + l.h / 2, l.x, s.label)
      else -> null
    }
  }.sortedWith(compareBy({ it.first.roundToInt() }, { it.second })).joinToString(", ") { it.third }

  /** The uniform fit of the design box into a w×h surface: [scale, left, top]. */
  fun fit(w: Float, h: Float): FloatArray {
    val scale = min(w / width, h / height)
    return floatArrayOf(scale, (w - width * scale) / 2, (h - height * scale) / 2)
  }

  /** Each action's target, label and frame in the units of a w×h surface. */
  fun actions(w: Float, h: Float): List<Triple<String, String, RectF>> {
    val (scale, left, top) = fit(w, h)
    return layers.mapNotNull { l ->
      val a = l.shape as? Shape.Action ?: return@mapNotNull null
      Triple(a.target, a.label, RectF(left + l.x * scale, top + l.y * scale, left + (l.x + l.w) * scale, top + (l.y + l.h) * scale))
    }
  }
}

internal class WidgetDrawing private constructor(private val faces: Map<String, Face>) {
  /** The face for the launcher's family. A tablet family the host left out uses large, centered. */
  fun face(family: String): Face? = faces[family] ?: faces["large"].takeIf { family == "extraLarge" || family == "tall" }

  /** Whether any face offers this action. A tap is honored only for a target the host drew. */
  fun offers(target: String) = faces.values.any { face -> face.layers.any { (it.shape as? Shape.Action)?.target == target } }

  companion object {
    const val MAX_LAYERS = 160
    private const val MAX_IMAGE = 12_288
    private const val MAX_COORD = 4000.0
    private val FAMILIES = listOf("small", "medium", "large", "extraLarge", "tall")
    private val HEX = Regex("^#[0-9a-fA-F]{6}$")
    private val PNG = Regex("^data:image/png;base64,[A-Za-z0-9+/]+={0,2}$")

    fun from(raw: Any?): WidgetDrawing? = try {
      parse(raw as JSONObject)
    } catch (_: Exception) {
      null // Malformed, unsupported or a newer version: keep the list.
    }

    private fun parse(raw: JSONObject): WidgetDrawing {
      require((raw.opt("version") as? Number)?.toDouble() == 1.0)
      val faces = raw.getJSONObject("faces")
      val keys = faces.keys().asSequence().toList()
      require(keys.all { it in FAMILIES } && listOf("small", "medium", "large").all { it in keys })
      return WidgetDrawing(keys.associateWith { face(faces.getJSONObject(it)) })
    }

    private fun JSONObject.num(key: String, low: Double = -MAX_COORD, high: Double = MAX_COORD): Float {
      val n = (opt(key) as? Number)?.toDouble()
      require(n != null && n.isFinite() && n in low..high)
      return n.toFloat()
    }

    private fun JSONObject.optNum(key: String, default: Float, low: Double, high: Double) =
      if (isNull(key)) default else num(key, low, high)

    private fun JSONObject.str(key: String, max: Int): String {
      val s = opt(key) as? String
      require(s != null && s.isNotBlank() && s.length <= max)
      return s
    }

    private fun hex(value: Any?): Int {
      require(value is String && HEX.matches(value))
      return Color.rgb(value.substring(1, 3).toInt(16), value.substring(3, 5).toInt(16), value.substring(5, 7).toInt(16))
    }

    fun ink(value: Any?): Ink = when (value) {
      is String -> hex(value).let { Ink(it, it) }
      is JSONObject -> {
        require(value.length() == 3)
        hex(value.opt("tinted"))
        Ink(hex(value.opt("light")), hex(value.opt("dark")))
      }
      else -> throw IllegalArgumentException()
    }

    fun fill(value: Any?): Fill {
      if (value !is JSONObject || !value.has("colors")) return Fill(listOf(ink(value)))
      val colors = value.get("colors") as JSONArray
      require(colors.length() in 2..4)
      return Fill(List(colors.length()) { ink(colors.get(it)) }, value.num("angle", 0.0, 360.0))
    }

    private fun face(raw: JSONObject): Face {
      val width = raw.num("width", 1.0, 2000.0)
      val height = raw.num("height", 1.0, 2000.0)
      val layers = raw.getJSONArray("layers")
      require(layers.length() <= MAX_LAYERS)
      return Face(width, height, fill(raw.opt("background")), List(layers.length()) { layer(layers.getJSONObject(it)) })
    }

    private fun layer(raw: JSONObject): Layer {
      val w = raw.num("w", 0.0)
      val h = raw.num("h", 0.0)
      if (!raw.isNull("accent")) require(raw.opt("accent") is Boolean)
      val fill = if (raw.isNull("fill")) null else fill(raw.opt("fill"))
      val shape = when (raw.opt("type")) {
        "rect" -> Shape.Rect(raw.optNum("radius", 0f, 0.0, MAX_COORD))
        "circle" -> Shape.Circle
        "path" -> {
          if (!raw.isNull("symbol")) raw.str("symbol", 80) // iOS only; Android draws the Phosphor path.
          val stroke = if (raw.isNull("stroke")) null else ink(raw.opt("stroke"))
          Shape.Outline(pathOps(raw.str("d", 60_000)), stroke, raw.optNum("strokeWidth", 2f, 0.0, 100.0))
        }
        "text" -> {
          requireNotNull(fill)
          require(fill.angle == null) // Text takes a Color, not a gradient.
          val text = raw.str("text", 320)
          require(text.none { it == '\n' || it == '\r' })
          val weight = raw.num("weight", 400.0, 900.0).toInt()
          require(weight in listOf(400, 500, 600, 700, 800, 900) && weight.toFloat() == raw.num("weight"))
          val design = raw.str("design", 12).also { require(it in listOf("default", "rounded", "serif", "monospaced")) }
          val align = raw.str("align", 12).also { require(it in listOf("leading", "center", "trailing")) }
          val digits = raw.opt("monospacedDigits")?.let { it as Boolean } ?: false
          Shape.Line(text, raw.num("fontSize", 1.0, 400.0), weight, design, digits, align)
        }
        "image" -> Shape.Picture(png(raw.str("src", 20_000)), raw.str("label", 80))
        "action" -> Shape.Action(raw.str("target", 8).also { require(it == "chat" || it == "usage") }, raw.str("label", 80))
        else -> throw IllegalArgumentException()
      }
      return Layer(raw.num("x"), raw.num("y"), w, h, raw.optNum("rotation", 0f, -360.0, 360.0),
        raw.optNum("opacity", 1f, 0.0, 1.0), fill, shape)
    }

    /** A static PNG of up to 12 KiB and 256×256, checked before any decoder sees it. */
    private fun png(src: String): ByteArray {
      require(PNG.matches(src))
      val bytes = Base64.decode(src.substring(22), Base64.DEFAULT)
      require(bytes.size in 45..MAX_IMAGE)
      val signature = byteArrayOf(-119, 80, 78, 71, 13, 10, 26, 10)
      require(bytes.copyOfRange(0, 8).contentEquals(signature))
      fun u32(at: Int) = (bytes[at].toLong() and 0xff shl 24) or (bytes[at + 1].toLong() and 0xff shl 16) or
        (bytes[at + 2].toLong() and 0xff shl 8) or (bytes[at + 3].toLong() and 0xff)
      require(String(bytes, 12, 4, Charsets.ISO_8859_1) == "IHDR")
      require(u32(16) in 1..256 && u32(20) in 1..256)
      return bytes
    }

    /**
     * The host's normalized path (normalizePath in desktop/desktop/widget-art.mjs): absolute
     * M, L, Q, C and Z, space separated. Each op is the command letter's code then its points.
     */
    fun pathOps(d: String): List<FloatArray> {
      val parts = d.trim().split(' ')
      val ops = ArrayList<FloatArray>()
      var i = 0
      while (i < parts.size) {
        val command = parts[i++]
        val count = when (command) { "M", "L" -> 2; "Q" -> 4; "C" -> 6; "Z" -> 0; else -> throw IllegalArgumentException() }
        require(ops.isNotEmpty() || command == "M")
        val op = FloatArray(count + 1)
        op[0] = command[0].code.toFloat()
        for (k in 1..count) {
          val n = parts.getOrNull(i++)?.toDoubleOrNull()
          require(n != null && n.isFinite() && kotlin.math.abs(n) <= MAX_COORD)
          op[k] = n.toFloat()
        }
        ops.add(op)
      }
      require(ops.size in 1..4000)
      return ops
    }

    fun path(ops: List<FloatArray>) = Path().apply {
      for (op in ops) when (op[0].toInt().toChar()) {
        'M' -> moveTo(op[1], op[2])
        'L' -> lineTo(op[1], op[2])
        'Q' -> quadTo(op[1], op[2], op[3], op[4])
        'C' -> cubicTo(op[1], op[2], op[3], op[4], op[5], op[6])
        'Z' -> close()
      }
    }
  }
}

/** Pixels per dp for a w×h dp surface that keeps [budget] pixels, never above 2.5x or the display. */
internal fun drawingScale(wDp: Int, hDp: Int, density: Float, budget: Float) =
  minOf(density, 2.5f, sqrt(budget / (wDp.toFloat() * hDp)))

/**
 * Paints [face] into a w×h pixel bitmap: the background over the whole surface, then every
 * layer fitted uniformly and centered without cropping. Corners are rounded by [corner] pixels.
 */
internal fun Face.render(w: Int, h: Int, corner: Float, dark: Boolean): Bitmap {
  val bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
  val canvas = Canvas(bitmap)
  val full = RectF(0f, 0f, w.toFloat(), h.toFloat())
  if (corner > 0) canvas.clipPath(Path().apply { addRoundRect(full, corner, corner, Path.Direction.CW) })
  canvas.drawRect(full, paintOf(background, full, dark))
  val (scale, left, top) = fit(w.toFloat(), h.toFloat())
  canvas.translate(left, top)
  canvas.scale(scale, scale)
  for (layer in layers) layer.draw(canvas, dark)
  return bitmap
}

private fun paintOf(fill: Fill, bounds: RectF, dark: Boolean, opacity: Float = 1f) = Paint(Paint.ANTI_ALIAS_FLAG).apply {
  val angle = fill.angle
  if (angle == null) color = fill.colors[0].pick(dark) else {
    val r = Math.toRadians(angle.toDouble())
    val c = (cos(r) / 2).toFloat()
    val s = (sin(r) / 2).toFloat()
    shader = LinearGradient(bounds.left + bounds.width() * (.5f - c), bounds.top + bounds.height() * (.5f - s),
      bounds.left + bounds.width() * (.5f + c), bounds.top + bounds.height() * (.5f + s),
      IntArray(fill.colors.size) { fill.colors[it].pick(dark) }, null, Shader.TileMode.CLAMP)
  }
  alpha = (alpha * opacity).roundToInt()
}

private fun typeface(line: Shape.Line): Typeface {
  val family = when (line.design) {
    "serif" -> Typeface.SERIF
    "monospaced" -> Typeface.MONOSPACE
    else -> Typeface.SANS_SERIF // Android has no system rounded face.
  }
  return if (Build.VERSION.SDK_INT >= 28) Typeface.create(family, line.weight, false)
  else Typeface.create(family, if (line.weight >= 600) Typeface.BOLD else Typeface.NORMAL)
}

/** The text paint and its left edge, shrunk only as far as needed to fit the line in [w]. */
internal fun Shape.Line.measure(x: Float, w: Float, color: Int): Pair<Paint, Float> {
  val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.SUBPIXEL_TEXT_FLAG).apply {
    typeface = typeface(this@measure)
    textSize = size
    this.color = color
    if (digits) fontFeatureSettings = "tnum"
  }
  var width = paint.measureText(text)
  if (width > w && width > 0) {
    paint.textSize = size * w / width
    width = paint.measureText(text)
  }
  val left = when (align) { "center" -> x + (w - width) / 2; "trailing" -> x + w - width; else -> x }
  return paint to left
}

private fun Layer.draw(canvas: Canvas, dark: Boolean) {
  if (opacity <= 0f) return
  val box = RectF(x, y, x + w, y + h)
  canvas.save()
  if (rotation != 0f) canvas.rotate(rotation, box.centerX(), box.centerY())
  when (val s = shape) {
    is Shape.Rect -> fill?.let {
      val r = min(s.radius, min(w, h) / 2)
      canvas.drawRoundRect(box, r, r, paintOf(it, box, dark, opacity))
    }
    Shape.Circle -> fill?.let { canvas.drawCircle(box.centerX(), box.centerY(), min(w, h) / 2, paintOf(it, box, dark, opacity)) }
    is Shape.Outline -> {
      canvas.translate(x, y)
      val path = WidgetDrawing.path(s.ops)
      val local = RectF(0f, 0f, w, h)
      fill?.let { canvas.drawPath(path, paintOf(it, local, dark, opacity)) }
      s.stroke?.let {
        canvas.drawPath(path, paintOf(Fill(listOf(it)), local, dark, opacity).apply {
          style = Paint.Style.STROKE
          strokeWidth = s.strokeWidth
          strokeCap = Paint.Cap.ROUND
          strokeJoin = Paint.Join.ROUND
        })
      }
    }
    is Shape.Line -> {
      val color = requireNotNull(fill).colors[0].pick(dark)
      val (paint, left) = s.measure(x, w, color)
      paint.alpha = (255 * opacity).roundToInt()
      val metrics = paint.fontMetrics
      canvas.drawText(s.text, left, box.centerY() - (metrics.ascent + metrics.descent) / 2, paint)
    }
    is Shape.Picture -> {
      val image = BitmapFactory.decodeByteArray(s.png, 0, s.png.size)
      if (image != null) {
        val k = min(w / image.width, h / image.height)
        val iw = image.width * k
        val ih = image.height * k
        val target = RectF(x + (w - iw) / 2, y + (h - ih) / 2, x + (w + iw) / 2, y + (h + ih) / 2)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG).apply { alpha = (255 * opacity).roundToInt() }
        canvas.drawBitmap(image, null, target, paint)
        image.recycle()
      }
    }
    is Shape.Action -> Unit // A native overlay, not paint.
  }
  canvas.restore()
}
