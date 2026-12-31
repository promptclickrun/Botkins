require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'BotkinsAudio'
  s.version        = package['version']
  s.summary        = 'Two-way audio for live voice.'
  s.description    = 'Two-way audio for live voice.'
  s.license        = package['license']
  s.author         = 'Botkins'
  s.homepage       = 'https://botkins.app'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  tiny = File.directory?(File.join(__dir__, "TinyAsr.xcframework"))
  neu = File.directory?(File.join(__dir__, "NeuTTS.xcframework"))
  s.vendored_frameworks = [("TinyAsr.xcframework" if tiny), ("NeuTTS.xcframework" if neu)].compact if tiny || neu
  s.resources = [("ASRNotices" if tiny), ("NeuPresets" if neu)].compact if tiny || neu
  s.source_files = "*.{h,m,swift}"
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_ACTIVE_COMPILATION_CONDITIONS' => [("BOTKINS_TINY_ASR" if tiny), ("BOTKINS_NEU" if neu)].compact.join(" "),
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
