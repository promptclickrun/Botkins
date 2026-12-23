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
  private var priorPinned: UIBarButtonItemGroup?
  private var wasNavigationHidden = true
  private var priorBackHidden = false
  private var priorSupplement = false
  private var priorTitle: String?
  private var installed: [UIBarButtonItem] = []
  private var rendered: [[String: String]] = []
  private var items: [[String: String]] = []
  private var queued = false
  private var watchingTraits = false
  private var ready = false

  private func report(_ value: Bool) {
    guard ready != value else { return }
    ready = value
    onWorkReady(["ready": value])
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    guard window != nil else { detach(); return }
    if #available(iOS 27.1, *), !watchingTraits {
      watchingTraits = true
      let traits = UITraitCollection.systemTraitsAffectingVerticalBarEdge + [UITraitHorizontalSizeClass.self, UITraitVerticalSizeClass.self]
      registerForTraitChanges(traits) { (view: ChatWorkAnchor, _: UITraitCollection) in
        view.schedule()
      }
    }
    schedule()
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

  // The work buttons, then the pinned ones, as they stand in the bar.
  private func shown(_ item: UINavigationItem) -> [UIBarButtonItem] {
    (item.leftBarButtonItems ?? []) + (item.pinnedTrailingGroup?.barButtonItems ?? [])
  }

  private func detach() {
    // Another chat's anchor may hold the bar by now: only take back what is still ours.
    if let owner, let first = installed.first, shown(owner.navigationItem).first === first {
      owner.navigationItem.setLeftBarButtonItems(previous, animated: false)
      owner.navigationItem.pinnedTrailingGroup = priorPinned
      owner.navigationItem.hidesBackButton = priorBackHidden
      owner.navigationItem.leftItemsSupplementBackButton = priorSupplement
      if wasNavigationHidden && owner.navigationItem.title == "" { owner.navigationItem.title = priorTitle }
      if let navigation, navigation.topViewController === owner { navigation.setNavigationBarHidden(wasNavigationHidden, animated: false) }
    }
    installed = []
    rendered = []
    owner = nil
    navigation = nil
    previous = nil
    priorPinned = nil
    report(false)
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
    guard let target, let nav = target.navigationController else { detach(); return }
    // verticalPreferred also permits horizontal placement. Never reveal a floating navigation
    // bar when the chat's own controller has lost its vertical bar, even before JS resizes.
    switch target.traitCollection.verticalBarEdge {
    case .leading, .trailing: break
    default: detach(); return
    }
    if owner !== target || navigation !== nav {
      detach()
      owner = target
      navigation = nav
      previous = target.navigationItem.leftBarButtonItems
      priorPinned = target.navigationItem.pinnedTrailingGroup
      priorBackHidden = target.navigationItem.hidesBackButton
      priorSupplement = target.navigationItem.leftItemsSupplementBackButton
      priorTitle = target.navigationItem.title
      wasNavigationHidden = nav.isNavigationBarHidden
    }
    // Replacing the navigation group restarts UIKit's selection animation. A clock tick
    // is only a value change, even when Activity itself is selected.
    if !nav.isNavigationBarHidden, installed.count == items.count,
       shown(target.navigationItem).count == installed.count,
       zip(shown(target.navigationItem), installed).allSatisfy({ $0 === $1 }),
       zip(rendered, items).allSatisfy({ $0["key"] == $1["key"] && $0["label"] == $1["label"] && $0["symbol"] == $1["symbol"] && $0["pinned"] == $1["pinned"] }) {
      UIView.performWithoutAnimation {
        for (index, item) in installed.enumerated() {
          let info = items[index]
          if rendered[index]["value"] != info["value"] || rendered[index]["image"] != info["image"] {
            item.image = icon(for: info)
          }
          let selected = info["selected"] == "yes"
          if item.isSelected != selected { item.isSelected = selected }
        }
      }
      rendered = items
      return
    }
    var buttons = [UIBarButtonItem]()
    var work = [UIBarButtonItem]()
    var pinned = [UIBarButtonItem]()
    for (index, info) in items.enumerated() {
      guard let key = info["key"], let title = info["label"] else { continue }
      let handler = UIAction(title: title, image: icon(for: info)) { [weak self] _ in
        guard let self, self.ready, self.window != nil, self.items.contains(where: { $0["key"] == key }) else { return }
        self.onWorkPress(["key": key])
      }
      let item = UIBarButtonItem(primaryAction: handler)
      item.axisBehavior = .verticalPreferred
      item.accessibilityLabel = title
      item.accessibilityHint = info["hint"]
      item.accessibilityIdentifier = "duo-work-" + key
      item.isSelected = info["selected"] == "yes"
      if info["live"] == "yes" {
        item.style = .prominent
        item.tintColor = .systemRed
      }
      if index < 2 { item.visibilityPriority = .high }
      buttons.append(item)
      if info["pinned"] == "yes" { pinned.append(item) } else { work.append(item) }
    }
    installed = buttons
    rendered = items
    // An inline header owns the title. Showing the vertical group must not also reveal a
    // horizontal route name. Leave an already visible native header and its Back item intact.
    if wasNavigationHidden {
      target.navigationItem.title = ""
      target.navigationItem.hidesBackButton = true
    } else {
      target.navigationItem.leftItemsSupplementBackButton = true
    }
    target.navigationItem.setLeftBarButtonItems(work, animated: false)
    // The pinned trailing group holds the end of the bar and never moves into overflow, so
    // Menu stays where it is as the work buttons come and go.
    target.navigationItem.pinnedTrailingGroup = pinned.isEmpty ? priorPinned : UIBarButtonItemGroup(barButtonItems: pinned, representativeItem: nil)
    nav.setNavigationBarHidden(false, animated: false)
    report(!buttons.isEmpty && !nav.isNavigationBarHidden)
  }

  private func icon(for info: [String: String]) -> UIImage? {
    // A picture from JavaScript (the model maker's mark), at the size of the symbols beside it.
    if let data = info["image"].flatMap({ Data(base64Encoded: $0, options: .ignoreUnknownCharacters) }), let image = UIImage(data: data) {
      let size = CGSize(width: 20, height: 20)
      return UIGraphicsImageRenderer(size: size).image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
        .withRenderingMode(info["template"] == "yes" ? .alwaysTemplate : .alwaysOriginal)
    }
    // Scale only the glyph. UIKit keeps the item’s full hit area on either rail.
    let symbol = UIImage(systemName: info["symbol"] ?? "circle", withConfiguration: UIImage.SymbolConfiguration(pointSize: 18, weight: .regular))
    guard let value = info["value"], !value.isEmpty, let symbol else { return symbol }
    let size = CGSize(width: 44, height: 41)
    return UIGraphicsImageRenderer(size: size).image { renderer in
      let icon = symbol.withConfiguration(UIImage.SymbolConfiguration(pointSize: 17, weight: .medium))
      icon.draw(at: CGPoint(x: (size.width - icon.size.width) / 2, y: 1))
      let label = NSAttributedString(string: value, attributes: [.font: UIFont.monospacedDigitSystemFont(ofSize: value.count > 5 ? 9 : 11, weight: .semibold)])
      let scale = min(1, size.width / max(1, label.size().width))
      renderer.cgContext.translateBy(x: size.width / 2, y: 25)
      renderer.cgContext.scaleBy(x: scale, y: scale)
      label.draw(at: CGPoint(x: -label.size().width / 2, y: 0))
    }.withRenderingMode(.alwaysTemplate)
  }
}
