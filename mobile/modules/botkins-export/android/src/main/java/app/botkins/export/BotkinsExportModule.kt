package app.botkins.export

import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.pdf.PdfDocument
import android.net.Uri
import android.text.Layout
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.StaticLayout
import android.text.TextPaint
import android.text.style.BackgroundColorSpan
import android.text.style.ForegroundColorSpan
import android.text.style.StrikethroughSpan
import android.text.style.StyleSpan
import android.text.style.TypefaceSpan
import android.view.View
import com.facebook.react.bridge.ReactContext
import com.facebook.react.uimanager.UIManagerHelper
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileOutputStream
import java.util.Locale
import java.util.UUID
import kotlin.math.min
import kotlin.math.roundToInt
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

private const val SAVE_PDF = 0x50DF

class BotkinsExportModule : Module() {
  private var saveRequest: Pair<File, Promise>? = null

  override fun definition() = ModuleDefinition {
    Name("BotkinsExport")

    AsyncFunction("sharePdfCopy") { contentUri: String ->
      val activity = appContext.throwingActivity
      val uri = Uri.parse(contentUri)
      require(uri.scheme == "content" && uri.authority == "${activity.packageName}.FileSystemFileProvider") { "Can't share this PDF." }
      val share = Intent(Intent.ACTION_SEND).apply {
        type = "application/pdf"
        putExtra(Intent.EXTRA_STREAM, uri)
        clipData = ClipData.newRawUri("PDF", uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      activity.startActivity(Intent.createChooser(share, null))
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("savePdfCopy") { uri: String, promise: Promise ->
      val activity = appContext.throwingActivity
      val source = File(requireNotNull(Uri.parse(uri).path)).canonicalFile
      val copies = File(activity.cacheDir, "pdf-copies").canonicalFile
      require(source.isFile && source.extension == "pdf" && source.parentFile?.parentFile == copies) { "Can't save this PDF." }
      check(saveRequest == null) { "A file picker is already open." }
      val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
        addCategory(Intent.CATEGORY_OPENABLE)
        type = "application/pdf"
        putExtra(Intent.EXTRA_TITLE, source.name)
      }
      activity.startActivityForResult(intent, SAVE_PDF)
      saveRequest = source to promise
    }.runOnQueue(Queues.MAIN)

    OnActivityResult { _, (code, result, data) ->
      if (code != SAVE_PDF) return@OnActivityResult
      val (source, promise) = saveRequest ?: return@OnActivityResult
      saveRequest = null
      val destination = data?.data
      if (result == Activity.RESULT_CANCELED) {
        promise.resolve(false)
      } else if (result != Activity.RESULT_OK || destination?.scheme != "content") {
        promise.reject("ERR_SAVE_PDF", "Can't write to that destination.", null)
      } else {
        val resolver = appContext.throwingActivity.contentResolver
        appContext.mainQueue.launch(Dispatchers.IO) {
          try {
            // Some document providers support only plain write mode for a newly created file.
            val stream = try {
              resolver.openOutputStream(destination, "wt")
            } catch (_: IllegalArgumentException) {
              resolver.openOutputStream(destination, "w")
            } catch (_: UnsupportedOperationException) {
              resolver.openOutputStream(destination, "w")
            }
            checkNotNull(stream).use { out -> source.inputStream().use { input -> check(input.copyTo(out) == source.length()) } }
            promise.resolve(true)
          } catch (e: Exception) {
            promise.reject("ERR_SAVE_PDF", "Couldn't save the PDF. Choose another destination.", e)
          }
        }
      }
    }

    AsyncFunction("captureViewToFile") { viewTag: Int, backgroundHex: String, padding: Double ->
      val context = appContext.reactContext as? ReactContext
        ?: throw IllegalStateException("React context is unavailable.")
      val view = UIManagerHelper.getUIManagerForReactTag(context, viewTag)?.resolveView(viewTag)
        ?: throw IllegalStateException("Card view is no longer on screen.")
      if (view.width <= 0 || view.height <= 0) {
        throw IllegalStateException("Card view has zero size.")
      }

      val density = view.resources.displayMetrics.density
      val padPx = (padding.coerceAtLeast(0.0) * density).roundToInt()
      val width = view.width + padPx * 2
      val height = view.height + padPx * 2
      val cornerRadiusPx = if (padPx > 0) min(20f * density, padPx * 1.25f) else 0f
      val bgColor = parseHexColor(backgroundHex)

      val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
      try {
        val canvas = Canvas(bitmap)
        val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
          color = bgColor
          style = Paint.Style.FILL
        }
        canvas.drawRoundRect(
          RectF(0f, 0f, width.toFloat(), height.toFloat()),
          cornerRadiusPx,
          cornerRadiusPx,
          bgPaint
        )

        canvas.save()
        canvas.translate(padPx.toFloat(), padPx.toFloat())
        view.draw(canvas)
        canvas.restore()

        val outFile = File(context.cacheDir, "botkins-card-${UUID.randomUUID()}.png")
        FileOutputStream(outFile).use { stream ->
          if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, stream)) {
            throw IllegalStateException("Could not encode card image as PNG.")
          }
        }
        Uri.fromFile(outFile).toString()
      } finally {
        bitmap.recycle()
      }
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("exportMessagePdf") { title: String, markdown: String, _: Boolean ->
      val context = appContext.reactContext
        ?: throw IllegalStateException("React context is unavailable.")
      val trimmedTitle = title.trim()
      val safeName = safeFileName(trimmedTitle)
      val outDir = File(context.cacheDir, "botkins-export-${UUID.randomUUID()}").apply { mkdirs() }
      val outFile = File(outDir, "$safeName.pdf")
      AndroidMarkdownPdfRenderer.writePdf(
        file = outFile,
        title = trimmedTitle.ifEmpty { null },
        markdown = markdown
      )
      Uri.fromFile(outFile).toString()
    }
  }

