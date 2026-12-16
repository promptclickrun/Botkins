package app.botkins.widgets

import android.content.Context
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.os.Build
import android.util.Base64
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import kotlin.math.abs

// Paints host drawings (#1120) with the real Android Canvas and inspects the pixels.
// Run under Robolectric with native graphics: see the 1120 harness, which calls
// widgetDrawingChecks() with the shared compiler's output as `fixture`.

private const val NOW = 1_800_000_000_000L

private fun near(a: Int, b: Int, tolerance: Int = 24) =
  abs(Color.red(a) - Color.red(b)) <= tolerance && abs(Color.green(a) - Color.green(b)) <= tolerance &&
    abs(Color.blue(a) - Color.blue(b)) <= tolerance && Color.alpha(a) > 200

private fun Bitmap.any(x0: Int, y0: Int, x1: Int, y1: Int, test: (Int) -> Boolean): Boolean {
  for (y in maxOf(0, y0) until minOf(height, y1)) for (x in maxOf(0, x0) until minOf(width, x1)) if (test(getPixel(x, y))) return true
  return false
}

private fun drawing(vararg layers: String, background: String = "\"#000000\"", extra: String = "") = JSONObject("""{
  "version":1,"faces":{
    "small":{"width":160,"height":160,"background":$background,"layers":[${layers.joinToString()}]},
    "medium":{"width":340,"height":160,"background":$background,"layers":[${layers.joinToString()}]},
    "large":{"width":340,"height":340,"background":$background,"layers":[${layers.joinToString()}]}$extra
  }}""")

private fun face(vararg layers: String, background: String = "\"#000000\"") =
  requireNotNull(WidgetDrawing.from(drawing(*layers, background = background))).face("small")!!

private fun saved(widget: JSONObject, id: String = "w"): SavedWidget {
  widget.put("id", id).put("chatId", "chat/1").put("title", "Weather").put("size", "medium").put("style", "coast")
    .put("updatedAt", NOW).put("revision", 1)
  val json = JSONObject().put("host", JSONObject().put("name", "Computer").put("widgets", JSONArray().put(widget)))
  return WidgetCatalog().replace(json.toString()).widgets.single()
}

private fun save(out: File?, name: String, bitmap: Bitmap) {
  out ?: return
  out.mkdirs()
  File(out, "$name.png").outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
}

/** Every geometry primitive lands where the wire says, in local coordinates for paths. */
private fun geometry(out: File?) {
  val red = Color.rgb(255, 0, 0)
  val green = Color.rgb(0, 200, 0)
  val blue = Color.rgb(0, 0, 255)
  val pixel = Bitmap.createBitmap(4, 4, Bitmap.Config.ARGB_8888).apply { eraseColor(green) }
  val png = ByteArrayOutputStream().also { pixel.compress(Bitmap.CompressFormat.PNG, 100, it) }.toByteArray()
  val src = "data:image/png;base64," + Base64.encodeToString(png, Base64.NO_WRAP)
  val f = face(
    """{"type":"rect","x":0,"y":0,"w":40,"h":40,"radius":20,"fill":"#ff0000"}""",
    // Local path coordinates: a 20x20 square translated to (100, 10).
    """{"type":"path","x":100,"y":10,"w":20,"h":20,"d":"M 0 0 L 20 0 L 20 20 L 0 20 Z","fill":"#0000ff"}""",
    """{"type":"circle","x":40,"y":100,"w":60,"h":40,"fill":"#00c800"}""",
    // A 100x10 bar rotated 90° around its center stands vertically at x=80.
    """{"type":"rect","x":30,"y":55,"w":100,"h":10,"rotation":90,"fill":"#ff0000"}""",
    """{"type":"image","x":120,"y":120,"w":30,"h":30,"src":"$src","label":"Green square"}""",
    """{"type":"path","x":0,"y":150,"w":160,"h":10,"d":"M 0 5 L 160 5","stroke":"#0000ff","strokeWidth":4}""",
    """{"type":"rect","x":120,"y":60,"w":30,"h":30,"opacity":0.5,"fill":"#ffffff"}""",
    """{"type":"action","x":0,"y":0,"w":44,"h":44,"target":"chat","label":"Open"}"""
  )
  val b = f.render(160, 160, 0f, dark = false)
  save(out, "geometry", b)
  check(near(b.getPixel(20, 20), red)) { "rounded rect center" }
  check(!near(b.getPixel(1, 1), red)) { "rect radius keeps its corner clear" }
  check(near(b.getPixel(110, 20), blue) && !near(b.getPixel(95, 20), blue)) { "path is translated by x,y, not scaled" }
  check(near(b.getPixel(70, 120), green) && !near(b.getPixel(45, 102), green)) { "circle radius is min(w,h)/2" }
  check(near(b.getPixel(80, 15), red) && !near(b.getPixel(35, 60), red)) { "rotation turns around the layer center" }
  check(near(b.getPixel(135, 135), green)) { "inline PNG is decoded and fitted" }
  check(near(b.getPixel(80, 155), blue) && !near(b.getPixel(80, 151), blue, 8)) { "stroke has width and no fill" }
  val half = b.getPixel(135, 75)
  check(Color.red(half) in 100..160) { "opacity blends: ${Integer.toHexString(half)}" }
}

