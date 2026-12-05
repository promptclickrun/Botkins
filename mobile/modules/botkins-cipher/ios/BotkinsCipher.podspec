Pod::Spec.new do |s|
  s.name           = 'BotkinsCipher'
  s.version        = '1.0.0'
  s.summary        = 'ChaCha20-Poly1305 for the Botkins link in native code'
  s.description    = 'Seals and opens link messages with CryptoKit, off the JavaScript cipher.'
  s.author         = 'Botkins'
  s.homepage       = 'https://botkins.app'
  s.platforms      = { :ios => '16.4' }
  s.source         = { git: '' }
  s.static_framework = true
  s.swift_version  = '5.9'

  s.dependency 'ExpoModulesCore'
  s.source_files   = '**/*.{h,m,swift}'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
