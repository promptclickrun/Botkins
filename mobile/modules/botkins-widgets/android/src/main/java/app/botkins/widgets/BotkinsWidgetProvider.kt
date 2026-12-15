package app.botkins.widgets

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import java.util.UUID
import java.util.concurrent.Executors

internal const val PIN = "app.botkins.widgets.PIN"
internal const val POINT = "app.botkins.widgets.POINT"
internal const val BOUNDARY = "app.botkins.widgets.BOUNDARY"
internal fun mutableFlag() = if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
internal fun Intent.widgetId() = getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID)

internal fun requestPin(context: Context, key: WidgetKey): Boolean {
  if (Build.VERSION.SDK_INT < 26) return false
  val manager = AppWidgetManager.getInstance(context)
  if (!manager.isRequestPinAppWidgetSupported) return false
  val saved = WidgetStore.load(context).find(key) ?: return false
  // The launcher supplies EXTRA_APPWIDGET_ID only after confirmation.
  val intent = Intent(context, BotkinsWidgetProvider::class.java).setAction(PIN)
    .setData(Uri.parse("botkins-widget://pin/${UUID.randomUUID()}/${saved.token}"))
  val callback = PendingIntent.getBroadcast(context, 0, intent, PendingIntent.FLAG_ONE_SHOT or mutableFlag())
  return try {
    manager.requestPinAppWidget(WidgetStore.provider(context), null, callback)
  } catch (_: IllegalStateException) {
    false // The app left the foreground before the launcher received the request.
  }
}

class BotkinsWidgetProvider : AppWidgetProvider() {
  private companion object {
    val worker = Executors.newSingleThreadExecutor()
  }

  override fun onReceive(context: Context, intent: Intent) {
    val pending = goAsync()
    worker.execute {
      try {
        when (intent.action) {
          PIN -> intent.data?.lastPathSegment?.let { WidgetStore.bind(context, intent.widgetId(), it) }
          POINT -> WidgetStore.update(context) { catalog ->
            val widget = catalog.bound(intent.widgetId())
            if (widget != null && widget.token == intent.data?.lastPathSegment &&
              widget.updatedAt == intent.getLongExtra("updatedAt", -1L)) {
              widget.increment(intent.getIntExtra("side", -1))
            }
            catalog
          }
          AppWidgetManager.ACTION_APPWIDGET_DELETED -> WidgetStore.update(context, force = true) {
            it.forget(intent.widgetId())
            it
          }
          AppWidgetManager.ACTION_APPWIDGET_DISABLED, AppWidgetManager.ACTION_APPWIDGET_UPDATE,
          AppWidgetManager.ACTION_APPWIDGET_OPTIONS_CHANGED, Intent.ACTION_BOOT_COMPLETED,
          Intent.ACTION_MY_PACKAGE_REPLACED, Intent.ACTION_TIMEZONE_CHANGED, Intent.ACTION_TIME_CHANGED,
          Intent.ACTION_LOCALE_CHANGED, BOUNDARY -> WidgetStore.update(context, force = true)
        }
      } finally {
        pending.finish()
      }
    }
  }
}