/** Uniform fit, centered, never cropped, with the background over the whole surface. */
private fun fitting(out: File?) {
  val orange = Color.rgb(255, 136, 0)
  val f = face("""{"type":"rect","x":0,"y":0,"w":160,"h":160,"fill":"#ff8800"}""", background = "\"#204060\"")
  val wide = f.render(340, 160, 0f, dark = false)
  save(out, "fit-wide", wide)
  check(near(wide.getPixel(5, 80), Color.rgb(0x20, 0x40, 0x60))) { "background fills the margin" }
  check(near(wide.getPixel(170, 80), orange) && near(wide.getPixel(91, 2), orange) && !near(wide.getPixel(89, 80), orange)) { "centered box" }
  val (scale, left, top) = f.fit(340f, 160f)
  check(scale == 1f && left == 90f && top == 0f)
  val gradient = face(background = """{"colors":["#000000","#ffffff"],"angle":0}""").render(100, 100, 0f, dark = false)
  check(Color.red(gradient.getPixel(5, 50)) < 40 && Color.red(gradient.getPixel(95, 50)) > 215) { "0° runs left to right" }
  val down = face(background = """{"colors":["#000000","#ffffff"],"angle":90}""").render(100, 100, 0f, dark = false)
  check(Color.red(down.getPixel(50, 5)) < 40 && Color.red(down.getPixel(50, 95)) > 215) { "90° runs top to bottom" }
}

/** Adaptive colors follow the device; tinted is accepted and never drawn on Android. */
private fun appearance() {
  val adaptive = """{"light":"#ffffff","dark":"#000000","tinted":"#253048"}"""
  val f = face(background = adaptive)
  check(f.adaptive)
  check(near(f.render(20, 20, 0f, dark = false).getPixel(10, 10), Color.WHITE))
  check(near(f.render(20, 20, 0f, dark = true).getPixel(10, 10), Color.BLACK))
  check(!face(background = "\"#123456\"").adaptive)
}

/** Text is one line, vertically centered, aligned, and shrinks a little instead of clipping. */
private fun typesetting(out: File?) {
  val line = """{"type":"text","x":10,"y":60,"w":140,"h":40,"text":"Portland","fontSize":24,"weight":700,
    "design":"rounded","align":"center","monospacedDigits":true,"fill":"#ffffff"}"""
  val b = face(line).render(160, 160, 0f, dark = false)
  save(out, "text", b)
  check(b.any(10, 60, 150, 100) { near(it, Color.WHITE, 60) }) { "text painted inside its box" }
  check(!b.any(0, 0, 160, 55) { near(it, Color.WHITE, 60) } && !b.any(0, 105, 160, 160) { near(it, Color.WHITE, 60) }) { "centered vertically" }
  val wide = Shape.Line("Wednesday 48°", 30f, 400, "default", false, "trailing")
  val (paint, left) = wide.measure(0f, 80f, Color.WHITE)
  check(paint.textSize < 30f && left + paint.measureText(wide.text) <= 80.5f) { "shrinks to fit without ellipsis" }
  val fits = Shape.Line("Hi", 14f, 400, "serif", false, "trailing")
  val (small, x) = fits.measure(0f, 100f, Color.WHITE)
  check(small.textSize == 14f && abs(x + small.measureText("Hi") - 100f) < .5f) { "trailing alignment" }
}

