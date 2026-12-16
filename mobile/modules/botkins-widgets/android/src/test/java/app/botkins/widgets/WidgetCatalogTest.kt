package app.botkins.widgets

import org.json.JSONObject

// Standalone Kotlin checks: compile with the provider and run WidgetCatalogTestKt
// with the Android framework implementations (android-all, not the SDK stubs).
private const val NOW = 1_800_000_000_000L
private fun widget(kind: String, items: String, id: String = "id", settings: String = "") = """{
  "id":"$id", "title":"Saved", "chatId":"raw/chat %?", "size":"medium", "style":"coast",
  "revision":1, "kind":"$kind", "updatedAt":$NOW, "items":[$items]$settings
}"""
private fun host(vararg widgets: String) = """{"name":"Computer","widgets":[${widgets.joinToString()}]}"""
private fun snapshot(widget: String) = """{"a":${host(widget)}}"""

private fun scoresAndBindings() {
  val teams = """{"label":"A","value":1},{"label":"B","value":3}"""
  val score = widget("score", teams)
  val other = widget("score", teams, "second")
  val json = """{"a":${host(score, other)},"b":${host(score)}}"""
  val catalog = WidgetCatalog().replace(json)
  val special = WidgetCatalog().replace("""{"a&b/%":${host(score)}}""").widgets.single()
  check(special.chatUri().toString() == "botkins://open/chat/raw%2Fchat%20%25%3F?host=a%26b%2F%25")
  val token = catalog.find(WidgetKey("a", "id"))!!.token
  check(catalog.find(WidgetKey("missing", "id")) == null)
  check(!catalog.bind(1, "missing") && catalog.bound(1) == null)
  check(catalog.bind(1, token) && catalog.bind(2, token))
  check(catalog.bound(1)!!.increment(0) && catalog.bound(2)!!.increment(0))
  check(!catalog.bound(1)!!.increment(2))
  val restored = WidgetCatalog(JSONObject(catalog.encode())).replace(json)
  check(restored.bound(1)!!.score(0) == 3L && restored.bound(2)!!.score(1) == 3L)
  check(restored.find(WidgetKey("b", "id"))!!.score(0) == 1L)
  check(restored.find(WidgetKey("a", "second"))!!.score(0) == 1L)
  val removed = restored.replace("""{"b":${host(score)}}""")
  check(removed.bound(1) == null && !removed.encode().contains(token))
  val readded = removed.replace(json)
  check(!readded.bind(2, token) && readded.find(WidgetKey("a", "id"))!!.score(0) == 1L)
  check(restored.replace(snapshot(other)).bound(1) == null)
  check(restored.replace("{}").widgets.isEmpty())
}

