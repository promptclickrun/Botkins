require 'json'

package_path = File.join(__dir__, '..', 'package.json')
package = File.exist?(package_path) ? JSON.parse(File.read(package_path)) : {}

Pod::Spec.new do |s|
  s.name             = 'BotkinsAlarms'
  s.version          = package['version'] || '1.0.0'
  s.summary          = 'One-time fixed-date device alarms backed by Apple AlarmKit.'
  s.description      = 'Schedules, lists, cancels, and observes native iOS 26+ AlarmKit one-time fixed-date alarms for Botkins.'
  s.license          = package['license'] || 'MIT'
  s.author           = 'Botkins'
  s.homepage         = 'https://botkins.app'
  s.platforms        = { :ios => '16.4' }
  s.swift_version    = '5.9'
  s.source           = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks       = 'Foundation'

  s.source_files = "**/*.{h,m,mm,swift}"
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
