package app.botkins.appicon

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

private const val ALIAS = ".AppIcon_"

// Each icon is a launcher entry for the same activity (plugins/withAppIcons.js), and one is on.
// Turning off the entry the app was opened from can close it, so a choice waits until the person
// leaves the app.
class BotkinsAppIconModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()
  private val saved
    get() = context.getSharedPreferences("botkins-app-icon", Context.MODE_PRIVATE)

  override fun definition() = ModuleDefinition {
    Name("BotkinsAppIcon")

    AsyncFunction("get") { saved.getString("next", null) ?: entries().firstOrNull { isOn(it) }?.let { idOf(it) } }

    AsyncFunction("set") { id: String? ->
      val next = id ?: "light"
      require(entries().any { idOf(it) == next }) { "Unknown icon" }
      saved.edit().putString("next", next).commit()
      Unit
    }

    OnActivityEntersBackground { apply() }
  }

  private fun apply() {
    val next = saved.getString("next", null) ?: return
    val all = entries()
    val chosen = all.firstOrNull { idOf(it) == next }
    if (chosen != null && !isOn(chosen)) {
      // The new one first: the app is never without an entry.
      turn(chosen, PackageManager.COMPONENT_ENABLED_STATE_ENABLED)
      for (entry in all) if (entry != chosen) turn(entry, PackageManager.COMPONENT_ENABLED_STATE_DISABLED)
    }
    saved.edit().remove("next").apply()
  }

  private fun turn(entry: ComponentName, state: Int) =
    context.packageManager.setComponentEnabledSetting(entry, state, PackageManager.DONT_KILL_APP)

  private fun idOf(entry: ComponentName) = entry.className.substringAfterLast(ALIAS)

  private fun isOn(entry: ComponentName) = when (context.packageManager.getComponentEnabledSetting(entry)) {
    PackageManager.COMPONENT_ENABLED_STATE_ENABLED -> true
    // As the manifest has it: only the app's own icon is on.
    PackageManager.COMPONENT_ENABLED_STATE_DEFAULT -> idOf(entry) == "light"
    else -> false
  }

  @Suppress("DEPRECATION")
  private fun entries(): List<ComponentName> {
    val launcher = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER).setPackage(context.packageName)
    return context.packageManager.queryIntentActivities(launcher, PackageManager.MATCH_DISABLED_COMPONENTS)
      .map { ComponentName(it.activityInfo.packageName, it.activityInfo.name) }
      .filter { it.className.contains(ALIAS) }
  }
}