private fun agendaAndPrivacy() {
  val rows = """{"label":"Later","at":${NOW + 8_000_000},"url":"https://example.org/later"},
    {"label":"Now","at":${NOW - 20},"until":${NOW + 20},"detail":"prep","url":"https://example.org/now"},
    {"label":"Past","at":$NOW,"url":"https://example.org/past"},
    {"label":"Invalid","at":${NOW + 20},"until":${NOW + 5},"url":"https://example.org/invalid"},
    {"label":"Insecure","at":${NOW + 40},"url":"http://example.org/unsafe"},
    {"label":"Credentials","at":${NOW + 60},"url":"https://name@example.org/unsafe"}"""
  val show = """, "showNotes":true,"showJoin":true,"everyMinutes":30"""
  fun saved(options: String) = WidgetCatalog().replace(snapshot(widget("agenda", rows, settings = options)))
  val hidden = saved(""", "showNotes":false,"showJoin":false,"refresh":"instructions"""")
  check(listOf("instructions", "prep", "example.org").none { it in hidden.encode() })
  check(hidden.widgets.single().join(1, NOW) == null)
  val agenda = saved(show).widgets.single()
  check(agenda.chatId == "raw/chat %?" && agenda.items[1].detail == "prep")
  check(agenda.agenda(NOW) == listOf(1, 4, 5, 0) && agenda.nextBoundary(NOW) == NOW + 20)
  check(agenda.join(1, NOW) == "https://example.org/now" && agenda.join(1, NOW + 20) == null)
  check((2..5).all { agenda.join(it, NOW) == null })
  val stale = NOW + 3_600_000L
  check(agenda.nextBoundary(stale - 1) == stale && agenda.join(0, stale - 1) != null)
  check(agenda.nextBoundary(stale) == null && agenda.join(0, stale) == null && agenda.agenda(stale).isEmpty())
  check(saved(show + """, "stale":true""").widgets.single().join(0, NOW) == null)
}

private fun groceries() {
  val initial = widget("groceries", """{"label":"Milk","aisle":"Aisle 10"},{"label":"Salt","aisle":"Aisle 2"}""")
  val catalog = WidgetCatalog().replace(snapshot(initial))
  val groceries = Groceries(catalog.widgets.single())
  check(groceries.add(listOf("  MILK ")) == GroceryResult.DUPLICATE)
  check(groceries.add(listOf("Unclassified", "2 apples")) == GroceryResult.SAVED)
  check(groceries.sorted().map { it.aisle } == listOf("Aisle 2", "Aisle 10", "Produce", "Other"))
  val restored = WidgetCatalog(JSONObject(catalog.encode())).replace(snapshot(widget("groceries", """{"label":"Salt"}""")))
  val updated = Groceries(restored.widgets.single())
  check(updated.add(listOf("milk")) == GroceryResult.SAVED)
  check(updated.sorted().map { it.aisle } == listOf("Aisle 2", "Aisle 10", "Produce", "Other"))
  check(updated.add(listOf("a\nb")) == GroceryResult.INVALID && updated.add(listOf(" ")) == GroceryResult.INVALID)
  check(updated.add(List(97) { "new $it" }) == GroceryResult.SAVED)
  check(updated.add(listOf("one too many")) == GroceryResult.FULL)
  check(!restored.replace("{}").encode().contains("Aisle"))
}

private fun resizedWidgets() {
  check(frameOf("small", 360, 360).family == "large")
  check(frameOf("large", 360, 170).family == "medium")
  check(frameOf("large", 170, 170).family == "small")
  check(frameOf("large", 0, 0).family == "large")
  check(frameOf("small", 720, 350).let { it.family == "extraLarge" && !it.below })
  check(frameOf("extraLarge", 320, 670).let { it.family == "tall" && it.below })
  check(frameOf("tall", 0, 0).family == "tall")
  val art = """{"layers":[],"reserve":{"side":"right","fraction":0.2},"small":{"layers":[],"reserve":{"side":"top","fraction":0.4}}}"""
  val goal = WidgetCatalog().replace(snapshot(widget("progress", """{"label":"Read","value":18},{"label":"Earlier","value":1}""",
    settings = """, "goal":24,"shape":"marks","unit":"books","tabletSize":"extraLarge","adaptive":true,"art":$art"""))).widgets.single()
  check(goal.size == "extraLarge")
  check(goal.art("small")!!.reserve(100,100)[1] == 40 && goal.art("large")!!.reserve(100,100)[2] == 20)
  // The host normalizes a size-only scene into an empty top-level container.
  // Other sizes must keep their real background, not draw an empty scene.
  fun artFor(raw: String) = WidgetCatalog().replace(snapshot(widget("list", """{"label":"Entry"}""",
    settings = """, "art":$raw"""))).widgets.single()
  val single = artFor("""{"box":[340,160],"fit":"cover","anchor":"center","layers":[],"small":{"background":"#aadeff","layers":[]}}""")
  check(single.art("small") != null && single.art("medium") == null && single.art("tall") == null)
  check(artFor("""{"layers":[],"palette":{"bg":"#ffffff","fg":"#000000"}}""").art("large") != null)
  check(artFor("""{"layers":[],"background":"#aadeff"}""").art("large") != null)
  check(goal.goal == 24.0 && goal.shape == "marks" && goal.unit == "books" && goal.adaptive)
  check(goal.progressLabel() == "75%")
  check(goal.history() == listOf(1.0))
  val weather = WidgetCatalog().replace(snapshot(widget("forecast", """{"label":"Today","low":-4,"high":3,"value":0,"condition":"snow"}""",
    settings = """, "unit":"°C""""))).widgets.single()
  check(weather.items.single().low == -4.0 && weather.items.single().condition == "snow" && weather.unit == "°C")
  val meter = WidgetCatalog().replace(snapshot(widget("metric", """{"label":"Now","value":0},{"label":"8am","value":-2},{"label":"9am","value":1}"""))).widgets.single()
  check(meter.history() == listOf(-2.0, 1.0))
}

fun main() {
  resizedWidgets()
  val catalog = WidgetCatalog().replace(snapshot(widget("groceries", "")))
  val grocery = Groceries(catalog.widgets.single())
  val labels = groceryLabels(" Oats, bananas, Feta\nBANANAS, \n")
  check(labels.size == 3 && grocery.add(labels) == GroceryResult.SAVED)
  check(grocery.add(labels) == GroceryResult.DUPLICATE)
  check(grocery.add(listOf("Milk", "x".repeat(121))) == GroceryResult.INVALID)
  val offline = catalog.replace("{}", setOf("a"))
  check(Groceries(offline.widgets.single()).sorted().map { it.aisle } == listOf("Breakfast", "Dairy and eggs", "Produce"))
  check(offline.replace("{}", emptySet()).widgets.isEmpty())
  scoresAndBindings()
  agendaAndPrivacy()
  groceries()
}
