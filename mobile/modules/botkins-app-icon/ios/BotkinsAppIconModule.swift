import ExpoModulesCore
import UIKit

// The names are the icon sets plugins/withAppIcons.js adds: "AppIcon-dark" for the id "dark".
public final class BotkinsAppIconModule: Module {
  private static let prefix = "AppIcon-"

  public func definition() -> ModuleDefinition {
    Name("BotkinsAppIcon")

    AsyncFunction("get") { () -> String? in
      MainActor.assumeIsolated {
        UIApplication.shared.alternateIconName.map { String($0.dropFirst(Self.prefix.count)) }
      }
    }.runOnQueue(.main)

    AsyncFunction("set") { (id: String?, promise: Promise) in
      MainActor.assumeIsolated {
        let name = id.map { Self.prefix + $0 }
        guard UIApplication.shared.alternateIconName != name else { return promise.resolve() }
        UIApplication.shared.setAlternateIconName(name) { error in
          if let error {
            promise.reject("ERR_APP_ICON", error.localizedDescription)
          } else {
            promise.resolve()
          }
        }
      }
    }.runOnQueue(.main)
  }
}
