package app.botkins.markdown

import android.content.Context
import android.view.KeyEvent
import android.view.View
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView

class MarkdownRun : Record {
  @Field var kind = ""
  @Field var start = 0
  @Field var end = 0
}

class Decoration : Record {
  @Field var source = ""
  @Field var runs: List<MarkdownRun> = emptyList()
}

class MarkdownSurface(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onFormat by EventDispatcher()
  private val decoration = NativeDecoration(this) { onFormat(it) }

  fun update(value: Decoration) {
    decoration.update(Plan(value.source, value.runs.map { StyleRun(it.kind, it.start, it.end) }))
  }

  override fun onViewAdded(child: View) {
    super.onViewAdded(child)
    decoration.refresh()
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    decoration.refresh()
  }

  override fun onDetachedFromWindow() {
    decoration.detach()
    super.onDetachedFromWindow()
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean =
    decoration.shortcut(event) || super.dispatchKeyEvent(event)
}

class BotkinsMarkdownModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("BotkinsMarkdown")
    View(MarkdownSurface::class) {
      Events("onFormat")
      Prop("decoration") { view: MarkdownSurface, value: Decoration -> view.update(value) }
    }
  }
}
