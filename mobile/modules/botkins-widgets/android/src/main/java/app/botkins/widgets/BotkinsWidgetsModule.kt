package app.botkins.widgets

import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class BotkinsWidgetsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("BotkinsWidgets")

    AsyncFunction("setWidgets") { json: String, paired: List<String> ->
      val context = appContext.reactContext ?: throw Exceptions.ReactContextLost()
      WidgetStore.update(context) { it.replace(json, paired.toSet()) }
    }

    AsyncFunction("pinWidget") { hostId: String, widgetId: String ->
      val context = appContext.reactContext ?: throw Exceptions.ReactContextLost()
      requestPin(context, WidgetKey(hostId, widgetId))
    }
  }
}
