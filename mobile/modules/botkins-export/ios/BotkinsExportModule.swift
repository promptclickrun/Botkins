import ExpoModulesCore
import Foundation
import UIKit

private final class CopyPicker: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
  let finish: (Bool) -> Void
  init(finish: @escaping (Bool) -> Void) { self.finish = finish }
  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) { finish(!urls.isEmpty) }
  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { finish(false) }
  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) { finish(false) }
}

public final class BotkinsExportModule: Module {
  private var copyPicker: CopyPicker?

  public func definition() -> ModuleDefinition {
    Name("BotkinsExport")

    AsyncFunction("savePdfCopy") { (uri: String, promise: Promise) in
      guard self.copyPicker == nil,
            let presenter = self.appContext?.utilities?.currentViewController(), presenter.viewIfLoaded?.window != nil,
            presenter.presentedViewController == nil, !presenter.isBeingDismissed,
            let source = URL(string: uri), source.isFileURL, source.pathExtension.lowercased() == "pdf",
            let cache = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first,
            source.resolvingSymlinksInPath().path.hasPrefix(cache.appendingPathComponent("pdf-copies").resolvingSymlinksInPath().path + "/"),
            FileManager.default.fileExists(atPath: source.path) else {
        promise.reject("ERR_PDF_PICKER", "Can't open the file picker for this PDF.")
        return
      }
      let picker = UIDocumentPickerViewController(forExporting: [source], asCopy: true)
      let delegate = CopyPicker { [weak self] saved in
        guard let self, self.copyPicker != nil else { return }
        self.copyPicker = nil
        promise.resolve(saved)
      }
      self.copyPicker = delegate
      picker.delegate = delegate
      picker.presentationController?.delegate = delegate
      presenter.present(picker, animated: true)
    }.runOnQueue(.main)

    AsyncFunction("captureViewToFile") { (viewTag: Int, backgroundHex: String, padding: Double, promise: Promise) in
      DispatchQueue.main.async {
        self.captureView(viewTag: viewTag, backgroundHex: backgroundHex, padding: padding, promise: promise)
      }
    }

    AsyncFunction("exportMessagePdf") { (title: String, markdown: String, copyToClipboard: Bool, promise: Promise) in
      DispatchQueue.main.async {
        self.renderAndWritePdf(title: title, markdown: markdown, copyToClipboard: copyToClipboard, promise: promise)
      }
    }
  }

  private func captureView(viewTag: Int, backgroundHex: String, padding: Double, promise: Promise) {
    guard viewTag > 0, let view = appContext?.findView(withTag: viewTag, ofType: UIView.self) else {
      promise.reject("E_VIEW_NOT_FOUND", "Card view is no longer on screen.")
      return
    }
    let bounds = view.bounds
    guard bounds.width > 0, bounds.height > 0 else {
      promise.reject("E_EMPTY_VIEW", "Card view has zero size.")
      return
    }

    let pad = CGFloat(max(0, padding))
    let canvasSize = CGSize(width: bounds.width + pad * 2, height: bounds.height + pad * 2)
    let bgColor = UIColor(botkinsHex: backgroundHex) ?? .white
    let cornerRadius: CGFloat = pad > 0 ? min(20, pad * 1.25) : 0
    let screenScale = view.window?.windowScene?.screen.scale ?? UITraitCollection.current.displayScale

    let format = UIGraphicsImageRendererFormat()
    format.scale = max(screenScale, 2.0)
    format.opaque = false

    let renderer = UIGraphicsImageRenderer(size: canvasSize, format: format)
    let image = renderer.image { ctx in
      let canvasRect = CGRect(origin: .zero, size: canvasSize)
      let bgPath = UIBezierPath(roundedRect: canvasRect, cornerRadius: cornerRadius)
      bgColor.setFill()
      bgPath.fill()

      let targetRect = CGRect(x: pad, y: pad, width: bounds.width, height: bounds.height)
      if !view.drawHierarchy(in: targetRect, afterScreenUpdates: true) {
        let cg = ctx.cgContext
        cg.saveGState()
        cg.translateBy(x: pad, y: pad)
        view.layer.render(in: cg)
        cg.restoreGState()
      }
    }

    guard let pngData = image.pngData() else {
      promise.reject("E_PNG_ENCODE", "Could not encode card image as PNG.")
      return
    }

    let fileURL = FileManager.default.temporaryDirectory
      .appendingPathComponent("botkins-card-\(UUID().uuidString).png")
    do {
      try pngData.write(to: fileURL, options: .atomic)
      promise.resolve(fileURL.absoluteString)
    } catch {
      promise.reject("E_FILE_WRITE", "Could not write card image: \(error.localizedDescription)")
    }
  }

