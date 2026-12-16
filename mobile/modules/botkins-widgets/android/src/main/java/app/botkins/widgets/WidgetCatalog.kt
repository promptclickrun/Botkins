package app.botkins.widgets

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.net.URI
import java.net.URISyntaxException
import java.util.UUID

internal data class WidgetKey(val hostId: String, val widgetId: String)

internal data class Item(
  val label: String,
  val detail: String?,
  val value: Number?,
  val at: Long?,
  val until: Long?,
  val url: String?,
  val aisle: String?,
  val high: Double? = null,
  val low: Double? = null,
  val condition: String? = null
) {
  val expires: Long? get() = until ?: at
  fun upcoming(now: Long) = at != null && (until ?: at) >= at && (until ?: at) > now
}

private fun JSONObject.text(key: String) = (opt(key) as? String)?.takeIf { it.isNotBlank() }
private fun JSONObject.millis(key: String) = (opt(key) as? Number)?.toLong()

private fun https(value: String): Boolean = try {
  val uri = URI(value)
  uri.scheme.equals("https", ignoreCase = true) && !uri.host.isNullOrBlank() && uri.userInfo == null
} catch (_: URISyntaxException) {
  false
}

internal class SavedWidget(val token: String, private val entry: JSONObject) {
  private val data = entry.getJSONObject("widget")
  val key = WidgetKey(entry.getString("hostId"), data.getString("id"))
  val computer = entry.getString("name")
  val chatId = data.getString("chatId")
  val title = data.getString("title")
  val kind = data.getString("kind")
  val size = data.text("tabletSize") ?: data.getString("size")
  val style = data.getString("style")
  val source = data.text("source")
  val updatedAt = data.getLong("updatedAt")
  val local = entry.getJSONObject("local")
  fun art(family: String): WidgetArt? {
    val root = data.optJSONObject("art") ?: return null
    WidgetArt.from(root.optJSONObject(family))?.let { return it }
    // A size-only scene still has a normalized root with a box and empty
    // layers. Don't replace another size's adaptive background with that box.
    if (root.optJSONArray("layers")?.length() == 0 && root.isNull("palette") &&
        root.isNull("background") && root.isNull("reserve")) return null
    return WidgetArt.from(root)
  }
  /** The host's checked custom layout, or null for a list, an older host or a drawing this build can't read. */
  val drawing: WidgetDrawing? by lazy { data.optJSONObject("drawing")?.let(WidgetDrawing::from) }
  /** A plain ink widget follows the system's light and dark mode. */
  val adaptive = data.opt("adaptive") == true
  val unit = data.text("unit")?.takeIf { it.length <= 12 }
  /** A progress widget's target and how it draws it. */
  val goal = data.optDouble("goal").takeIf { it.isFinite() && it > 0 }
  val shape = data.text("shape") ?: "ring"
  fun snapshot() = entry.toString()
  val items = data.getJSONArray("items").let { rows ->
    List(rows.length()) { index ->
      val row = rows.getJSONObject(index)
      Item(row.getString("label"), row.text("detail"), row.opt("value") as? Number,
        row.millis("at"), row.millis("until"), row.text("url"), row.text("aisle"),
        row.optDouble("high").takeIf(Double::isFinite), row.optDouble("low").takeIf(Double::isFinite), row.text("condition"))
    }
  }

  private val staleAt = data.optLong("everyMinutes").takeIf { it > 0 }?.let { updatedAt + it * 120_000L }
  val refreshes get() = staleAt != null

  fun stale(now: Long) = updatedAt <= 0 || data.optBoolean("stale") || (staleAt != null && now >= staleAt)

  fun agenda(now: Long) = if (stale(now)) emptyList() else
    items.indices.filter { items[it].upcoming(now) }.sortedBy { items[it].at }

  fun join(index: Int, now: Long): String? {
    if (kind != "agenda" || data.opt("showJoin") != true || stale(now)) return null
    val item = items.getOrNull(index) ?: return null
    if (!item.upcoming(now)) return null
    return item.url?.takeIf(::https)
  }

  fun nextBoundary(now: Long): Long? {
    if (stale(now) || kind == "score") return null
    val expiry = if (kind == "agenda") items.filter { it.upcoming(now) }.mapNotNull { it.expires }.minOrNull() else null
    return listOfNotNull(expiry, staleAt).minOrNull()
  }

  val validScore = kind == "score" && items.size == 2 && items.all { item ->
    item.value != null && item.value.toDouble() == item.value.toLong().toDouble()
  }

