package app.botkins.widgets

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.text.SpannableString
import android.text.Spanned
import android.text.format.DateUtils
import android.text.style.ForegroundColorSpan
import android.text.style.RelativeSizeSpan
import android.util.TypedValue
import android.view.View
import android.widget.RemoteViews
import android.widget.RemoteViewsService
import java.text.NumberFormat

// Match desktop/src/shared/widgetPreview.ts, including the four saved style names.
internal class Palette(bg: String, fg: String, action: String) {
  val background = artColor(bg)
  val text = artColor(fg)
  val accent = artColor(action)
}

private val coast = Palette("#152a46", "#ffffff", "#ffda91")
// Custom art brings its own text colors; the saved style stays for builds without art.
private fun paletteOf(context: Context, widget: SavedWidget, art: WidgetArt?): Palette {
  art?.palette?.let { (bg, fg, accent) -> return Palette(bg, fg, accent) }
  if (widget.adaptive && widget.style == "ink") {
    val dark = context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
    return if (dark) Palette("#16181c", "#f5f7fa", "#65dbca") else Palette("#ffffff", "#17191d", "#006c67")
  }
  return colors[widget.style] ?: coast
}
private val colors = mapOf(
  "coast" to coast,
  "ink" to Palette("#191919", "#ffffff", "#d9d9d9"),
  "meadow" to Palette("#e1f1cf", "#193317", "#325225"),
  "lilac" to Palette("#eee6fd", "#2f2047", "#604280")
)

private fun RemoteViews.visible(view: Int, show: Boolean) = setViewVisibility(view, if (show) View.VISIBLE else View.GONE)
private fun RemoteViews.text(view: Int, value: CharSequence?, color: Int) {
  visible(view, !value.isNullOrBlank())
  setTextViewText(view, value)
  setTextColor(view, color)
}

private fun stamp(context: Context, start: Long, end: Long = start) = DateUtils.formatDateRange(
  context, start, end, DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_ABBREV_MONTH or DateUtils.FORMAT_SHOW_TIME
)

private fun headline(value: String, label: String, scale: Float, color: Int) = SpannableString("$value\n$label").apply {
  setSpan(RelativeSizeSpan(scale), 0, value.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
  setSpan(ForegroundColorSpan(color), 0, value.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
}

private fun frame(context: Context, manager: AppWidgetManager, id: Int, widget: SavedWidget): Frame {
  val options = manager.getAppWidgetOptions(id)
  val wide = context.resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE
  val w = options.getInt(if (wide) AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH else AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH)
  val h = options.getInt(if (wide) AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT else AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT)
  return frameOf(widget.size, w.takeIf { it > 0 } ?: options.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH),
    h.takeIf { it > 0 } ?: options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT))
}

// Draws the art into the surface at the widget's current size and keeps text off its reserved side.
// A failure (an odd launcher size, low memory) leaves the stock surface.
private fun paintArt(context: Context, views: RemoteViews, art: WidgetArt, widget: SavedWidget, frame: Frame, stock: Int): Boolean = try {
  val density = context.resources.displayMetrics.density
  val wDp = frame.width
  val hDp = frame.height
  // Leave space for the optional 90k-pixel data plot in the same RemoteViews transaction.
  val px = minOf(density, 2f, kotlin.math.sqrt(MAX_ART_PIXELS / (wDp.toFloat() * hDp)))
  val w = (wDp * px).toInt().coerceIn(1, 1200)
  val h = (hDp * px).toInt().coerceIn(1, 1200)
  views.setImageViewBitmap(R.id.bw_surface, art.render(w, h, 24 * px, widget.items.firstOrNull()?.value?.toDouble(), stock))
  views.setInt(R.id.bw_surface, "setColorFilter", Color.TRANSPARENT)
  val pad = art.reserve((wDp * density).toInt(), (hDp * density).toInt())
  val base = (14 * density).toInt()
  views.setViewPadding(R.id.bw_body, base + pad[0], pad[1], base + pad[2], (8 * density).toInt() + pad[3])
  true
} catch (_: Exception) {
  false
} catch (_: OutOfMemoryError) {
  false
}

private const val MAX_ART_PIXELS = 110_000f
// Pixels for all pictures in one update, the same total as art plus plot. A picture that follows
// dark mode carries two bitmaps and splits it.
internal val DRAWING_BUDGETS = floatArrayOf(200_000f, 90_000f)
private val ACTION_VIEWS = intArrayOf(R.id.bw_action0, R.id.bw_action1, R.id.bw_action2, R.id.bw_action3,
  R.id.bw_action4, R.id.bw_action5, R.id.bw_action6, R.id.bw_action7, R.id.bw_action8, R.id.bw_action9,
  R.id.bw_action10, R.id.bw_action11)