  private func renderAndWritePdf(title: String, markdown: String, copyToClipboard: Bool, promise: Promise) {
    let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
    let pdfData = MarkdownPdfRenderer.render(markdown, title: trimmedTitle.isEmpty ? nil : trimmedTitle)

    if copyToClipboard {
      UIPasteboard.general.setData(pdfData, forPasteboardType: "com.adobe.pdf")
    }

    let fileName = MarkdownPdfRenderer.safeFileName(trimmedTitle) + ".pdf"
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("BotkinsExport-\(UUID().uuidString)", isDirectory: true)
    let fileURL = dir.appendingPathComponent(fileName)
    do {
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
      try pdfData.write(to: fileURL, options: .atomic)
      promise.resolve(fileURL.absoluteString)
    } catch {
      promise.reject("E_PDF_WRITE", "Could not write PDF: \(error.localizedDescription)")
    }
  }
}

private enum MarkdownPdfRenderer {
  private static let letterRegions: Set<String> = [
    "US", "CA", "MX", "PH", "CL", "CO", "VE", "PR", "GT", "CR", "PA", "DO", "SV",
  ]

  private static let hiddenFenceLangs: Set<String> = [
    "card", "botkins-card", "bighelp-card", "a2ui", "references", "bighelp-references",
  ]

  private static var defaultPageSize: CGSize {
    if let region = Locale.current.region?.identifier, letterRegions.contains(region) {
      return CGSize(width: 612, height: 792)
    }
    return CGSize(width: 595.28, height: 841.89)
  }

