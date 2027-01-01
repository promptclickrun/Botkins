package app.botkins.audio

import android.content.Context
import android.media.*
import android.net.Uri
import android.provider.DocumentsContract as Docs
import android.util.Base64
import androidx.annotation.Keep
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong

@Keep
class NeuModule : Module() {
  private external fun synthesize(values: Array<ByteArray>, reference: ShortArray?): Boolean
  private val worker = Executors.newSingleThreadExecutor()
  private val epoch = AtomicLong()
  private var token = 0L
  private var sent = 0
  @Volatile private var player: AudioTrack? = null
  private var draft: JSONObject? = null
  private val backbone = "neutts-backbone-q8_0.gguf"
  private val decoder = "neutts-decoder-q8_0.gguf"
  private val encoder = "neutts-voice-encoder-q8_0.gguf"
  private val uuid = Regex("[0-9a-f-]{36}")

  private fun stop() {
    epoch.incrementAndGet()
    runCatching { player?.pause(); player?.flush() }
    if (!worker.isShutdown) worker.execute { draft = null }
  }

  override fun definition() = ModuleDefinition {
    Name("BotkinsNeu")
    Constant("available") { runCatching { System.loadLibrary("botkins_neu") }.isSuccess }
    Function("stop") { stop() }
    OnActivityEntersBackground { stop() }
    OnDestroy { stop(); worker.shutdown() }
    AsyncFunction("request") { json: String, promise: Promise ->
      val job = epoch.get()
      worker.execute {
        try {
          token = job
          check(token == epoch.get())
          val result = request(requireNotNull(appContext.reactContext), JSONObject(json))
          check(token == epoch.get())
          promise.resolve(result.toString())
        } catch (_: Throwable) {
          promise.reject("neu", "Local voice unavailable", null)
        }
      }
    }
  }

  @Keep fun play(samples: ShortArray): Boolean {
    val output = player ?: return false
    var offset = 0
    val limit = android.os.SystemClock.elapsedRealtime() + 2000
    while (offset < samples.size) {
      if (token != epoch.get() || android.os.SystemClock.elapsedRealtime() > limit) return false
      val n = output.write(samples, offset, samples.size - offset, AudioTrack.WRITE_NON_BLOCKING)
      if (n < 0) return false
      if (n == 0) Thread.sleep(5)
      offset += n
      sent += n
    }
    return true
  }

