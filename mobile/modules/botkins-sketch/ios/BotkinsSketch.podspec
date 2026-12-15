Pod::Spec.new do |s|
  s.name = 'BotkinsSketch'
  s.version = '1.0.0'
  s.summary = 'PencilKit drawing surface for Botkins chat attachments'
  s.author = 'Botkins'
  s.homepage = 'https://botkins.app'
  s.platforms = { :ios => '18.0' }
  s.source = { git: '' }
  s.static_framework = true
  s.swift_version = '5.9'
  s.dependency 'ExpoModulesCore'
  s.frameworks = 'PencilKit'
  s.source_files = '**/*.swift'
end
