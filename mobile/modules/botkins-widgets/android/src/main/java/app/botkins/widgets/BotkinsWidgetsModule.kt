package app.botkins.widgets

import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class BotkinsWidgetsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("BotkinsWidgets")

    AsyncFunction("setWidgets") { json: String, paired: List<String> ->
      val context = appContext.reactContext ?: throw Exceptions.ReactContextLost()
      var refresh = false
      WidgetStore.update(context) { previous ->
        previous.replace(json, paired.toSet()).also { next ->
          refresh = next.widgets.any { it.refreshes }
        }
      }
      refresh
    }

    AsyncFunction("pinWidget") { hostId: String, widgetId: String ->
      val context = appContext.reactContext ?: throw Exceptions.ReactContextLost()
      requestPin(context, WidgetKey(hostId, widgetId))
    }
  }
}