internal const val OPEN_USAGE = "app.botkins.widgets.USAGE"

/** The pictures for a face at the launcher's size: light, then dark only when a color differs. */
internal fun Face.pictures(wDp: Int, hDp: Int, density: Float, budget: Float): Pair<android.graphics.Bitmap, android.graphics.Bitmap?> {
  val px = drawingScale(wDp, hDp, density, if (adaptive) budget / 2 else budget)
  val w = (wDp * px).toInt().coerceIn(1, 1600)
  val h = (hDp * px).toInt().coerceIn(1, 1600)
  val light = render(w, h, 24 * px, dark = false)
  return light to if (adaptive) render(w, h, 24 * px, dark = true) else null
}

// A custom layout is one picture with native, labelled tap targets over its actions. Every
// target is an immutable intent for this widget's own chat or usage screen. Null keeps the list.
internal fun drawingViews(context: Context, id: Int, widget: SavedWidget, face: Face, frame: Frame, now: Long, budget: Float): RemoteViews? {
  val (light, dark) = try {
    face.pictures(frame.width, frame.height, context.resources.displayMetrics.density, budget)
  } catch (_: Exception) {
    return null
  } catch (_: OutOfMemoryError) {
    return null
  }
  val views = RemoteViews(context.packageName, R.layout.botkins_widget_drawing)
  val stale = widget.stale(now)
  val description = listOfNotNull(widget.title, face.description(), context.getString(R.string.bw_stale).takeIf { stale })
    .joinToString(". ")
  views.setImageViewBitmap(R.id.bw_light, light)
  views.setImageViewBitmap(R.id.bw_dark, dark ?: light)
  for (picture in listOf(R.id.bw_light, R.id.bw_dark)) views.setContentDescription(picture, description)
  views.visible(R.id.bw_stale, stale)
  val target = Uri.parse("botkins-widget://instance/$id/${widget.token}")
  val chat = PendingIntent.getActivity(context, id, Intent(context, WidgetOpenActivity::class.java).setData(target), PendingIntent.FLAG_IMMUTABLE)
  views.setOnClickPendingIntent(R.id.bw_root, chat)
  // Before Android 12 a RemoteViews child can't be placed, so the whole widget opens the chat.
  val actions = if (Build.VERSION.SDK_INT >= 31) face.actions(frame.width.toFloat(), frame.height.toFloat()) else emptyList()
  ACTION_VIEWS.forEachIndexed { i, view ->
    val action = actions.getOrNull(i)
    views.visible(view, action != null)
    if (action != null && Build.VERSION.SDK_INT >= 31) {
      val (kind, label, box) = action
      views.setViewLayoutWidth(view, box.width(), TypedValue.COMPLEX_UNIT_DIP)
      views.setViewLayoutHeight(view, box.height(), TypedValue.COMPLEX_UNIT_DIP)
      views.setViewLayoutMargin(view, RemoteViews.MARGIN_LEFT, box.left, TypedValue.COMPLEX_UNIT_DIP)
      views.setViewLayoutMargin(view, RemoteViews.MARGIN_TOP, box.top, TypedValue.COMPLEX_UNIT_DIP)
      views.setContentDescription(view, label)
      views.setOnClickPendingIntent(view, if (kind == "usage") PendingIntent.getActivity(context, id,
        Intent(context, WidgetOpenActivity::class.java).setAction(OPEN_USAGE).setData(target), PendingIntent.FLAG_IMMUTABLE) else chat)
    }
  }
  return views
}

internal object WidgetViews {
  @Suppress("DEPRECATION") // RemoteViewsService keeps scrollable, variable-size rows on pre-31 launchers.
  fun render(context: Context, manager: AppWidgetManager, id: Int, widget: SavedWidget?, now: Long, withArt: Boolean = true) {
    if (widget == null) {
      val views = RemoteViews(context.packageName, R.layout.botkins_widget_empty)
      val choose = Intent(context, WidgetConfigureActivity::class.java).putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id)
      views.setOnClickPendingIntent(R.id.bw_root, PendingIntent.getActivity(context, id, choose, PendingIntent.FLAG_IMMUTABLE))
      views.setTextViewText(R.id.bw_message, context.getString(R.string.bw_unavailable))
      manager.updateAppWidget(id, views)
      return
    }

