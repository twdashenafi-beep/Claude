Pod::Spec.new do |s|
  s.name           = 'DayflowInbox'
  s.version        = '1.0.0'
  s.summary        = 'Reads the agent inbox from a folder chosen in Files'
  s.description    = 'Remembers one folder the person picked in the Files app, lists the proposal files in it, and moves each to processed or rejected. Nothing else on the device is reachable through it.'
  s.license        = 'MIT'
  s.author         = 'Tewodros Ashenafi'
  s.homepage       = 'https://github.com/twdashenafi-beep/Claude'
  s.platforms      = {
    :ios => '16.4'
  }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = "**/*.{h,m,swift}"
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
