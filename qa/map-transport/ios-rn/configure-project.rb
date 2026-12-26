require 'xcodeproj'

ios = File.realpath(ARGV.fetch(0))
unless ios.match?(%r{/qa/map-transport/ios-rn/\.build/[a-zA-Z0-9-]+/ios\z})
  abort 'Expected a staged QA project'
end
project = Xcodeproj::Project.open(File.join(ios, 'TripPainting.xcodeproj'))
app = project.targets.find { |target| target.name == 'TripPainting' } || abort('Missing staged app')
settings_mode = ARGV[1]
device_settings = settings_mode == 'device-settings'
settings_flow = settings_mode == 'settings' || device_settings
bundle_id = if device_settings
              'app.trippainting.rnmapdevicesettingsqa'
            elsif settings_flow
              'app.trippainting.rnmapsettingsqa'
            else
              'app.trippainting.rnmapqa'
            end
keep = ['[CP] Check Pods Manifest.lock', '[CP] Copy Pods Resources',
        '[CP] Embed Pods Frameworks', '[MapLibre React Native] Remove MapLibre.xcframework-ios.signature']
app.shell_script_build_phases.each { |phase| phase.remove_from_project unless keep.include?(phase.name) }
app.source_build_phase.files.to_a.each do |file|
  file.remove_from_project if file.file_ref&.display_name == 'ExpoModulesProvider.swift'
end
group = project.main_group.find_subpath('TripPainting', false) || abort('Missing staged app group')
files = %w[QAExpoModulesProvider.swift main.jsbundle]
files += settings_flow ? %w[SettingsEmbeddedFixture.swift SettingsArchive.swift] : %w[TPRNBootstrap.m TPTransport.m TPHTTPExchange.m]
resources = %w[main.jsbundle SettingsFixture.der SettingsFixture.p12 SettingsFixtureResources.json]
if File.file?(File.join(ios, 'TripPainting', 'SettingsFixtureResources.json'))
  files += resources.drop(1)
end
files.each do |file|
  phase = resources.include?(file) ? app.resources_build_phase : app.source_build_phase
  reference = group.files.find { |item| item.display_name == file }
  reference ||= group.new_file("TripPainting/#{file}")
  reference.path = "TripPainting/#{file}"
  phase.add_file_reference(reference, true)
end
app.build_configurations.each do |configuration|
  settings = configuration.build_settings
  settings['PRODUCT_BUNDLE_IDENTIFIER'] = bundle_id
  settings['ENABLE_DEBUG_DYLIB'] = 'NO'
  settings.delete('CODE_SIGN_ENTITLEMENTS')
  settings['HEADER_SEARCH_PATHS'] = ['$(inherited)',
    '$(SRCROOT)/../node_modules/@maplibre/maplibre-react-native/ios/modules/transform-request']
  if settings_flow
    settings['SWIFT_ACTIVE_COMPILATION_CONDITIONS'] = ['$(inherited)', 'TP_MAP_TRANSPORT_FIXTURE']
  end
end
if device_settings
  scheme = Xcodeproj::XCScheme.new
  scheme.add_build_target(app)
  scheme.set_launch_target(app)
  scheme.save_as(ios + '/TripPainting.xcodeproj', 'MapSettingsDeviceQA', true)
elsif settings_flow
  test = project.targets.find { |target| target.name == 'MapSettingsUITests' }
  if test.nil?
    test = project.new_target(:ui_test_bundle, 'MapSettingsUITests', :ios, '18.0')
    test.source_build_phase.add_file_reference(project.main_group.new_file('SettingsUITests.swift'))
    test.add_dependency(app)
  end
  test.build_configurations.each do |configuration|
    configuration.build_settings.merge!(
      'GENERATE_INFOPLIST_FILE' => 'YES', 'PRODUCT_BUNDLE_IDENTIFIER' => 'app.trippainting.rnmapsettingsqa.tests',
      'PRODUCT_NAME' => '$(TARGET_NAME)', 'SWIFT_VERSION' => '5.0', 'TEST_TARGET_NAME' => app.name
    )
  end
  project.root_object.attributes['TargetAttributes'] ||= {}
  project.root_object.attributes['TargetAttributes'][test.uuid] = { 'TestTargetID' => app.uuid }
  scheme = Xcodeproj::XCScheme.new
  scheme.add_build_target(app)
  scheme.add_test_target(test)
  scheme.set_launch_target(app)
  scheme.save_as(ios + '/TripPainting.xcodeproj', 'MapSettingsQA', true)
end
project.save