  static func safeFileName(_ raw: String) -> String {
    let cleaned = raw
      .replacingOccurrences(of: "[/:\\\\\\n\\r\\t]+", with: "-", options: .regularExpression)
      .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ".-")))
    if cleaned.isEmpty { return "Message" }
    return String(cleaned.prefix(64))
  }

  static func shareable(_ source: String) -> String {
    let normalized = source
      .replacingOccurrences(of: "\r\n", with: "\n")
      .replacingOccurrences(of: "\r", with: "\n")
    let lines = normalized.components(separatedBy: "\n")
    var out: [String] = []
    var skippingFence: (char: Character, len: Int)?

    for line in lines {
      let trimmed = line.trimmingCharacters(in: .whitespaces)
      if let fence = skippingFence {
        if let close = parseFence(trimmed), close.char == fence.char, close.len >= fence.len, close.info.isEmpty {
          skippingFence = nil
        }
        continue
      }
      if let open = parseFence(trimmed), hiddenFenceLangs.contains(open.info.lowercased()) {
        skippingFence = (open.char, open.len)
        continue
      }
      if trimmed.hasPrefix("MEDIA:") {
        continue
      }
      out.append(line)
    }

    return out.joined(separator: "\n")
      .replacingOccurrences(of: #"\n{3,}"#, with: "\n\n", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private static func parseFence(_ trimmed: String) -> (char: Character, len: Int, info: String)? {
    guard let first = trimmed.first, first == "`" || first == "~" else { return nil }
    var count = 0
    for ch in trimmed {
      if ch == first { count += 1 } else { break }
    }
    guard count >= 3 else { return nil }
    let rest = String(trimmed.dropFirst(count)).trimmingCharacters(in: .whitespaces)
    let info = rest.split(whereSeparator: { $0.isWhitespace }).first.map(String.init) ?? ""
    return (first, count, info)
  }

  static func render(_ source: String, title: String? = nil, pageSize: CGSize? = nil) -> Data {
    let page = CGRect(origin: .zero, size: pageSize ?? defaultPageSize)
    let insets = UIEdgeInsets(top: 56, left: 56, bottom: 56, right: 56)
    let bodyRect = page.inset(by: insets)

    let content = attributed(source, title: title)
    let storage = NSTextStorage(attributedString: content)
    let layout = NSLayoutManager()
    storage.addLayoutManager(layout)

    var ranges: [(NSTextContainer, NSRange)] = []
    while true {
      let container = NSTextContainer(size: bodyRect.size)
      container.lineFragmentPadding = 0
      layout.addTextContainer(container)
      let range = layout.glyphRange(for: container)
      if range.length == 0 { break }
      ranges.append((container, range))
      if NSMaxRange(range) >= layout.numberOfGlyphs { break }
    }

    let format = UIGraphicsPDFRendererFormat()
    if let title, !title.isEmpty {
      format.documentInfo = [kCGPDFContextTitle as String: title]
    }
    return UIGraphicsPDFRenderer(bounds: page, format: format).pdfData { ctx in
      if ranges.isEmpty {
        ctx.beginPage()
        return
      }
      for (_, range) in ranges {
        ctx.beginPage()
        layout.drawBackground(forGlyphRange: range, at: bodyRect.origin)
        layout.drawGlyphs(forGlyphRange: range, at: bodyRect.origin)
      }
    }
  }

  // MARK: - Block model (ported from Bighelp ChatMessageExport.swift)

  private struct Run {
    let text: String
    let bold: Bool
    let italic: Bool
    let code: Bool
    let strike: Bool
    let link: URL?
  }

  private enum BlockKind: Equatable {
    case paragraph
    case heading(Int)
    case code
    case unorderedItem(depth: Int)
    case orderedItem(depth: Int, ordinal: Int)
    case listContinuation(depth: Int)
    case tableRow(isHeader: Bool)
  }

  private struct Block {
    let kind: BlockKind
    let group: Int?
    let isQuote: Bool
    let cells: [[Run]]
  }

  private static func blocks(_ source: String) -> [Block] {
    let cleaned = shareable(source)
    guard !cleaned.isEmpty else { return [] }
    guard let parsed = try? AttributedString(
      markdown: cleaned,
      options: .init(
        allowsExtendedAttributes: true,
        interpretedSyntax: .full,
        failurePolicy: .returnPartiallyParsedIfPossible
      )
    ) else {
      return [Block(
        kind: .paragraph,
        group: nil,
        isQuote: false,
        cells: [[Run(text: cleaned, bold: false, italic: false, code: false, strike: false, link: nil)]]
      )]
    }

    var result: [Block] = []
    var current: (id: Int, kind: BlockKind, group: Int?, isQuote: Bool, cells: [(id: Int, runs: [Run])])?

    func flush() {
      guard let c = current else { return }
      result.append(Block(kind: c.kind, group: c.group, isQuote: c.isQuote, cells: c.cells.map(\.runs)))
      current = nil
    }

    for run in parsed.runs {
      let inline = run.inlinePresentationIntent ?? []
      let text = inline.contains(.softBreak) || inline.contains(.lineBreak)
        ? "\n" : String(parsed[run.range].characters)
      let piece = Run(
        text: text,
        bold: inline.contains(.stronglyEmphasized),
        italic: inline.contains(.emphasized),
        code: inline.contains(.code),
        strike: inline.contains(.strikethrough),
        link: run.link
      )

      let components = run.presentationIntent?.components ?? []
      let info = classify(components)

      if current?.id != info.blockID {
        flush()
        current = (info.blockID, info.kind, info.group, info.isQuote, [])
      }
      if var c = current {
        if let cellID = info.cellID {
          if let last = c.cells.last, last.id == cellID {
            c.cells[c.cells.count - 1].runs.append(piece)
          } else {
            c.cells.append((cellID, [piece]))
          }
        } else if c.cells.isEmpty {
          c.cells.append((0, [piece]))
        } else {
          c.cells[0].runs.append(piece)
        }
        current = c
      }
    }
    flush()
    return result
  }

  private static func classify(_ components: [PresentationIntent.IntentType]) -> (
    blockID: Int,
    kind: BlockKind,
    group: Int?,
    isQuote: Bool,
    cellID: Int?
  ) {
    let isQuote = components.contains {
      if case .blockQuote = $0.kind { return true }
      return false
    }

    var listDepth = 0
    var outermostList: Int?
    var currentOrdered = false
    var item: (id: Int, ordinal: Int, ordered: Bool)?
    for component in components.reversed() {
      switch component.kind {
      case .unorderedList:
        listDepth += 1
        currentOrdered = false
        if outermostList == nil { outermostList = component.identity }
      case .orderedList:
        listDepth += 1
        currentOrdered = true
        if outermostList == nil { outermostList = component.identity }
      case .listItem(let ordinal):
        item = (component.identity, ordinal, currentOrdered)
      default:
        break
      }
    }

    if let row = components.first(where: {
      switch $0.kind {
      case .tableHeaderRow, .tableRow: return true
      default: return false
      }
    }) {
      let isHeader: Bool
      if case .tableHeaderRow = row.kind { isHeader = true } else { isHeader = false }
      let tableID = components.first {
        if case .table = $0.kind { return true }
        return false
      }?.identity
      let cellID = components.first {
        if case .tableCell = $0.kind { return true }
        return false
      }?.identity
      return (row.identity, .tableRow(isHeader: isHeader), tableID, isQuote, cellID)
    }

    if let code = components.first(where: {
      if case .codeBlock = $0.kind { return true }
      return false
    }) {
      return (code.identity, .code, nil, isQuote, nil)
    }

    if let header = components.first(where: {
      if case .header = $0.kind { return true }
      return false
    }), case .header(let level) = header.kind {
      return (header.identity, .heading(level), nil, isQuote, nil)
    }

    if let item, listDepth > 0 {
      let paragraph = components.first {
        if case .paragraph = $0.kind { return true }
        return false
      }
      let blockID = paragraph?.identity ?? item.id
      let kind: BlockKind = item.ordered
        ? .orderedItem(depth: listDepth, ordinal: item.ordinal)
        : .unorderedItem(depth: listDepth)
      return (blockID, kind, outermostList, isQuote, nil)
    }

    let id = components.first?.identity ?? 0
    return (id, .paragraph, nil, isQuote, nil)
  }

  private static func linkShowsItself(_ label: String, _ address: String) -> Bool {
    let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }
    let candidates = [trimmed, "mailto:\(trimmed)", "tel:\(trimmed)", "https://\(trimmed)", "http://\(trimmed)"]
    return candidates.contains { $0 == address || "\($0)/" == address }
  }

  private static func attributed(_ source: String, title: String? = nil) -> NSAttributedString {
    let out = NSMutableAttributedString()
    let bodySize: CGFloat = 17
    let codeSize: CGFloat = 16
    let ink = UIColor(white: 0.1, alpha: 1)
    let quiet = UIColor(white: 0.4, alpha: 1)
    let linkColor = UIColor(red: 0.2, green: 0.25, blue: 0.7, alpha: 1)
    let codeBackground = UIColor(white: 0.94, alpha: 1)
    let listIndent: CGFloat = 22

    func font(size: CGFloat, bold: Bool, italic: Bool, mono: Bool) -> UIFont {
      if mono { return UIFont.monospacedSystemFont(ofSize: size, weight: bold ? .semibold : .regular) }
      var traits: UIFontDescriptor.SymbolicTraits = []
      if bold { traits.insert(.traitBold) }
      if italic { traits.insert(.traitItalic) }
      let base = UIFont.systemFont(ofSize: size)
      if let descriptor = base.fontDescriptor.withSymbolicTraits(traits) {
        return UIFont(descriptor: descriptor, size: size)
      }
      return bold ? UIFont.boldSystemFont(ofSize: size) : base
    }

    func paragraphStyle(spacingBefore: CGFloat = 0, spacingAfter: CGFloat = 10, indent: CGFloat = 0, hanging: CGFloat = 0) -> NSParagraphStyle {
      let style = NSMutableParagraphStyle()
      style.paragraphSpacingBefore = spacingBefore
      style.paragraphSpacing = spacingAfter
      style.lineSpacing = 3
      style.firstLineHeadIndent = indent
      style.headIndent = indent + hanging
      return style
    }

    if let title, !title.isEmpty {
      out.append(NSAttributedString(string: title + "\n", attributes: [
        .font: UIFont.systemFont(ofSize: 22, weight: .semibold),
        .foregroundColor: ink,
        .paragraphStyle: paragraphStyle(spacingAfter: 14),
      ]))
    }

    let items = blocks(source)
    for (index, block) in items.enumerated() {
      let nextInSameGroup = index + 1 < items.count
        && block.group != nil && items[index + 1].group == block.group
      let spacingAfter: CGFloat = nextInSameGroup ? 4 : 10
      let color = block.isQuote ? quiet : ink
      let quoteIndent: CGFloat = block.isQuote ? 16 : 0

      func appendRuns(_ runs: [Run], size: CGFloat, forceBold: Bool, style: NSParagraphStyle) {
        var i = 0
        while i < runs.count {
          let run = runs[i]
          if let link = run.link {
            var group = [run]
            while i + 1 < runs.count, runs[i + 1].link == link {
              i += 1
              group.append(runs[i])
            }
            let label = group.map(\.text).joined()
            for r in group {
              var attrs: [NSAttributedString.Key: Any] = [
                .font: font(size: r.code ? codeSize : size, bold: forceBold || r.bold, italic: r.italic, mono: r.code),
                .foregroundColor: linkColor,
                .underlineStyle: NSUnderlineStyle.single.rawValue,
                .link: link,
                .paragraphStyle: style,
              ]
              if r.code { attrs[.backgroundColor] = codeBackground }
              if r.strike { attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
              out.append(NSAttributedString(string: r.text, attributes: attrs))
            }
            if !linkShowsItself(label, link.absoluteString) {
              out.append(NSAttributedString(string: " (\(link.absoluteString))", attributes: [
                .font: font(size: size - 1, bold: false, italic: false, mono: false),
                .foregroundColor: quiet,
                .paragraphStyle: style,
              ]))
            }
          } else {
            var attrs: [NSAttributedString.Key: Any] = [
              .font: font(size: run.code ? codeSize : size, bold: forceBold || run.bold, italic: run.italic, mono: run.code),
              .foregroundColor: color,
              .paragraphStyle: style,
            ]
            if run.code { attrs[.backgroundColor] = codeBackground }
            if run.strike { attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            out.append(NSAttributedString(string: run.text, attributes: attrs))
          }
          i += 1
        }
      }

      switch block.kind {
      case .heading(let level):
        let size: CGFloat = level <= 1 ? 20 : 17
        let style = paragraphStyle(spacingBefore: index == 0 ? 0 : 8, spacingAfter: 6, indent: quoteIndent)
        appendRuns(block.cells.first ?? [], size: size, forceBold: true, style: style)
        out.append(NSAttributedString(string: "\n", attributes: [.paragraphStyle: style]))

      case .code:
        let raw = (block.cells.first ?? []).map(\.text).joined()
        let trimmed = raw.hasSuffix("\n") ? String(raw.dropLast()) : raw
        let style = paragraphStyle(spacingAfter: spacingAfter, indent: quoteIndent + 12)
        out.append(NSAttributedString(string: trimmed + "\n", attributes: [
          .font: UIFont.monospacedSystemFont(ofSize: codeSize, weight: .regular),
          .foregroundColor: ink,
          .backgroundColor: codeBackground,
          .paragraphStyle: style,
        ]))

      case .unorderedItem(let depth):
        let indent = quoteIndent + CGFloat(depth - 1) * listIndent
        let style = paragraphStyle(spacingAfter: spacingAfter, indent: indent, hanging: 14)
        out.append(NSAttributedString(string: "• ", attributes: [
          .font: font(size: bodySize, bold: false, italic: false, mono: false),
          .foregroundColor: color,
          .paragraphStyle: style,
        ]))
        appendRuns(block.cells.first ?? [], size: bodySize, forceBold: false, style: style)
        out.append(NSAttributedString(string: "\n", attributes: [.paragraphStyle: style]))

      case .orderedItem(let depth, let ordinal):
        let indent = quoteIndent + CGFloat(depth - 1) * listIndent
        let style = paragraphStyle(spacingAfter: spacingAfter, indent: indent, hanging: 22)
        out.append(NSAttributedString(string: "\(ordinal). ", attributes: [
          .font: font(size: bodySize, bold: false, italic: false, mono: false),
          .foregroundColor: color,
          .paragraphStyle: style,
        ]))
        appendRuns(block.cells.first ?? [], size: bodySize, forceBold: false, style: style)
        out.append(NSAttributedString(string: "\n", attributes: [.paragraphStyle: style]))

      case .listContinuation(let depth):
        let indent = quoteIndent + CGFloat(depth) * listIndent
        let style = paragraphStyle(spacingAfter: spacingAfter, indent: indent)
        appendRuns(block.cells.first ?? [], size: bodySize, forceBold: false, style: style)
        out.append(NSAttributedString(string: "\n", attributes: [.paragraphStyle: style]))

      case .tableRow(let isHeader):
        let style = paragraphStyle(spacingAfter: spacingAfter, indent: quoteIndent)
        for (cIndex, cell) in block.cells.enumerated() {
          if cIndex > 0 {
            out.append(NSAttributedString(string: "  ·  ", attributes: [
              .font: font(size: bodySize, bold: false, italic: false, mono: false),
              .foregroundColor: quiet,
              .paragraphStyle: style,
            ]))
          }
          appendRuns(cell, size: bodySize, forceBold: isHeader, style: style)
        }
        out.append(NSAttributedString(string: "\n", attributes: [.paragraphStyle: style]))

      case .paragraph:
        let style = paragraphStyle(spacingAfter: spacingAfter, indent: quoteIndent)
        appendRuns(block.cells.first ?? [], size: bodySize, forceBold: false, style: style)
        out.append(NSAttributedString(string: "\n", attributes: [.paragraphStyle: style]))
      }
    }

    return out
  }
}

private extension UIColor {
  convenience init?(botkinsHex raw: String) {
    let cleaned = raw
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .trimmingCharacters(in: CharacterSet(charactersIn: "#"))
    var value: UInt64 = 0
    guard Scanner(string: cleaned).scanHexInt64(&value) else { return nil }
    switch cleaned.count {
    case 3:
      let r = CGFloat((value & 0xF00) >> 8) / 15.0
      let g = CGFloat((value & 0x0F0) >> 4) / 15.0
      let b = CGFloat(value & 0x00F) / 15.0
      self.init(red: r, green: g, blue: b, alpha: 1.0)
    case 6:
      let r = CGFloat((value & 0xFF0000) >> 16) / 255.0
      let g = CGFloat((value & 0x00FF00) >> 8) / 255.0
      let b = CGFloat(value & 0x0000FF) / 255.0
      self.init(red: r, green: g, blue: b, alpha: 1.0)
    case 8:
      let r = CGFloat((value & 0xFF000000) >> 24) / 255.0
      let g = CGFloat((value & 0x00FF0000) >> 16) / 255.0
      let b = CGFloat((value & 0x0000FF00) >> 8) / 255.0
      let a = CGFloat(value & 0x000000FF) / 255.0
      self.init(red: r, green: g, blue: b, alpha: a)
    default:
      return nil
    }
  }
}
