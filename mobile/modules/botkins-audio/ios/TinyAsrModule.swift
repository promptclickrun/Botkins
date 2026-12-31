import ExpoModulesCore

public final class TinyAsrModule: Module {
  public func definition() -> ModuleDefinition {
    Name("BotkinsTinyAsr")
    #if BOTKINS_TINY_ASR
    Constant("available") { true }
    AsyncFunction("request") { (input: String, promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        do {
          let fm = FileManager.default
          var root = try fm.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("TinyASR", isDirectory: true)
          try fm.createDirectory(at: root, withIntermediateDirectories: true)
          var flags = URLResourceValues()
          flags.isExcludedFromBackup = true
          try root.setResourceValues(flags)
          guard let value = bk_asr(root.path, input) else {
            promise.reject("asr", "TinyASR unavailable")
            return
          }
          defer { bk_asr_free(value) }
          promise.resolve(String(cString: value))
        } catch {
          promise.reject("asr", "TinyASR storage unavailable")
        }
      }
    }
    #else
    Constant("available") { false }
    #endif
  }
}
