require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'BotkinsScreen'
  s.version        = package['version']
  s.summary        = 'Screen capture the person starts from the system picker, with live frames and a 15 second replay.'
  s.description    = 'Screen capture the person starts from the system picker (ScreenCaptureKit, iOS 27), with bounded live frames for help and an optional rolling 15 second replay.'
  s.license        = package['license']
  s.author         = 'Botkins'
  s.homepage       = 'https://botkins.app'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  # Only the device SDK ships ScreenCaptureKit. Match Swift's canImport guard in simulator builds.
  s.user_target_xcconfig = {
    'BOTKINS_SCREEN_LINK[sdk=iphoneos*]' => '-weak_framework ScreenCaptureKit',
    'OTHER_LDFLAGS' => '$(inherited) $(BOTKINS_SCREEN_LINK)'
  }

  s.source_files = "**/*.{h,m,swift}"
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