  fun score(index: Int): Long = (local.opt("point$index") as? Number)?.toLong() ?: requireNotNull(items[index].value).toLong()

  fun increment(index: Int): Boolean {
    if (!validScore || index !in items.indices || score(index) == Long.MAX_VALUE) return false
    for (side in items.indices) local.put("point$side", score(side))
    local.put("point$index", score(index) + 1)
    return true
  }
}

// A random token lasts for one saved widget's lifetime. Launcher intents never need
// a host, thread, meeting URL or label, and cannot follow a deleted widget's reused id.
internal class WidgetCatalog(private val root: JSONObject = JSONObject()) {
  private val entries = root.optJSONObject("entries") ?: JSONObject().also { root.put("entries", it) }
  private val bindings = root.optJSONObject("bindings") ?: JSONObject().also { root.put("bindings", it) }
  val widgets = entries.keys().asSequence().map { SavedWidget(it, entries.getJSONObject(it)) }.toList()

  fun encode(): String = root.toString()
  fun find(key: WidgetKey) = widgets.singleOrNull { it.key == key }
  fun bound(id: Int) = widgets.firstOrNull { it.token == bindings.text(id.toString()) }
  fun forget(id: Int) { bindings.remove(id.toString()) }

  fun bind(id: Int, token: String): Boolean {
    if (widgets.none { it.token == token }) return false
    bindings.put(id.toString(), token)
    return true
  }

  fun replace(json: String, paired: Set<String> = emptySet()): WidgetCatalog = try {
    val hosts = JSONObject(json)
    val next = JSONObject()
    for (widget in widgets) {
      if (widget.key.hostId in paired && !hosts.has(widget.key.hostId)) {
        next.put(widget.token, entries.getJSONObject(widget.token))
      }
    }
    val keys = mutableSetOf<WidgetKey>()
    for (hostId in hosts.keys()) {
      val host = hosts.getJSONObject(hostId)
      val list = host.getJSONArray("widgets")
      for (i in 0 until list.length()) {
        val widget = displayData(list.getJSONObject(i))
        val key = WidgetKey(hostId, widget.getString("id"))
        require(hostId.isNotBlank() && keys.add(key)) { "Invalid widget identity." }
        val old = find(key)?.takeIf { it.chatId == widget.getString("chatId") && it.kind == widget.getString("kind") }
        val token = old?.token ?: UUID.randomUUID().toString()
        val local = old?.local ?: JSONObject()
        val entry = JSONObject().put("hostId", hostId).put("name", host.getString("name"))
          .put("widget", widget).put("local", local)
        val saved = SavedWidget(token, entry)
        if (saved.kind == "groceries") Groceries(saved).rememberAisles()
        if (saved.kind == "score" && old != null && old.items.map { it.label } != saved.items.map { it.label }) {
          entry.put("local", JSONObject())
        }
        next.put(token, entry)
      }
    }
    val kept = JSONObject()
    for (id in bindings.keys()) {
      val token = bindings.getString(id)
      if (next.has(token)) kept.put(id, token)
    }
    WidgetCatalog(JSONObject().put("entries", next).put("bindings", kept))
  } catch (_: JSONException) {
    // Android's JSON exception can include the complete input. Never send it to JS or logs.
    throw IllegalArgumentException("Invalid widget snapshot.")
  }

  private fun displayData(raw: JSONObject): JSONObject {
    require(raw.text("id") != null && raw.text("chatId") != null) { "Missing widget identity." }
    val widget = JSONObject(raw, arrayOf("id", "chatId", "title", "kind", "size", "style", "source",
      "showJoin", "showNotes", "updatedAt", "everyMinutes", "stale", "revision", "adaptive", "goal", "shape", "unit", "tabletSize"))
    val rows = raw.getJSONArray("items")
    val items = JSONArray()
    for (i in 0 until rows.length()) {
      val row = rows.getJSONObject(i)
      val item = JSONObject(row, arrayOf("label", "value", "at", "until", "aisle", "high", "low", "condition"))
      if (raw.opt("showNotes") == true) item.put("detail", row.text("detail"))
      if (raw.optString("kind") == "agenda" && raw.opt("showJoin") == true) {
        item.put("url", row.text("url")?.takeIf(::https))
      }
      items.put(item)
    }
    raw.optJSONObject("art")?.let { widget.put("art", it) }
    // Kept as sent. A drawing this build can't read still leaves the list readable, and a later
    // build with a newer reader can paint it without another sync.
    raw.optJSONObject("drawing")?.let { widget.put("drawing", it) }
    return widget.put("items", items)
  }
}
