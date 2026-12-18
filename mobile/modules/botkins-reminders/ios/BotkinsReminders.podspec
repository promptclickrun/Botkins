require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'BotkinsReminders'
  s.version        = package['version']
  s.summary        = 'EventKit-backed reminder tools for Botkins.'
  s.license        = package['license']
  s.author         = 'Botkins'
  s.homepage       = 'https://botkins.app'
  s.platforms      = { :ios => '18.0' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks = 'EventKit'
  s.source_files = '**/*.swift'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
end