/** Anything not exactly on the wire keeps the readable list. */
private fun rejects() {
  val ok = """{"type":"rect","x":0,"y":0,"w":10,"h":10,"fill":"#ffffff"}"""
  check(WidgetDrawing.from(drawing(ok)) != null)
  check(WidgetDrawing.from(drawing(ok).put("version", 2)) == null) { "newer version" }
  check(WidgetDrawing.from(drawing(ok).apply { getJSONObject("faces").remove("large") }) == null) { "missing large" }
  check(WidgetDrawing.from(drawing(ok).apply { getJSONObject("faces").put("watch", JSONObject()) }) == null) { "unknown family" }
  check(WidgetDrawing.from(drawing(*Array(161) { ok })) == null) { "more than 160 layers" }
  check(WidgetDrawing.from(drawing(*Array(160) { ok })) != null)
  val bad = listOf(
    """{"type":"rect","x":0,"y":0,"w":10,"h":10,"fill":"red"}""",
    """{"type":"rect","x":0,"y":0,"w":10,"h":10,"fill":"#ffffff80"}""",
    """{"type":"rect","x":0,"y":0,"w":10,"h":10,"fill":{"light":"#ffffff","dark":"#000000"}}""",
    """{"type":"rect","x":"0","y":0,"w":10,"h":10}""",
    """{"type":"rect","x":0,"y":0,"w":-1,"h":10}""",
    """{"type":"rect","x":0,"y":0,"w":10,"h":10,"opacity":2}""",
    """{"type":"rect","x":0,"y":0,"w":10,"h":10,"fill":{"colors":["#ffffff"],"angle":0}}""",
    """{"type":"path","x":0,"y":0,"w":10,"h":10,"d":"M 0 0 A 1 1 0 0 1 5 5"}""",
    """{"type":"path","x":0,"y":0,"w":10,"h":10,"d":"L 0 0"}""",
    """{"type":"path","x":0,"y":0,"w":10,"h":10,"d":"M 0 0 L 1e9 0"}""",
    """{"type":"text","x":0,"y":0,"w":10,"h":10,"text":"a\nb","fontSize":12,"weight":400,"design":"default","align":"leading","fill":"#ffffff"}""",
    """{"type":"text","x":0,"y":0,"w":10,"h":10,"text":"a","fontSize":12,"weight":450,"design":"default","align":"leading","fill":"#ffffff"}""",
    """{"type":"text","x":0,"y":0,"w":10,"h":10,"text":"a","fontSize":12,"weight":400,"design":"comic","align":"leading","fill":"#ffffff"}""",
    """{"type":"text","x":0,"y":0,"w":10,"h":10,"text":"a","fontSize":12,"weight":400,"design":"default","align":"leading","fill":{"colors":["#ffffff","#000000"],"angle":0}}""",
    """{"type":"image","x":0,"y":0,"w":10,"h":10,"src":"https://example.org/a.png","label":"x"}""",
    """{"type":"image","x":0,"y":0,"w":10,"h":10,"src":"data:image/png;base64,${"A".repeat(20_000)}","label":"x"}""",
    """{"type":"action","x":0,"y":0,"w":44,"h":44,"target":"https://example.org","label":"x"}""",
    """{"type":"action","x":0,"y":0,"w":44,"h":44,"target":"chat"}""",
    """{"type":"html","x":0,"y":0,"w":10,"h":10}"""
  )
  bad.forEachIndexed { i, layer -> check(WidgetDrawing.from(drawing(layer)) == null) { "bad layer $i accepted" } }
  // The tablet families fall back to large; a face the host sent wins.
  val tablet = WidgetDrawing.from(drawing(ok, extra = """, "tall":{"width":340,"height":700,"background":"#ffffff","layers":[]}"""))!!
  check(tablet.face("extraLarge")!!.height == 340f && tablet.face("tall")!!.height == 700f)
}

