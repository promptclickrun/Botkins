package app.botkins.sketch

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Rect
import android.net.Uri
import android.view.MotionEvent
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.io.File

class BotkinsSketchModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("BotkinsSketch")
    View(SketchView::class) {
      Events("onDrawingChange")
      Prop("tool") { view: SketchView, tool: String -> view.tool = tool }
      Prop("ink") { view: SketchView, ink: String -> view.ink = Color.parseColor(ink) }
      AsyncFunction("undo") { view: SketchView -> view.undo() }
      AsyncFunction("redo") { view: SketchView -> view.redo() }
      AsyncFunction("clear") { view: SketchView -> view.clear() }
      AsyncFunction("save") { view: SketchView -> view.save() }
    }
  }
}

class SketchView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private data class Stroke(val path: Path, val paint: Paint)
  private val strokes = mutableListOf<Stroke>()
  private val undone = mutableListOf<Stroke>()
  private val onDrawingChange by EventDispatcher<Map<String, Boolean>>()
  private val density = resources.displayMetrics.density
  private var current: Stroke? = null
  var tool = "Pen"
  var ink = Color.BLACK

  init {
    setWillNotDraw(false)
    setBackgroundColor(Color.WHITE)
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    strokes.forEach { canvas.drawPath(it.path, it.paint) }
    current?.let { canvas.drawPath(it.path, it.paint) }
  }

  override fun onTouchEvent(event: MotionEvent): Boolean {
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        parent?.requestDisallowInterceptTouchEvent(true)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
          color = if (tool == "Eraser") Color.WHITE else ink
          alpha = if (tool == "Highlighter") 90 else 255
          style = Paint.Style.STROKE
          strokeCap = Paint.Cap.ROUND
          strokeJoin = Paint.Join.ROUND
          strokeWidth = density * when (tool) { "Eraser" -> 24f; "Highlighter" -> 14f; else -> 3f }
        }
        current = Stroke(Path().apply { moveTo(event.x, event.y); rLineTo(0.01f, 0f) }, paint)
      }
      MotionEvent.ACTION_MOVE, MotionEvent.ACTION_UP -> {
        current?.let { stroke ->
          for (i in 0 until event.historySize) stroke.path.lineTo(event.getHistoricalX(i), event.getHistoricalY(i))
          stroke.path.lineTo(event.x, event.y)
          if (event.actionMasked == MotionEvent.ACTION_UP) {
            strokes.add(stroke)
            current = null
            undone.clear()
            changed()
          }
        }
      }
      MotionEvent.ACTION_CANCEL, MotionEvent.ACTION_POINTER_DOWN -> current = null
    }
    invalidate()
    return true
  }

  private fun changed() {
    invalidate()
    onDrawingChange(mapOf("hasInk" to strokes.isNotEmpty(), "canRedo" to undone.isNotEmpty()))
  }

  fun undo() {
    strokes.removeLastOrNull()?.let { undone.add(it) }
    changed()
  }

  fun redo() {
    undone.removeLastOrNull()?.let { strokes.add(it) }
    changed()
  }

  fun clear() {
    current = null
    strokes.clear()
    undone.clear()
    changed()
  }

  fun save(): String {
    val scale = minOf(1f, 2048f / maxOf(width, height))
    val bitmap = Bitmap.createBitmap((width * scale).toInt(), (height * scale).toInt(), Bitmap.Config.ARGB_8888)
    Canvas(bitmap).apply {
      drawColor(Color.WHITE)
      scale(scale, scale)
      strokes.forEach { drawPath(it.path, it.paint) }
    }
    // Scan the final paper, not path bounds: an eraser can remove an entire edge.
    val bounds = Rect()
    val row = IntArray(bitmap.width)
    for (y in 0 until bitmap.height) {
      bitmap.getPixels(row, 0, row.size, 0, y, row.size, 1)
      val left = row.indexOfFirst { it != Color.WHITE }
      if (left >= 0) bounds.union(left, y, row.indexOfLast { it != Color.WHITE } + 1, y + 1)
    }
    check(!bounds.isEmpty) { "Draw something first." }
    val pad = (12 * density * scale).toInt()
    bounds.inset(-pad, -pad)
    bounds.intersect(0, 0, bitmap.width, bitmap.height)
    val cropped = Bitmap.createBitmap(bitmap, bounds.left, bounds.top, bounds.width(), bounds.height())
    val file = File.createTempFile("sketch-", ".png", context.cacheDir)
    file.outputStream().use { check(cropped.compress(Bitmap.CompressFormat.PNG, 100, it)) { "Couldn't save the sketch." } }
    return Uri.fromFile(file).toString()
  }
}
