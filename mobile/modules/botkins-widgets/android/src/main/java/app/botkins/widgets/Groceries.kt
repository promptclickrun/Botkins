package app.botkins.widgets

import org.json.JSONObject
import java.text.Normalizer
import java.util.Locale

data class GroceryItem(val label: String, val aisle: String, val detail: String?)
enum class GroceryResult { SAVED, DUPLICATE, FULL, INVALID, UNAVAILABLE }

private const val MAX_LOCAL = 100
private const val MAX_AISLES = 256
private val spaces = Regex("\\s+")
private val number = Regex("\\d+")
private fun key(text: String) = Normalizer.normalize(text, Normalizer.Form.NFKC)
  .trim().replace(spaces, " ").lowercase(Locale.ROOT)

private fun input(text: String, max: Int) = text.trim().takeIf { value ->
  value.length in 1..max && value.none { it.isISOControl() || Character.getType(it) == Character.FORMAT.toInt() }
}

private fun department(label: String): String {
  if (label.startsWith("frozen ") || label.contains("ice cream")) return "Frozen"
  for (word in label.split(' ').asReversed()) {
    when (word) {
      "apples", "apple", "bananas", "banana", "oranges", "berries", "lettuce", "tomatoes", "onions",
      "avocados", "potatoes", "carrots", "spinach", "garlic", "broccoli", "lemons", "peppers" -> return "Produce"
      "milk", "eggs", "cheese", "butter", "yogurt", "cream", "feta", "cheddar", "mozzarella" -> return "Dairy and eggs"
      "bread", "bagels", "buns", "rolls", "croissants" -> return "Bakery"
      "chicken", "beef", "salmon", "pork", "steak", "shrimp", "fish" -> return "Meat and seafood"
      "rice", "pasta", "flour", "oil", "sugar", "salt", "beans", "coffee" -> return "Pantry"
      "oats", "oatmeal", "cereal", "granola" -> return "Breakfast"
      "ice", "frozen" -> return "Frozen"
      "soap", "detergent", "tissues", "shampoo" -> return "Household"
    }
  }
  return "Other"
}

internal fun groceryLabels(text: String) = text.split(',', '\n', '\r').map { it.trim() }
  .filter { it.isNotEmpty() }.distinctBy(::key)

internal class Groceries(private val widget: SavedWidget) {
  private val extra = widget.local.optJSONObject("extra") ?: JSONObject()
  private val known = widget.local.optJSONObject("known") ?: JSONObject()

  fun rememberAisles() {
    for (row in widget.items) {
      val aisle = row.aisle ?: continue
      val name = key(row.label)
      if (!known.has(name) && known.length() >= MAX_AISLES) known.remove(known.keys().next())
      known.put(name, aisle)
    }
    widget.local.put("known", known)
  }

  fun add(labels: List<String>): GroceryResult {
    if (labels.isEmpty() || labels.any { input(it, 120) == null }) return GroceryResult.INVALID
    val existing = widget.items.mapTo(mutableSetOf()) { key(it.label) }
    val fresh = labels.distinctBy(::key).filter { !extra.has(key(it)) && key(it) !in existing }
    if (fresh.isEmpty()) return GroceryResult.DUPLICATE
    if (fresh.size + extra.length() > MAX_LOCAL) return GroceryResult.FULL
    for (label in fresh) extra.put(key(label), label.trim())
    widget.local.put("extra", extra)
    return GroceryResult.SAVED
  }

  fun sorted(): List<GroceryItem> {
    val rows = mutableListOf<GroceryItem>()
    val labels = mutableSetOf<String>()
    val aisles = mutableMapOf<String, String>()
    fun add(label: String, detail: String?, aisle: String?) {
      val name = key(label)
      if (!labels.add(name)) return
      val section = aisle ?: known.opt(name) as? String ?: department(name)
      rows.add(GroceryItem(label, aisles.getOrPut(key(section)) { section }, detail))
    }
    for (row in widget.items) add(row.label, row.detail, row.aisle)
    for (name in extra.keys()) add(extra.getString(name), null, null)
    return rows.sortedWith(compareBy<GroceryItem> { it.aisle.equals("Other", true) }
      .thenBy { number.replace(key(it.aisle)) { match -> match.value.padStart(10, '0') } }
      .thenBy { key(it.aisle) }.thenBy { key(it.label) })
  }
}
