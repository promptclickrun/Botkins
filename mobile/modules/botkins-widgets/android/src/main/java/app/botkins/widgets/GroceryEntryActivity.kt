package app.botkins.widgets

import android.app.Activity
import android.os.Bundle
import android.text.Editable
import android.text.TextWatcher
import android.view.Gravity
import android.view.ViewGroup.LayoutParams
import android.view.WindowManager
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.EditText
import java.io.IOException
import java.util.concurrent.Executors

// RemoteViews cannot host EditText. This floating activity owns the keyboard, not the main task.
class GroceryEntryActivity : Activity() {
  private companion object { val writer = Executors.newSingleThreadExecutor() }

  override fun onCreate(state: Bundle?) {
    super.onCreate(state)
    val path = intent.data?.pathSegments
    val id = path?.getOrNull(0)?.toIntOrNull()
    val token = path?.getOrNull(1)
    if (id == null || token.isNullOrBlank()) {
      finish()
      return
    }
    window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
    setContentView(R.layout.bw_entry)
    window.setGravity(Gravity.BOTTOM)
    window.setLayout((540 * resources.displayMetrics.density).toInt().coerceAtMost(resources.displayMetrics.widthPixels), LayoutParams.WRAP_CONTENT)
    val field = findViewById<EditText>(R.id.bw_input)
    val add = findViewById<Button>(R.id.bw_save)
    val cancel = findViewById<Button>(R.id.bw_cancel)
    cancel.setOnClickListener { finish() }
    fun refresh() {
      val count = groceryLabels(field.text.toString()).size
      add.text = resources.getQuantityString(R.plurals.bw_grocery_count, count, count)
      add.isEnabled = count > 0
      add.alpha = if (count > 0) 1f else 0.5f
    }
    field.addTextChangedListener(object : TextWatcher {
      override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
      override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = Unit
      override fun afterTextChanged(s: Editable?) = refresh()
    })
    refresh()
    field.requestFocus()
    field.post { if (!isFinishing && !isDestroyed) getSystemService(InputMethodManager::class.java)?.showSoftInput(field, InputMethodManager.SHOW_IMPLICIT) }
    add.setOnClickListener {
      val labels = groceryLabels(field.text.toString())
      add.isEnabled = false
      cancel.isEnabled = false
      field.isEnabled = false
      writer.execute {
        val result = try {
          addGroceries(applicationContext, id, token, labels)
        } catch (_: IOException) {
          null
        } catch (_: IllegalStateException) {
          null
        }
        runOnUiThread {
          if (isFinishing || isDestroyed) return@runOnUiThread
          if (result == GroceryResult.SAVED) {
            finish()
            return@runOnUiThread
          }
          field.isEnabled = true
          cancel.isEnabled = true
          refresh()
          field.requestFocus()
          field.error = getString(when (result) {
            GroceryResult.INVALID -> R.string.bw_grocery_invalid
            GroceryResult.DUPLICATE -> R.string.bw_grocery_duplicate
            GroceryResult.FULL -> R.string.bw_grocery_full
            GroceryResult.UNAVAILABLE -> R.string.bw_unavailable
            else -> R.string.bw_grocery_failed
          })
        }
      }
    }
  }
}