  private fun parseHexColor(raw: String): Int {
    val cleaned = raw.trim().removePrefix("#")
    return try {
      when (cleaned.length) {
        3 -> {
          val expanded = cleaned.map { "$it$it" }.joinToString("")
          Color.parseColor("#$expanded")
        }
        6 -> Color.parseColor("#$cleaned")
        8 -> {
          // CSS #RRGGBBAA -> Android #AARRGGBB
          val rrggbb = cleaned.substring(0, 6)
          val aa = cleaned.substring(6, 8)
          Color.parseColor("#$aa$rrggbb")
        }
        else -> Color.WHITE
      }
    } catch (_: IllegalArgumentException) {
      Color.WHITE
    }
  }

  private fun safeFileName(raw: String): String {
    val cleaned = raw
      .replace(Regex("[/:\\\\\\n\\r\\t]+"), "-")
      .trim(' ', '.', '-')
    return if (cleaned.isEmpty()) "Message" else cleaned.take(64)
  }
}

private object AndroidMarkdownPdfRenderer {
  private val letterCountries = setOf(
    "US", "CA", "MX", "PH", "CL", "CO", "VE", "PR", "GT", "CR", "PA", "DO", "SV"
  )
  private val hiddenFenceLangs = setOf(
    "card", "botkins-card", "bighelp-card", "a2ui", "references", "bighelp-references"
  )

  private enum class BlockKind {
    HEADING1, HEADING2, CODE, QUOTE, LIST_ITEM, TABLE_HEADER, TABLE_ROW, PARAGRAPH
  }

  private data class PdfBlock(
    val kind: BlockKind,
    val text: String,
    val indentPt: Float = 0f,
    val compactAfter: Boolean = false
  )