    val frame = frame(context, manager, id, widget)
    if (withArt) widget.drawing?.face(frame.family)?.let { face ->
      for (budget in DRAWING_BUDGETS) {
        val views = drawingViews(context, id, widget, face, frame, now, budget) ?: break
        try {
          manager.updateAppWidget(id, views)
          return
        } catch (_: RuntimeException) {
          // TransactionTooLarge on this launcher: try a smaller picture, then the readable list.
        }
      }
    }
    val small = frame.family == "small"
    val large = frame.below || frame.family == "extraLarge"
    val art = if (withArt) widget.art(frame.family) else null
    var palette = paletteOf(context, widget, art)
    val views = RemoteViews(context.packageName, R.layout.botkins_widget)
    val target = Uri.parse("botkins-widget://instance/$id/${widget.token}")
    val open = Intent(context, WidgetOpenActivity::class.java).setData(target)
    views.setOnClickPendingIntent(R.id.bw_root, PendingIntent.getActivity(context, id, open, PendingIntent.FLAG_IMMUTABLE))
    val drawn = art?.let { paintArt(context, views, it, widget, frame, palette.background) } == true
    if (art != null && !drawn) palette = paletteOf(context, widget, null)
    if (!drawn) views.setInt(R.id.bw_surface, "setColorFilter", palette.background)
    views.visible(R.id.bw_coast, !drawn && widget.kind == "agenda" && palette == coast && !small)
    views.text(R.id.bw_title, widget.title, palette.text)
    views.visible(R.id.bw_add, widget.kind == "groceries")
    if (widget.kind == "groceries") {
      val add = Intent(context, GroceryEntryActivity::class.java).setData(target)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
      views.text(R.id.bw_add, if (small) "+" else context.getString(R.string.bw_add_groceries), palette.accent)
      views.setOnClickPendingIntent(R.id.bw_add, PendingIntent.getActivity(context, id, add, PendingIntent.FLAG_IMMUTABLE))
    }
    views.setTextViewTextSize(R.id.bw_title, TypedValue.COMPLEX_UNIT_SP, if (large) 21f else if (small) 15f else 17f)
    val status = listOfNotNull(
      context.getString(R.string.bw_stale).takeIf { widget.stale(now) },
      widget.updatedAt.takeIf { it > 0 && widget.kind != "score" }?.let { context.getString(R.string.bw_updated, stamp(context, it)) },
      widget.source?.takeUnless { small }
    ).joinToString(" \u00b7 ")
    views.text(R.id.bw_stamp, status.takeUnless { widget.kind == "score" }, palette.accent)
    val numeric = widget.kind in listOf("forecast", "progress", "metric")
    val plot = if (withArt && numeric && !small) runCatching {
      val pad = if (drawn) art?.reserve(frame.width, frame.height) else null
      val area = if (pad == null) frame else frame.copy(width = frame.width - pad[0] - pad[2], height = frame.height - pad[1] - pad[3])
      widget.plot(area, palette)
    }.getOrNull() else null
    views.visible(R.id.bw_beside, plot != null && !frame.below)
    views.visible(R.id.bw_below, plot != null && frame.below)
    if (plot != null) {
      val idPlot = if (frame.below) R.id.bw_below else R.id.bw_beside
      views.setImageViewBitmap(idPlot, plot.image)
      views.setContentDescription(idPlot, plot.description)
    }

