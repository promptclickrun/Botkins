// A small app that opens the real Messages sheet through ComposeSheet.swift. See run.sh.
import MessageUI
import SafariServices
import UIKit

let started = ProcessInfo.processInfo.systemUptime
func log(_ line: String) {
  print(String(format: "%6.2f ", ProcessInfo.processInfo.systemUptime - started) + line)
  fflush(stdout)
}

final class OwnSheet: UIViewController {}

final class Page: UIViewController {
  let opener = ComposeOpener()
  let field = UITextField(frame: CGRect(x: 20, y: 120, width: 200, height: 40))
  var began = false

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemTeal
    field.backgroundColor = .white
    view.addSubview(field)
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    guard !began else { return }
    began = true
    watch(up: false)
    after(1.5) { self.run(ProcessInfo.processInfo.arguments.dropFirst().first ?? "draft") }
  }

  func after(_ seconds: TimeInterval, _ body: @escaping () -> Void) { DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: body) }

  func draft(_ name: String, then: (() -> Void)? = nil) {
    log("\(name): asked")
    opener.open(check: { nil }, make: {
      let sheet = MFMessageComposeViewController()
      sheet.body = name
      return .success(sheet)
    }) { outcome in
      log("\(name): \(outcome.status) \(outcome.reason ?? "-") \(outcome.detail ?? "-")")
      then?()
    }
  }

  /// Says when a Messages sheet comes and goes, whatever the answers say.
  func watch(up: Bool) {
    after(0.1) {
      var top: UIViewController? = self
      while let next = top?.presentedViewController { top = next }
      let now = top is MFMessageComposeViewController
      if now != up { log("the sheet is \(now ? "up" : "gone")") }
      self.watch(up: now)
    }
  }

  func run(_ scene: String) {
    switch scene {
    case "keyboard":
      field.becomeFirstResponder()
      draft("draft")
    case "twice":
      draft("first")
      after(0.2) { self.draft("second") }
      after(8) { self.draft("third") }
    case "again": draft("first") { self.draft("second") }
    case "own-sheet": present(OwnSheet(), animated: true); draft("over our own sheet")
    case "system-sheet": present(SFSafariViewController(url: URL(string: "https://example.com")!), animated: true) { self.draft("over Safari") }
    case "alert":
      let alert = UIAlertController(title: "Alert", message: nil, preferredStyle: .alert)
      present(alert, animated: true) {
        self.draft("over an alert") { alert.dismiss(animated: true); self.after(0.05) { self.draft("as the alert leaves") } }
      }
    case "alert-window":
      // As React Native shows its alerts: in a window of their own.
      let window = UIWindow(windowScene: view.window!.windowScene!)
      window.rootViewController = UIViewController()
      window.windowLevel = .alert + 1
      window.makeKeyAndVisible()
      let alert = UIAlertController(title: "Alert", message: nil, preferredStyle: .alert)
      window.rootViewController!.present(alert, animated: true) {
        self.draft("over an alert") {
          alert.dismiss(animated: true) { self.after(0.3) { window.isHidden = true } }
          self.after(0.05) { self.draft("as the alert leaves") }
        }
      }
    case "taken":
      // As after a swipe down: iOS removes the sheet and its delegate hears nothing.
      draft("draft") { self.draft("next") }
      after(8) { log("iOS takes the sheet away"); self.dismiss(animated: true) }
    case "closed": draft("draft"); after(0.05) { log("the module goes away"); self.opener.close() }
    default: draft("draft")
    }
  }
}

final class Delegate: UIResponder, UIApplicationDelegate, UIWindowSceneDelegate {
  var window: UIWindow?
  func application(_ application: UIApplication, configurationForConnecting session: UISceneSession, options: UIScene.ConnectionOptions) -> UISceneConfiguration {
    let configuration = UISceneConfiguration(name: nil, sessionRole: session.role)
    configuration.delegateClass = Delegate.self
    return configuration
  }
  func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
    window = UIWindow(windowScene: scene as! UIWindowScene)
    window!.rootViewController = Page()
    window!.makeKeyAndVisible()
  }
}

UIApplicationMain(CommandLine.argc, CommandLine.unsafeArgv, nil, NSStringFromClass(Delegate.self))
