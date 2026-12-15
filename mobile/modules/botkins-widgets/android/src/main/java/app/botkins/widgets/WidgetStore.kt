package app.botkins.widgets

import android.app.AlarmManager
import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.util.AtomicFile
import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.io.FileNotFoundException

internal object WidgetStore {
  fun provider(context: Context) = ComponentName(context, BotkinsWidgetProvider::class.java)
  private fun file(context: Context) = AtomicFile(File(context.noBackupFilesDir, "botkins-widgets.json"))

  @Synchronized
  fun load(context: Context): WidgetCatalog = try {
    WidgetCatalog(JSONObject(file(context).readFully().toString(Charsets.UTF_8)))
  } catch (_: FileNotFoundException) {
    WidgetCatalog()
  } catch (_: JSONException) {
    throw IllegalStateException("Cannot read saved widgets.")
  }

  private fun save(context: Context, json: String) {
    val file = file(context)
    val out = file.startWrite()
    var complete = false
    try {
      out.write(json.toByteArray())
      file.finishWrite(out)
      complete = true
    } finally {
      if (!complete) file.failWrite(out)
    }
  }

  @Synchronized
  fun update(context: Context, force: Boolean = false, change: (WidgetCatalog) -> WidgetCatalog = { it }) {
    val manager = AppWidgetManager.getInstance(context)
    val ids = manager.getAppWidgetIds(provider(context))
    val current = load(context)
    val before = current.encode()
    val shown = ids.associateWith { current.bound(it)?.snapshot() }
    val next = change(current)
    val after = next.encode()
    if (before != after) save(context, after) else if (!force) return
    if (ids.isEmpty() && !force) return

    val now = System.currentTimeMillis()
    var boundary: Long? = null
    for (id in ids) {
      val widget = next.bound(id)
      if (force || shown[id] != widget?.snapshot()) WidgetViews.render(context, manager, id, widget, now)
      val at = widget?.nextBoundary(now) ?: continue
      if (boundary == null || at < boundary) boundary = at
    }
    // Only pinned content owns an alarm. Never wake the phone or request exact-alarm access.
    val alarms = context.getSystemService(AlarmManager::class.java) ?: return
    val intent = Intent(context, BotkinsWidgetProvider::class.java).setAction(BOUNDARY)
    val tick = PendingIntent.getBroadcast(context, 0, intent, PendingIntent.FLAG_IMMUTABLE)
    if (boundary == null) alarms.cancel(tick) else alarms.setWindow(AlarmManager.RTC, boundary, 600_000L, tick)
  }

  fun bind(context: Context, id: Int, token: String): Boolean {
    if (AppWidgetManager.getInstance(context).getAppWidgetInfo(id)?.provider != provider(context)) return false
    var bound = false
    update(context, force = true) { catalog ->
      bound = catalog.bind(id, token)
      catalog
    }
    return bound
  }
}

internal fun addGroceries(context: Context, id: Int, token: String, labels: List<String>): GroceryResult {
  var result = GroceryResult.UNAVAILABLE
  WidgetStore.update(context) { catalog ->
    val widget = catalog.bound(id)
    if (widget?.token == token && widget.kind == "groceries") result = Groceries(widget).add(labels)
    catalog
  }
  return result
}