/** The real host wire: compiled by desktop/desktop/widget-tree.mjs, saved, painted and tapped. */
private fun hostWire(context: Context, fixture: JSONObject, out: File?) {
  val rich = saved(JSONObject(fixture.getJSONObject("rich").toString()))
  val drawing = requireNotNull(rich.drawing) { "host drawing parsed" }
  check(rich.kind == "list" && rich.items.map { it.label } == listOf("Portland", "48°")) { "legacy list kept" }
  for (family in listOf("small", "medium", "large", "extraLarge", "tall")) {
    val f = drawing.face(family)!!
    val frame = frameOf(family, 0, 0)
    val (light, dark) = f.pictures(frame.width, frame.height, 2.75f, DRAWING_BUDGETS[0])
    save(out, "host-$family-light", light)
    dark?.let { save(out, "host-$family-dark", it) }
    check(light.width * light.height + (dark?.let { it.width * it.height } ?: 0) <= DRAWING_BUDGETS[0] * 1.01f) { "bounded bitmap" }
    check(f.adaptive && dark != null) { "default ink follows dark mode" }
    check(light.any(0, 0, light.width, light.height) { near(it, Color.rgb(255, 136, 0)) }) { "$family bar fill painted" }
    check(f.description().startsWith("Portland, 48°")) { "accessible text in order: ${f.description()}" }
  }
  val large = drawing.face("large")!!
  check(large.layers.any { it.shape is Shape.Picture } && large.layers.any { (it.shape as? Shape.Outline)?.stroke != null })

  // Stale and fresh RemoteViews, applied like a launcher would.
  val frame = frameOf("medium", 0, 0)
  val fresh = drawingViews(context, 7, rich, drawing.face("medium")!!, frame, NOW, DRAWING_BUDGETS[0])!!
  val root = fresh.apply(context, FrameLayout(context)) as ViewGroup
  val night = context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
  val shown = if (night) R.id.bw_dark else R.id.bw_light
  check(root.findViewById<View>(shown).visibility == View.VISIBLE &&
    root.findViewById<View>(if (night) R.id.bw_light else R.id.bw_dark).visibility == View.GONE) { "picture follows dark mode" }
  check(root.findViewById<View>(shown).importantForAccessibility == View.IMPORTANT_FOR_ACCESSIBILITY_YES)
  val picture = root.findViewById<ImageView>(shown)
  check(picture.contentDescription.toString() == "Weather. Portland, 48°") { "picture label: ${picture.contentDescription}" }
  check(root.findViewById<View>(R.id.bw_stale).visibility == View.GONE)
  val action = root.findViewById<View>(R.id.bw_action0)
  check(root.hasOnClickListeners()) { "whole widget opens the chat" }
  if (Build.VERSION.SDK_INT < 31) {
    // RemoteViews can't place a child before Android 12. Hide targets; the whole widget opens the chat.
    check(action.visibility == View.GONE)
  } else {
  check(action.visibility == View.VISIBLE && action.contentDescription == "Usage" && action.hasOnClickListeners())
  val params = action.layoutParams as ViewGroup.MarginLayoutParams
  val box = drawing.face("medium")!!.actions(frame.width.toFloat(), frame.height.toFloat()).single().third
  val density = context.resources.displayMetrics.density
  check(abs(params.width - box.width() * density) <= 1 && abs(params.leftMargin - box.left * density) <= 1 &&
    abs(params.topMargin - box.top * density) <= 1) { "action overlays its painted node" }
  check(box.width() >= 44f && box.height() >= 44f) { "44 dp target" }
  }
  check(root.findViewById<View>(R.id.bw_action1).visibility == View.GONE)

  val staleWidget = saved(JSONObject(fixture.getJSONObject("rich").toString()).put("stale", true))
  val stale = drawingViews(context, 7, staleWidget, staleWidget.drawing!!.face("small")!!, frameOf("small", 0, 0), NOW, DRAWING_BUDGETS[0])!!
    .apply(context, FrameLayout(context)) as ViewGroup
  check(stale.findViewById<TextView>(R.id.bw_stale).let { it.visibility == View.VISIBLE && it.text == context.getString(R.string.bw_stale) })
  check(stale.findViewById<View>(R.id.bw_light).contentDescription.endsWith(context.getString(R.string.bw_stale)))

  // Taps resolve only to this widget's chat or usage screen on its own computer.
  check(rich.openUri(OPEN_USAGE).toString() == "botkins://open/usage?host=host")
  check(rich.openUri(null).toString() == "botkins://open/chat/chat%2F1?host=host")
  val plain = saved(JSONObject(fixture.getJSONObject("plain").toString()))
  check(plain.drawing != null && plain.openUri(OPEN_USAGE) == plain.chatUri()) { "no usage target without a drawn usage action" }
  check(!plain.drawing!!.face("small")!!.adaptive)

  // A newer drawing keeps its list and does not disturb the other widgets in the snapshot.
  val newer = JSONObject(fixture.getJSONObject("rich").toString())
  newer.getJSONObject("drawing").put("version", 2)
  val hosts = JSONObject().put("host", JSONObject().put("name", "Computer").put("widgets", JSONArray()
    .put(newer.put("id", "a").put("chatId", "c").put("title", "New").put("size", "small").put("style", "coast").put("updatedAt", NOW))
    .put(JSONObject(fixture.getJSONObject("plain").toString()).put("id", "b").put("chatId", "c").put("title", "Old")
      .put("size", "small").put("style", "coast").put("updatedAt", NOW))))
  val both = WidgetCatalog().replace(hosts.toString())
  val a = both.find(WidgetKey("host", "a"))!!
  check(a.drawing == null && a.items.isNotEmpty() && a.snapshot().contains("\"version\":2")) { "newer kept for later, list shown" }
  check(both.find(WidgetKey("host", "b"))!!.drawing != null)
}

fun widgetDrawingChecks(context: Context, fixture: JSONObject, out: File?) {
  geometry(out)
  fitting(out)
  appearance()
  typesetting(out)
  rejects()
  hostWire(context, fixture, out)
}
