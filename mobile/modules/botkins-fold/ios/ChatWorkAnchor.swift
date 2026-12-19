import ExpoModulesCore
import UIKit

// Attach to the navigation item containing this chat, never the key window. UIKit places these
// items between status and tabs, honours the bar edge, and handles additional system overflow.
final class ChatWorkAnchor: ExpoView {
  let onWorkPress = EventDispatcher()
  let onWorkReady = EventDispatcher()
  private weak var owner: UIViewController?
  private weak var navigation: UINavigationController?
  private var previous: [UIBarButtonItem]?
  private var wasNavigationHidden = true
  private var priorBackHidden = false
  private var priorSupplement = false
  private var priorTitle: String?
  private var installed: [UIBarButtonItem] = []
  private var items: [[String: String]] = []
  private var queued = false

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil { detach() } else { schedule() }
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    schedule()
  }

  func update(_ next: [[String: String]]) {
    guard items != next else { return }
    items = next
    schedule()
  }

  private func schedule() {
    guard !queued else { return }
    queued = true
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.queued = false
      self.install()
    }
  }

  private func detach() {
    if let owner, let first = installed.first, owner.navigationItem.leftBarButtonItems?.first === first {
      owner.navigationItem.setLeftBarButtonItems(previous, animated: false)
      owner.navigationItem.hidesBackButton = priorBackHidden
      owner.navigationItem.leftItemsSupplementBackButton = priorSupplement
      if wasNavigationHidden && owner.navigationItem.title == "" { owner.navigationItem.title = priorTitle }
      if let navigation, navigation.topViewController === owner { navigation.setNavigationBarHidden(wasNavigationHidden, animated: false) }
    }
    installed = []
    owner = nil
    navigation = nil
    previous = nil
  }

  private func install() {
    guard #available(iOS 27.1, *), window != nil, !items.isEmpty else { detach(); return }
    var node: UIResponder? = self
    var target: UIViewController?
    while let current = node {
      if let controller = current as? UIViewController, let nav = controller.navigationController,
         nav.topViewController === controller { target = controller; break }
      node = current.next
    }
    guard let target, let nav = target.navigationController else {
      detach()
      onWorkReady(["ready": false])
      return
    }
    if owner !== target {
      detach()
      owner = target
      navigation = nav
      previous = target.navigationItem.leftBarButtonItems
      priorBackHidden = target.navigationItem.hidesBackButton
      priorSupplement = target.navigationItem.leftItemsSupplementBackButton
      priorTitle = target.navigationItem.title
      wasNavigationHidden = nav.isNavigationBarHidden
    }
    var buttons = [UIBarButtonItem]()
    for (index, info) in items.enumerated() {
      guard let key = info["key"], let title = info["label"] else { continue }
      let symbol = UIImage(systemName: info["symbol"] ?? "circle")
      let handler = UIAction(title: title, image: symbol) { [weak self] _ in
        guard let self, self.window != nil, self.items.contains(where: { $0["key"] == key }) else { return }
        self.onWorkPress(["key": key])
      }
      let item = UIBarButtonItem(primaryAction: handler)
      item.axisBehavior = .verticalPreferred
      item.accessibilityLabel = title
      item.accessibilityIdentifier = "duo-work-" + key
      item.isSelected = info["selected"] == "yes"
      if index < 2 { item.visibilityPriority = .high }
      // Compact values stay legible on the edge. The full title remains available to VoiceOver.
      if let value = info["value"], !value.isEmpty, let symbol {
        let size = CGSize(width: 44, height: 41)
        let rendered = UIGraphicsImageRenderer(size: size).image { _ in
          let icon = symbol.withConfiguration(UIImage.SymbolConfiguration(pointSize: 17, weight: .medium))
          icon.draw(at: CGPoint(x: (size.width - icon.size.width) / 2, y: 1))
          let label = NSAttributedString(string: value, attributes: [.font: UIFont.monospacedDigitSystemFont(ofSize: value.count > 5 ? 9 : 11, weight: .semibold)])
          let scale = min(1, size.width / max(1, label.size().width))
          let context = UIGraphicsGetCurrentContext()
          context?.translateBy(x: size.width / 2, y: 25)
          context?.scaleBy(x: scale, y: scale)
          label.draw(at: CGPoint(x: -label.size().width / 2, y: 0))
        }
        item.image = rendered.withRenderingMode(.alwaysTemplate)
      }
      buttons.append(item)
    }
    installed = buttons
    // An inline header owns the title. Showing the vertical group must not also reveal a
    // horizontal route name. Leave an already visible native header and its Back item intact.
    if wasNavigationHidden {
      target.navigationItem.title = ""
      target.navigationItem.hidesBackButton = true
    } else {
      target.navigationItem.leftItemsSupplementBackButton = true
    }
    target.navigationItem.setLeftBarButtonItems(buttons, animated: false)
    nav.setNavigationBarHidden(false, animated: false)
    onWorkReady(["ready": !buttons.isEmpty && !nav.isNavigationBarHidden])
  }
}
