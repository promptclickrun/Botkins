Pod::Spec.new do |s|
  s.name           = 'BotkinsExport'
  s.version        = '1.0.0'
  s.summary        = 'Native view snapshot and Markdown PDF export for Botkins'
  s.description    = 'Captures rendered card views to PNG files and renders Markdown messages to PDF documents.'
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