  private fun install(ctx: Context, r: JSONObject, dest: File) {
    val tree = Uri.parse(r.getString("uri"))
    val resolver = ctx.contentResolver
    val files = mutableMapOf<String, Uri>()
    fun list(id: String, prefix: String) {
      val uri = Docs.buildChildDocumentsUriUsingTree(tree, id)
      resolver.query(uri, arrayOf(Docs.Document.COLUMN_DOCUMENT_ID, Docs.Document.COLUMN_DISPLAY_NAME), null, null, null)?.use { cursor ->
        check(cursor.count <= 256)
        while (cursor.moveToNext()) {
          val child = cursor.getString(0)
          val name = prefix + cursor.getString(1)
          if (name == "japanese") list(child, "japanese/")
          else files[name] = Docs.buildDocumentUriUsingTree(tree, child)
        }
      }
    }
    list(Docs.getTreeDocumentId(tree), "")
    val stage = File(dest.parentFile, "stage")
    stage.deleteRecursively()
    check(stage.mkdirs())
    var left = 260L shl 20
    fun copy(name: String, max: Long): String {
      val file = File(stage, name)
      file.parentFile?.mkdirs()
      val digest = MessageDigest.getInstance("SHA-256")
      requireNotNull(resolver.openInputStream(files.getValue(name))).use { input ->
        file.outputStream().use { output ->
          val bytes = ByteArray(65536)
          var total = 0L
          while (true) {
            val n = input.read(bytes)
            if (n == -1) break
            total += n
            left -= n
            check(total <= max && left >= 0 && token == epoch.get())
            digest.update(bytes, 0, n)
            output.write(bytes, 0, n)
          }
          check(total > 0)
        }
      }
      return digest.digest().joinToString("") { "%02x".format(it) }
    }
    try {
      check(copy("SHA256SUMS", 128000) == r.getString("digest").lowercase())
      val pins = mutableMapOf(backbone to "03385d49ed39ff33cb560cb996b4d687c2bd504d9f9cc4bc1e829ee6deb7c119",
        decoder to "3d08dd4dc9ba827b15aa14dc6e3f84bf5fee78d72f4e70ceb204090025bdc72d")
      val seen = mutableSetOf<String>()
      var copied = 0
      File(stage, "SHA256SUMS").forEachLine { line ->
        val fields = line.split(Regex("\\s+"), limit = 2)
        if (fields.size != 2) return@forEachLine
        val name = fields.last().removePrefix("*").removePrefix("./")
        check(seen.add(name))
        if (name in files && (name in listOf(backbone, decoder, encoder, "LICENSE", "THIRD_PARTY_NOTICES.md", "THIRD_PARTY_NOTICES") ||
            name.matches(Regex("japanese/(COPY|COPYING|LICENSE|[a-zA-Z0-9_-]+[.](dic|bin|def|csv|txt|md|ini|rc))")))) {
          check(++copied <= 64)
          val hash = copy(name, 128L shl 20)
          check(hash == fields.first() && hash == (pins.remove(name) ?: hash))
        }
      }
      check(pins.isEmpty() && token == epoch.get())
      val old = File(dest.parentFile, "previous")
      old.deleteRecursively()
      if (dest.exists()) check(dest.renameTo(old))
      if (!stage.renameTo(dest)) { old.renameTo(dest); error("install") }
      old.deleteRecursively()
    } finally { stage.deleteRecursively() }
  }

