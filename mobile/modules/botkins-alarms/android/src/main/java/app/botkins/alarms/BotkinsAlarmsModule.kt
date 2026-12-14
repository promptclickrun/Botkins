package app.botkins.alarms

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class BotkinsAlarmsModule : Module() {
  private enum class ExactAlarmSettingsState {
    IDLE,
    LAUNCHING,
    AWAITING_RETURN
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private val pendingAuthPromises = mutableListOf<Promise>()
  private var settingsState = ExactAlarmSettingsState.IDLE
  private var observing = false

  private val alarmListener: (List<AlarmRecord>) -> Unit = { alarms ->
    if (observing) {
      try {
        sendEvent(
          "onAlarmsChanged",
          mapOf("alarms" to alarms.map { it.toJsMap() })
        )
      } catch (_: Throwable) {
        // Ignore if runtime is tearing down while an alarm transitions.
      }
    }
  }

  private val reactContext: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("BotkinsAlarms")

    Events("onAlarmsChanged")

    AsyncFunction("supported") {
      AlarmScheduler.isSupported(reactContext)
    }

    AsyncFunction("authorization") { promise: Promise ->
      val context = reactContext
      AlarmScheduler.reconcile(context)
      AlarmScheduler.evaluateAuthorization(context, appContext.permissions) { status ->
        promise.resolve(status)
      }
    }

    AsyncFunction("requestAuthorization") { promise: Promise ->
      val context = reactContext
      if (!AlarmScheduler.isSupported(context)) {
        promise.resolve(AlarmConstants.AUTH_UNSUPPORTED)
        return@AsyncFunction
      }

      AlarmScheduler.reconcile(context)
      BotkinsAlarmService.ensureChannel(context)

      if (
        AlarmScheduler.needsNotificationRuntimePermission(context) &&
        !AlarmScheduler.hasNotificationRuntimePermission(context)
      ) {
        val permissions = appContext.permissions
        if (permissions == null || appContext.currentActivity == null) {
          AlarmScheduler.evaluateAuthorization(context, permissions) { status ->
            promise.resolve(status)
          }
          return@AsyncFunction
        }

        AlarmStore.markNotificationRequested(context)
        try {
          permissions.askForPermissions(
            {
              // Post after the permission dialog finishes its resume cycle so opening exact-alarm
              // settings is not immediately resolved by the dialog's OnActivityEntersForeground.
              mainHandler.post {
                continueAfterNotificationStep(context, promise)
              }
            },
            Manifest.permission.POST_NOTIFICATIONS
          )
        } catch (_: Throwable) {
          AlarmScheduler.evaluateAuthorization(context, permissions) { status ->
            promise.resolve(status)
          }
        }
      } else {
        continueAfterNotificationStep(context, promise)
      }
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("schedule") { id: String, title: String, at: Double ->
      AlarmScheduler.schedule(reactContext, id, title, at).toJsMap()
    }

    AsyncFunction("list") {
      AlarmScheduler.list(reactContext).map { it.toJsMap() }
    }

    AsyncFunction("cancel") { id: String ->
      AlarmScheduler.cancel(reactContext, id)
    }

    OnStartObserving("onAlarmsChanged") {
      observing = true
      BotkinsAlarmsNotifier.addListener(alarmListener)
    }

    OnStopObserving("onAlarmsChanged") {
      observing = false
      BotkinsAlarmsNotifier.removeListener(alarmListener)
    }

    OnActivityEntersBackground {
      if (settingsState == ExactAlarmSettingsState.LAUNCHING) {
        settingsState = ExactAlarmSettingsState.AWAITING_RETURN
      }
    }

    OnActivityEntersForeground {
      val context = appContext.reactContext ?: return@OnActivityEntersForeground
      AlarmScheduler.reconcile(context)
      if (settingsState == ExactAlarmSettingsState.AWAITING_RETURN) {
        resolvePendingAuthPromises(context)
      }
    }

    OnDestroy {
      observing = false
      mainHandler.removeCallbacksAndMessages(null)
      BotkinsAlarmsNotifier.removeListener(alarmListener)
      if (pendingAuthPromises.isNotEmpty()) {
        val context = appContext.reactContext
        if (context != null) {
          resolvePendingAuthPromises(context)
        } else {
          val promises = pendingAuthPromises.toList()
          pendingAuthPromises.clear()
          settingsState = ExactAlarmSettingsState.IDLE
          promises.forEach { it.resolve(AlarmConstants.AUTH_DENIED) }
        }
      }
    }
  }

  private fun continueAfterNotificationStep(context: Context, promise: Promise) {
    AlarmScheduler.evaluateNotificationStatus(context, appContext.permissions) { notifStatus ->
      if (notifStatus != AlarmConstants.AUTH_GRANTED) {
        AlarmScheduler.evaluateAuthorization(context, appContext.permissions) { status ->
          promise.resolve(status)
        }
        return@evaluateNotificationStatus
      }

      if (AlarmScheduler.canScheduleExactAlarms(context)) {
        AlarmStore.markExactAlarmGranted(context)
        AlarmScheduler.evaluateAuthorization(context, appContext.permissions) { status ->
          promise.resolve(status)
        }
        return@evaluateNotificationStatus
      }

      // Only a direct requestAuthorization() call opens Android's exact-alarm special access page.
      AlarmStore.markExactAlarmRequested(context)
      val activity = appContext.currentActivity
      if (activity == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
        AlarmScheduler.evaluateAuthorization(context, appContext.permissions) { status ->
          promise.resolve(status)
        }
        return@evaluateNotificationStatus
      }

      val alreadyLaunching = pendingAuthPromises.isNotEmpty()
      pendingAuthPromises.add(promise)
      if (alreadyLaunching) return@evaluateNotificationStatus

      settingsState = ExactAlarmSettingsState.LAUNCHING
      val launched = try {
        val packageIntent = Intent(
          Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM,
          Uri.parse("package:${context.packageName}")
        )
        activity.startActivity(packageIntent)
        true
      } catch (_: ActivityNotFoundException) {
        try {
          activity.startActivity(Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM))
          true
        } catch (_: Throwable) {
          false
        }
      } catch (_: Throwable) {
        false
      }

      if (!launched) {
        resolvePendingAuthPromises(context)
      }
    }
  }

  private fun resolvePendingAuthPromises(context: Context) {
    val promises = pendingAuthPromises.toList()
    pendingAuthPromises.clear()
    settingsState = ExactAlarmSettingsState.IDLE
    if (promises.isEmpty()) return

    AlarmScheduler.evaluateAuthorization(context, appContext.permissions) { status ->
      promises.forEach { it.resolve(status) }
    }
  }
}
