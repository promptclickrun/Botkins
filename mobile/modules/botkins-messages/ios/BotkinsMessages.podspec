Pod::Spec.new do |s|
  s.name           = 'BotkinsMessages'
  s.version        = '1.0.0'
  s.summary        = "The iPhone's Messages sheet for Botkins"
  s.description    = 'Presents MFMessageComposeViewController for the person to edit and send, with attachments staged in a folder the app owns.'
  s.author         = 'Botkins'
  s.homepage       = 'https://botkins.app'
  s.platforms      = { :ios => '16.4' }
  s.source         = { git: '' }
  s.static_framework = true
  s.swift_version  = '5.9'

  s.dependency 'ExpoModulesCore'
  s.frameworks     = 'MessageUI'
  s.source_files   = '**/*.{h,m,swift}'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