  private fun request(ctx: Context, r: JSONObject): JSONObject {
    val root = File(ctx.noBackupFilesDir, "NeuTTS")
    val models = File(root, "model")
    val vault = File(root, "voices").apply { mkdirs() }
    val tmp = File(root, "preview.mtv")
    tmp.delete()
    val key = r.optString("id")
    fun file(id: String) = File(vault, id.also { check(uuid.matches(it)) })
    fun load(id: String) = JSONObject(file(id).readText())
    val keys = vault.list().orEmpty().filter { uuid.matches(it) }
    val result = JSONObject()
    when (r.getString("op")) {
      "status" -> {
        val voices = JSONArray()
        for (id in keys) voices.put(load(id).apply { remove("representation"); remove("transcript"); put("id", id) })
        fun present(name: String) = File(models, name).let { it.isFile && it.length() > 0 }
        val dictionary = listOf("char.bin", "matrix.bin", "sys.dic", "unk.dic", "left-id.def", "right-id.def", "pos-id.def", "rewrite.def", "COPYING")
        return result.put("ready", present(backbone) && present(decoder)).put("clone", present(encoder))
          .put("japanese", dictionary.all { present("japanese/$it") }).put("voices", voices)
      }
      "import" -> install(ctx, r, models)
      "remove" -> { draft = null; check(models.deleteRecursively()) }
      "delete" -> check(file(key).delete())
      "save", "rename" -> {
        val save = r.getString("op") == "save"
        if (save) check(keys.size < 50 && r.getString("consent") == "yes")
        val id = if (save) UUID.randomUUID().toString() else key
        val row = if (save) requireNotNull(draft) else load(id)
        val name = r.getString("name").trim()
        check(name.length in 1..64)
        val pending = File(vault, "pending")
        pending.writeText(row.put("name", name).toString())
        check(pending.renameTo(file(id)))
        if (save) draft = null
        return result.put("id", id)
      }
      "decode" -> {
        // A small uncompressed WAV only. Reject unfamiliar formats instead of guessing.
        val src = File(requireNotNull(Uri.parse(r.getString("uri")).path)).canonicalFile
        check(src.path.startsWith(ctx.cacheDir.canonicalPath + "/") && src.length() in 64044L..400000L)
        val wav = ByteBuffer.wrap(src.readBytes()).order(ByteOrder.LITTLE_ENDIAN)
        check(wav.getInt(0) == 0x46464952 && wav.getInt(8) == 0x45564157 && wav.getInt(12) == 0x20746d66)
        check(wav.getInt(20) == 65537 && wav.getInt(24) == 16000 && wav.getShort(34).toInt() == 16)
        wav.position(12)
        while (wav.int != 0x61746164) {
          val length = wav.int
          check(length in 1..wav.remaining())
          wav.position(wav.position() + length + length % 2)
        }
        val size = wav.int
        check(size in 64000..384000 && size <= wav.remaining())
        val frames = JSONArray()
        for (i in 0 until size step 16000) frames.put(Base64.encodeToString(wav.array(), wav.position()+i, minOf(16000, size-i), Base64.NO_WRAP))
        return result.put("frames", frames)
      }
      "preview", "speak" -> {
        val assets = File(root, "runtime-dfd1c3c")
        fun extract(path: String) {
          val children = ctx.assets.list("neu/$path").orEmpty()
          val dst = File(assets, path)
          if (children.isEmpty()) {
            dst.parentFile?.mkdirs()
            ctx.assets.open("neu/$path").use { input -> dst.outputStream().use { input.copyTo(it) } }
          } else children.forEach { extract("$path/$it") }
        }
        val ready = File(assets, "ready")
        if (!ready.exists()) { extract("neutts-data"); extract("voices"); ready.createNewFile() }
        var reference: ShortArray? = null
        var path = tmp
        val row: JSONObject
        try {
          if (r.getString("op") == "preview") {
            draft = null
            check(r.getString("consent") == "yes" && r.getString("transcript").length in 1..800)
            val raw = r.getString("pcm")
            check(raw.length <= 600000)
            val buffer = ByteBuffer.allocate(384000).order(ByteOrder.LITTLE_ENDIAN)
            raw.split(",").forEach { buffer.put(Base64.decode(it, Base64.DEFAULT)) }
            check(buffer.position() >= 64000 && buffer.position() % 2 == 0)
            buffer.flip()
            reference = ShortArray(buffer.remaining()/2).also { buffer.asShortBuffer().get(it) }
            row = JSONObject().put("language", r.getString("language")).put("transcript", r.getString("transcript"))
          } else if (key.startsWith("preset:")) {
            val id = key.removePrefix("preset:")
            row = JSONObject(File(assets, "voices/voices.json").readText()).getJSONObject(id)
            path = File(assets, "voices/$id.mtv")
          } else {
            row = load(key)
            tmp.writeBytes(Base64.decode(row.getString("representation"), Base64.DEFAULT))
          }
          val text = r.getString("text")
          check(text.length in 1..2048 && token == epoch.get())
          val values = listOf(models.path, File(assets, "neutts-data").path, path.path, row.getString("language"), row.getString("transcript"), text)
          val track = AudioTrack.Builder().setAudioFormat(AudioFormat.Builder().setSampleRate(24000)
            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
            .setAudioAttributes(AudioAttributes.Builder().setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .setBufferSizeInBytes(24000).setTransferMode(AudioTrack.MODE_STREAM).build()
          player = track
          sent = 0
          track.play()
          check(synthesize(values.map { it.toByteArray() }.toTypedArray(), reference) && sent > 0)
          val limit = android.os.SystemClock.elapsedRealtime() + 3000
          while (track.playbackHeadPosition < sent) {
            check(token == epoch.get() && android.os.SystemClock.elapsedRealtime() < limit)
            Thread.sleep(10)
          }
          if (reference != null && token == epoch.get()) {
            check(tmp.length() in 1L..1048576L)
            draft = row.put("representation", Base64.encodeToString(tmp.readBytes(), Base64.NO_WRAP))
          }
        } finally { player?.release(); player = null; tmp.delete() }
      }
      else -> error("Unsupported request")
    }
    return result
  }
}
