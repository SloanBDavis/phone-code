#if os(macOS)
  import ServiceManagement
  import SwiftUI

  /// Opening the app when the user logs in, so the hub is back after the Mac
  /// restarts. Off until the user turns it on; macOS lists the app under
  /// System Settings > General > Login Items, where it can be turned off too.
  @MainActor @Observable
  final class LoginItem {
    static let shared = LoginItem()

    private(set) var enabled = SMAppService.mainApp.status == .enabled

    func set(_ on: Bool) throws {
      // What macOS says afterwards, whether or not it took the change.
      defer { enabled = SMAppService.mainApp.status == .enabled }
      if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
    }
  }
#endif