  fun writePdf(file: File, title: String?, markdown: String) {
    val useLetter = letterCountries.contains(Locale.getDefault().country.uppercase(Locale.US))
    val pageWidth = if (useLetter) 612 else 595
    val pageHeight = if (useLetter) 792 else 842
    val margin = 56f
    val contentWidth = (pageWidth - margin * 2).toInt()
    val maxY = pageHeight - margin

    val ink = Color.rgb(26, 26, 26)
    val quiet = Color.rgb(102, 102, 102)
    val codeBg = Color.rgb(240, 240, 240)
    val codeBgPaint = Paint().apply { color = codeBg }

    val blocks = parseBlocks(stripHidden(markdown))
    val doc = PdfDocument()
    try {
      var pageNumber = 1
      var pageInfo = PdfDocument.PageInfo.Builder(pageWidth, pageHeight, pageNumber).create()
      var page = doc.startPage(pageInfo)
      var canvas = page.canvas
      var y = margin

      fun nextPage() {
        doc.finishPage(page)
        pageNumber += 1
        pageInfo = PdfDocument.PageInfo.Builder(pageWidth, pageHeight, pageNumber).create()
        page = doc.startPage(pageInfo)
        canvas = page.canvas
        y = margin
      }

      fun drawLayout(
        text: CharSequence,
        paint: TextPaint,
        indent: Float,
        spacingAfter: Float,
        fillCodeBg: Boolean
      ) {
        val availWidth = (contentWidth - indent.toInt()).coerceAtLeast(100)
        val layout = StaticLayout.Builder
          .obtain(text, 0, text.length, paint, availWidth)
          .setAlignment(Layout.Alignment.ALIGN_NORMAL)
          .setLineSpacing(3f, 1.1f)
          .build()

        var lineStart = 0
        while (lineStart < layout.lineCount) {
          var lineEnd = lineStart
          var chunkHeight = 0f
          while (lineEnd < layout.lineCount) {
            val lh = (layout.getLineBottom(lineEnd) - layout.getLineTop(lineEnd)).toFloat()
            if (lineEnd > lineStart && y + chunkHeight + lh > maxY) {
              break
            }
            chunkHeight += lh
            lineEnd += 1
          }
          if (y + chunkHeight > maxY && y > margin) {
            nextPage()
            continue
          }

          val topOffset = layout.getLineTop(lineStart).toFloat()
          if (fillCodeBg) {
            canvas.drawRect(
              margin + indent - 6f,
              y - 3f,
              margin + contentWidth.toFloat(),
              y + chunkHeight + 3f,
              codeBgPaint
            )
          }
          canvas.save()
          canvas.clipRect(margin + indent, y, margin + contentWidth.toFloat(), y + chunkHeight + 1f)
          canvas.translate(margin + indent, y - topOffset)
          layout.draw(canvas)
          canvas.restore()

          y += chunkHeight
          lineStart = lineEnd
          if (lineStart < layout.lineCount) {
            nextPage()
          }
        }
        y += spacingAfter
      }

      if (!title.isNullOrBlank()) {
        val titlePaint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
          color = ink
          textSize = 20f
          typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
        }
        drawLayout(title, titlePaint, 0f, 14f, false)
      }

      for (block in blocks) {
        val paint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
          color = if (block.kind == BlockKind.QUOTE) quiet else ink
          textSize = when (block.kind) {
            BlockKind.HEADING1 -> 18f
            BlockKind.HEADING2 -> 15.5f
            BlockKind.CODE -> 13f
            else -> 14f
          }
          typeface = when (block.kind) {
            BlockKind.CODE -> Typeface.MONOSPACE
            BlockKind.HEADING1, BlockKind.HEADING2, BlockKind.TABLE_HEADER ->
              Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
            else -> Typeface.SANS_SERIF
          }
        }

        val styledText: CharSequence = if (block.kind == BlockKind.CODE) {
          block.text
        } else {
          styleInline(block.text, codeBg)
        }

        val after = when {
          block.kind == BlockKind.HEADING1 || block.kind == BlockKind.HEADING2 -> 6f
          block.compactAfter -> 4f
          else -> 10f
        }
        drawLayout(
          text = styledText,
          paint = paint,
          indent = block.indentPt,
          spacingAfter = after,
          fillCodeBg = block.kind == BlockKind.CODE
        )
      }

