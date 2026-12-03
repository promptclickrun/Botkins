require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'BotkinsSpeech'
  s.version        = package['version']
  s.summary        = 'Speech models that run on the iPhone: Phonon (reading aloud) and Parakeet (dictation).'
  s.description    = 'Installs pinned model files, reads text aloud with Phonon and transcribes with Parakeet, on the device.'
  s.license        = package['license']
  s.author         = 'Botkins'
  s.homepage       = 'https://botkins.app'
  # Phonon's Core ML models are Core ML 8 programs, and FluidAudio's int4 encoder needs iOS 18 too.
  s.platforms      = { :ios => '18.0' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  # Both engines come from their own Swift packages at exact, tagged versions. Phonon's package pins
  # its compiled core (PhononCore.xcframework) by URL and checksum; FluidAudio is source.
  spm_dependency(s,
    url: 'https://github.com/gradium-ai/xn-ptts',
    requirement: { kind: 'exactVersion', version: '0.8.0' },
    products: ['ptts'])
  spm_dependency(s,
    url: 'https://github.com/FluidInference/FluidAudio',
    requirement: { kind: 'exactVersion', version: '0.18.5' },
    products: ['FluidAudio'])

  s.source_files = "**/*.{h,m,swift}"
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
