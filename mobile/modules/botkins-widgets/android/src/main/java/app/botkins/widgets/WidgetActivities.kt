package app.botkins.widgets

import android.app.Activity
import android.appwidget.AppWidgetManager
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.ArrayAdapter
import android.widget.ListView
import android.widget.TextView
import android.widget.Toast

class WidgetConfigureActivity : Activity() {
  override fun onCreate(state: Bundle?) {
    if (Build.VERSION.SDK_INT >= 29) setTheme(android.R.style.Theme_DeviceDefault_DayNight)
    super.onCreate(state)
    val id = intent.widgetId()
    val result = Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id)
    setResult(RESULT_CANCELED, result)
    if (AppWidgetManager.getInstance(this).getAppWidgetInfo(id)?.provider != WidgetStore.provider(this)) {
      finish()
      return
    }
    window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
    val saved = WidgetStore.load(this).widgets
    if (saved.isEmpty()) {
      setContentView(TextView(this).apply { gravity = Gravity.CENTER; setText(R.string.bw_no_saved) })
      return
    }
    val list = ListView(this)
    list.fitsSystemWindows = true
    list.adapter = object : ArrayAdapter<SavedWidget>(this, android.R.layout.simple_list_item_2, android.R.id.text1, saved) {
      override fun getView(position: Int, convertView: View?, parent: ViewGroup): View {
        val row = super.getView(position, convertView, parent)
        val widget = saved[position]
        row.findViewById<TextView>(android.R.id.text1).text = widget.title
        row.findViewById<TextView>(android.R.id.text2).text =
          listOfNotNull(widget.computer, widget.source, widget.size).joinToString(" \u00b7 ")
        return row
      }
    }
    list.setOnItemClickListener { _, _, position, _ ->
      if (WidgetStore.bind(this, id, saved[position].token)) setResult(RESULT_OK, result)
      else Toast.makeText(this, R.string.bw_unavailable, Toast.LENGTH_SHORT).show()
      finish()
    }
    setContentView(list)
  }
}

internal fun SavedWidget.chatUri(): Uri = Uri.Builder().scheme("botkins").authority("open").appendPath("chat")
  .appendPath(chatId).appendQueryParameter("host", key.hostId).build()

/** Usage › Plans and limits on this widget's own computer (mobile/src/app/open/usage.tsx). */
internal fun SavedWidget.usageUri(): Uri = Uri.Builder().scheme("botkins").authority("open").appendPath("usage")
  .appendQueryParameter("host", key.hostId).build()

/** Where a widget tap goes. A drawn usage action names only its kind; the computer comes from the saved widget. */
internal fun SavedWidget.openUri(action: String?): Uri =
  if (action == OPEN_USAGE && drawing?.offers("usage") == true) usageUri() else chatUri()

// A ListView has one mutable PendingIntent template. Resolve only a row index, never a
// fill-in URL, and recheck permission and expiry even if Android delayed the alarm.
class WidgetOpenActivity : Activity() {
  override fun onCreate(state: Bundle?) {
    super.onCreate(state)
    val target = intent.data
    val id = target?.pathSegments?.firstOrNull()?.toIntOrNull()
    val widget = id?.let { WidgetStore.load(this).bound(it) }
    if (widget == null || widget.token != target.lastPathSegment) {
      Toast.makeText(this, R.string.bw_unavailable, Toast.LENGTH_SHORT).show()
      finish()
      return
    }
    val event = intent.getIntExtra("event", -1)
    val now = System.currentTimeMillis()
    val link = if (event >= 0 && widget.updatedAt == intent.getLongExtra("updatedAt", -1L)) widget.join(event, now) else null
    if (event >= 0 && link == null) {
      Toast.makeText(this, R.string.bw_join_unavailable, Toast.LENGTH_SHORT).show()
      sendBroadcast(Intent(this, BotkinsWidgetProvider::class.java).setAction(BOUNDARY))
    }
    val destination = if (link != null) {
      Intent(Intent.ACTION_VIEW, Uri.parse(link).normalizeScheme()).addCategory(Intent.CATEGORY_BROWSABLE)
    } else {
      Intent(Intent.ACTION_VIEW, widget.openUri(intent.action)).setPackage(packageName)
    }
    try {
      startActivity(destination.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    } catch (_: ActivityNotFoundException) {
      Toast.makeText(this, R.string.bw_open_failed, Toast.LENGTH_SHORT).show()
    } finally {
      finish()
    }
  }
}