    val collection = widget.kind in listOf("agenda", "list", "groceries")
    val score = widget.validScore
    views.visible(R.id.bw_scores, score)
    views.visible(R.id.bw_list, collection)
    views.visible(R.id.bw_data, !collection && !score)
    when {
      collection -> {
        val adapter = Intent(context, WidgetRowsService::class.java).setData(target)
        views.setRemoteAdapter(R.id.bw_list, adapter)
        val template = PendingIntent.getActivity(context, id, Intent(open).setAction("app.botkins.widgets.ROW"), mutableFlag())
        views.setPendingIntentTemplate(R.id.bw_list, template)
        val empty = when {
          widget.kind != "agenda" -> R.string.bw_no_items
          widget.stale(now) -> R.string.bw_refresh
          else -> R.string.bw_no_events
        }
        views.setTextViewText(R.id.bw_message, context.getString(empty))
        views.setTextColor(R.id.bw_message, palette.text)
        views.setEmptyView(R.id.bw_list, R.id.bw_data)
      }
      score -> {
        listOf(R.id.bw_left, R.id.bw_right).forEachIndexed { side, view ->
          val item = widget.items[side]
          val value = NumberFormat.getInstance().format(widget.score(side))
          val scale = if (large) 2.8f else if (small) 1.35f else 1.8f
          views.text(view, headline("$value +", item.label, scale, palette.accent), palette.text)
          views.setContentDescription(view, context.getString(R.string.bw_point, item.label, value))
          val point = Intent(context, BotkinsWidgetProvider::class.java).setAction(POINT).setData(target)
            .putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id).putExtra("side", side).putExtra("updatedAt", widget.updatedAt)
          views.setOnClickPendingIntent(view, PendingIntent.getBroadcast(context, side, point,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))
        }
      }
      else -> {
        val item = widget.items.firstOrNull()
        val format = NumberFormat.getInstance()
        val label = when {
          item == null -> ""
          widget.kind == "forecast" -> "${item.weatherName()} · ${item.rangeText()}"
          widget.kind == "progress" && widget.goal != null -> "Goal: ${format.format(widget.goal)} · ${widget.progressLabel().orEmpty()}"
          else -> listOfNotNull(item.label.takeUnless { it == widget.title && item.value != null }, item.detail).joinToString("\n")
        }
        val reading = item?.value ?: item?.high
        val value = reading?.let {
          val unit = widget.unit.orEmpty()
          val prefix = if (item?.value == null && item?.high != null) "High " else ""
          prefix + format.format(it) + (if (unit.startsWith("°") || unit == "%" || unit.isEmpty()) "" else " ") + unit
        }
        val message = when {
          widget.kind == "score" -> context.getString(R.string.bw_no_score)
          item == null -> context.getString(R.string.bw_no_data)
          value == null -> label
          else -> headline(value, label, if (frame.height < 150) 1.25f else if (large) 2.1f else 1.65f, palette.accent)
        }
        views.text(R.id.bw_message, message, palette.text)
      }
    }
    try {
      manager.updateAppWidget(id, views)
    } catch (e: RuntimeException) {
      // A launcher can still refuse the art bitmap (TransactionTooLarge). Show the stock widget instead.
      if (!drawn && plot == null) throw e
      return render(context, manager, id, widget, now, withArt = false)
    }
    if (collection) manager.notifyAppWidgetViewDataChanged(id, R.id.bw_list)
  }
}

private data class Row(val label: String, val detail: String?, val heading: String? = null, val event: Int? = null)

class WidgetRowsService : RemoteViewsService() {
  override fun onGetViewFactory(intent: Intent): RemoteViewsFactory = Rows(applicationContext, intent.data)

  private class Rows(private val context: Context, private val target: Uri?) : RemoteViewsFactory {
    private var rows = emptyList<Row>()
    private var palette = coast
    private var updatedAt = 0L

    override fun onCreate() = Unit
    override fun onDestroy() { rows = emptyList() }
    override fun getCount() = rows.size
    override fun getLoadingView(): RemoteViews? = null
    override fun getViewTypeCount() = 1
    override fun getItemId(position: Int) = position.toLong()
    override fun hasStableIds() = false

    override fun onDataSetChanged() {
      rows = emptyList()
      val id = target?.pathSegments?.firstOrNull()?.toIntOrNull() ?: return
      val widget = WidgetStore.load(context).bound(id)?.takeIf { it.token == target.lastPathSegment } ?: return
      val family = frame(context, AppWidgetManager.getInstance(context), id, widget).family
      palette = paletteOf(context, widget, widget.art(family))
      updatedAt = widget.updatedAt
      val now = System.currentTimeMillis()
      rows = when (widget.kind) {
        "agenda" -> widget.agenda(now).map { index ->
          val item = widget.items[index]
          val at = requireNotNull(item.at)
          Row(item.label, item.detail, stamp(context, at, item.until ?: at), index.takeIf { widget.join(it, now) != null })
        }
        "groceries" -> {
          val sorted = Groceries(widget).sorted()
          sorted.mapIndexed { index, item ->
            Row(item.label, item.detail, item.aisle.takeIf { it != sorted.getOrNull(index - 1)?.aisle })
          }
        }
        "list" -> widget.items.map { item ->
          val value = item.value?.let { NumberFormat.getInstance().format(it) }
          Row(listOfNotNull(item.label, value).joinToString(" \u00b7 "), item.detail)
        }
        else -> emptyList()
      }
    }

    override fun getViewAt(position: Int): RemoteViews? {
      val row = rows.getOrNull(position) ?: return null
      return RemoteViews(context.packageName, R.layout.botkins_widget_row).apply {
        text(R.id.bw_when, row.heading, palette.accent)
        text(R.id.bw_label, row.label, palette.text)
        text(R.id.bw_detail, row.detail, palette.text)
        setOnClickFillInIntent(R.id.bw_content, Intent())
        visible(R.id.bw_join, row.event != null)
        if (row.event != null) {
          setTextColor(R.id.bw_join, palette.accent)
          setContentDescription(R.id.bw_join, context.getString(R.string.bw_join_event, row.label))
          setOnClickFillInIntent(R.id.bw_join, Intent().putExtra("event", row.event).putExtra("updatedAt", updatedAt))
        }
      }
    }
  }
}