      doc.finishPage(page)
      FileOutputStream(file).use { stream ->
        doc.writeTo(stream)
      }
    } finally {
      doc.close()
    }
  }

  private fun stripHidden(source: String): String {
    val lines = source.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    val out = ArrayList<String>(lines.size)
    var skipChar: Char? = null
    var skipLen = 0
    for (line in lines) {
      val trimmed = line.trim()
      if (skipChar != null) {
        val closeLen = fenceRun(trimmed, skipChar)
        if (closeLen >= skipLen && trimmed.drop(closeLen).isBlank()) {
          skipChar = null
          skipLen = 0
        }
        continue
      }
      val openChar = trimmed.firstOrNull()?.takeIf { it == '`' || it == '~' }
      if (openChar != null) {
        val len = fenceRun(trimmed, openChar)
        if (len >= 3) {
          val info = trimmed.drop(len).trim().split(Regex("\\s+")).firstOrNull()?.lowercase(Locale.US) ?: ""
          if (hiddenFenceLangs.contains(info)) {
            skipChar = openChar
            skipLen = len
            continue
          }
        }
      }
      if (trimmed.startsWith("MEDIA:")) continue
      out.add(line)
    }
    return out.joinToString("\n").replace(Regex("\n{3,}"), "\n\n").trim()
  }

  private fun fenceRun(trimmed: String, ch: Char): Int {
    var n = 0
    while (n < trimmed.length && trimmed[n] == ch) n++
    return n
  }

  private fun parseBlocks(source: String): List<PdfBlock> {
    if (source.isEmpty()) return emptyList()
    val lines = source.split("\n")
    val out = ArrayList<PdfBlock>()
    var i = 0

    while (i < lines.size) {
      val line = lines[i]
      val trimmed = line.trim()
      if (trimmed.isEmpty()) {
        i++
        continue
      }

      // Fenced code block
      val fenceCh = trimmed.firstOrNull()?.takeIf { it == '`' || it == '~' }
      if (fenceCh != null && fenceRun(trimmed, fenceCh) >= 3) {
        val len = fenceRun(trimmed, fenceCh)
        i++
        val buf = ArrayList<String>()
        while (i < lines.size) {
          val ct = lines[i].trim()
          if (fenceRun(ct, fenceCh) >= len && ct.drop(fenceRun(ct, fenceCh)).isBlank()) {
            i++
            break
          }
          buf.add(lines[i])
          i++
        }
        out.add(PdfBlock(BlockKind.CODE, buf.joinToString("\n"), indentPt = 10f))
        continue
      }

      // Heading
      val headingMatch = Regex("^(#{1,6})\\s+(.*)$").find(trimmed)
      if (headingMatch != null) {
        val level = headingMatch.groupValues[1].length
        val text = headingMatch.groupValues[2].replace(Regex("\\s+#+\\s*$"), "")
        out.add(PdfBlock(if (level <= 1) BlockKind.HEADING1 else BlockKind.HEADING2, text))
        i++
        continue
      }

      // Horizontal rule
      if (Regex("^([-*_])(?:\\s*\\1){2,}$").matches(trimmed)) {
        i++
        continue
      }

      // Blockquote
      if (trimmed.startsWith(">")) {
        val buf = ArrayList<String>()
        while (i < lines.size && lines[i].trim().startsWith(">")) {
          buf.add(lines[i].trim().removePrefix(">").removePrefix(" "))
          i++
        }
        out.add(PdfBlock(BlockKind.QUOTE, buf.joinToString("\n"), indentPt = 14f))
        continue
      }

      // GFM Table
      if (trimmed.contains("|") && i + 1 < lines.size && isTableDelimiter(lines[i + 1])) {
        val headerCells = splitTableRow(line)
        i += 2
        val bodyRows = ArrayList<List<String>>()
        while (i < lines.size && lines[i].trim().contains("|") && lines[i].trim().isNotEmpty()) {
          bodyRows.add(splitTableRow(lines[i]))
          i++
        }
        out.add(PdfBlock(BlockKind.TABLE_HEADER, headerCells.joinToString("  ·  "), compactAfter = bodyRows.isNotEmpty()))
        for ((idx, row) in bodyRows.withIndex()) {
          out.add(PdfBlock(BlockKind.TABLE_ROW, row.joinToString("  ·  "), compactAfter = idx + 1 < bodyRows.size))
        }
        continue
      }

      // List item
      val ulMatch = Regex("^(\\s*)[-*+]\\s+(.*)$").find(line)
      val olMatch = Regex("^(\\s*)(\\d+)[.)]\\s+(.*)$").find(line)
      if (ulMatch != null || olMatch != null) {
        val leading = (ulMatch?.groupValues?.get(1) ?: olMatch!!.groupValues[1]).replace("\t", "    ").length
        val depth = (leading / 2).coerceAtLeast(0)
        val prefix = if (ulMatch != null) "• " else "${olMatch!!.groupValues[2]}. "
        val body = ulMatch?.groupValues?.get(2) ?: olMatch!!.groupValues[3]
        val nextIsList = i + 1 < lines.size &&
          (Regex("^\\s*[-*+]\\s+").containsMatchIn(lines[i + 1]) || Regex("^\\s*\\d+[.)]\\s+").containsMatchIn(lines[i + 1]))
        out.add(PdfBlock(BlockKind.LIST_ITEM, prefix + body, indentPt = depth * 18f, compactAfter = nextIsList))
        i++
        continue
      }

      // Paragraph
      val buf = ArrayList<String>()
      while (i < lines.size) {
        val cur = lines[i]
        val ct = cur.trim()
        if (ct.isEmpty() || ct.startsWith("#") || ct.startsWith(">") || ct.startsWith("```") || ct.startsWith("~~~")) {
          break
        }
        if (Regex("^\\s*[-*+]\\s+").containsMatchIn(cur) || Regex("^\\s*\\d+[.)]\\s+").containsMatchIn(cur)) {
          break
        }
        buf.add(cur)
        i++
      }
      out.add(PdfBlock(BlockKind.PARAGRAPH, buf.joinToString("\n")))
    }

    return out
  }

  private fun isTableDelimiter(line: String): Boolean {
    val trimmed = line.trim().removePrefix("|").removeSuffix("|")
    if (trimmed.isEmpty()) return false
    val parts = trimmed.split("|")
    return parts.all { Regex("^\\s*:?-{3,}:?\\s*$").matches(it) }
  }

  private fun splitTableRow(line: String): List<String> {
    var trimmed = line.trim()
    if (trimmed.startsWith("|")) trimmed = trimmed.substring(1)
    if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.dropLast(1)
    val cells = ArrayList<String>()
    val cur = StringBuilder()
    var i = 0
    while (i < trimmed.length) {
      if (trimmed[i] == '\\' && i + 1 < trimmed.length && trimmed[i + 1] == '|') {
        cur.append('|')
        i += 2
      } else if (trimmed[i] == '|') {
        cells.add(cur.toString().trim())
        cur.clear()
        i++
      } else {
        cur.append(trimmed[i])
        i++
      }
    }
    cells.add(cur.toString().trim())
    return cells
  }

  private fun styleInline(text: String, codeBg: Int): CharSequence {
    val sb = SpannableStringBuilder()
    var i = 0
    while (i < text.length) {
      // Inline code `...`
      if (text[i] == '`') {
        val end = text.indexOf('`', i + 1)
        if (end > i + 1) {
          val start = sb.length
          sb.append(text.substring(i + 1, end))
          sb.setSpan(TypefaceSpan("monospace"), start, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
          sb.setSpan(BackgroundColorSpan(codeBg), start, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
          i = end + 1
          continue
        }
      }
      // Link [label](url)
      if (text[i] == '[') {
        val closeBracket = text.indexOf("](", i + 1)
        if (closeBracket > i) {
          val closeParen = text.indexOf(')', closeBracket + 2)
          if (closeParen > closeBracket + 2) {
            val label = text.substring(i + 1, closeBracket)
            val url = text.substring(closeBracket + 2, closeParen)
            val start = sb.length
            sb.append(label)
            sb.setSpan(ForegroundColorSpan(Color.rgb(51, 64, 179)), start, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            if (label.trim() != url && "https://${label.trim()}" != url && "https://${label.trim()}/" != url) {
              val urlStart = sb.length
              sb.append(" ($url)")
              sb.setSpan(ForegroundColorSpan(Color.rgb(102, 102, 102)), urlStart, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            }
            i = closeParen + 1
            continue
          }
        }
      }
      // Bold **...**
      if (text.startsWith("**", i)) {
        val end = text.indexOf("**", i + 2)
        if (end > i + 2) {
          val start = sb.length
          sb.append(text.substring(i + 2, end))
          sb.setSpan(StyleSpan(Typeface.BOLD), start, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
          i = end + 2
          continue
        }
      }
      // Strikethrough ~~...~~
      if (text.startsWith("~~", i)) {
        val end = text.indexOf("~~", i + 2)
        if (end > i + 2) {
          val start = sb.length
          sb.append(text.substring(i + 2, end))
          sb.setSpan(StrikethroughSpan(), start, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
          i = end + 2
          continue
        }
      }
      // Italic *...*
      if (text[i] == '*' && !text.startsWith("**", i)) {
        val end = text.indexOf('*', i + 1)
        if (end > i + 1) {
          val start = sb.length
          sb.append(text.substring(i + 1, end))
          sb.setSpan(StyleSpan(Typeface.ITALIC), start, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
          i = end + 1
          continue
        }
      }
      sb.append(text[i])
      i++
    }
    return sb
  }
}
