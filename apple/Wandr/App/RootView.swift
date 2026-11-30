import WandrCore
import SwiftUI

#if os(iOS)
  import UIKit
#endif

extension Color {
  static var appBackground: Color {
    #if os(iOS)
      Theme.background
    #else
      Color(nsColor: .windowBackgroundColor)
    #endif
  }
}

struct RootView: View {
  @Environment(AppModel.self) private var model
  @Environment(\.scenePhase) private var phase

  var body: some View {
    Group {
      if model.isPaired {
        #if os(macOS)
          MacShellView()
        #else
          PhoneMainView()
        #endif
      } else {
        #if os(macOS)
          MacSetupView()
        #else
          PairingView()
        #endif
      }
    }
    .overlay(alignment: .bottom) { ToastView() }
    .alert(
      "Pair with \(model.linkToConfirm?.origin?.host ?? "another computer")?",
      isPresented: Binding(get: { model.linkToConfirm != nil }, set: { if !$0 { model.linkToConfirm = nil } }),
      presenting: model.linkToConfirm
    ) { link in
      Button("Pair") { Task { await model.switchComputer(link) } }
      Button("Cancel", role: .cancel) {}
    } message: { link in
      let current = SidebarView.displayName(model.client.host?.name ?? model.creds?.hostName)
      Text(
        "This device is paired with \(current). Pairing with \(link.origin?.host ?? "another computer") takes its place; to come back, pair with \(current) again."
      )
    }
    .onChange(of: phase) { _, p in
      model.isActive = p == .active
      if p == .active { model.client.probe() }
      #if os(iOS)
        if p == .background { BackgroundGrace.begin() } else if p == .active { BackgroundGrace.end() }
      #endif
    }
  }
}

/// Bottom toast with an optional Undo.
struct ToastView: View {
  @Environment(AppModel.self) private var model

  var body: some View {
    if let t = model.toast {
      HStack(spacing: 12) {
        Image(systemName: t.symbol)
        Text(t.text).lineLimit(2)
        if let undo = t.undo {
          Button("Undo") {
            undo()
            model.toast = nil
          }
          .fontWeight(.semibold)
          .accessibilityIdentifier("toast-undo")
        }
      }
      .padding(.horizontal, 18)
      .padding(.vertical, 12)
      .glassEffect(.regular, in: .capsule)
      .padding(.bottom, 90)
      .transition(.move(edge: .bottom).combined(with: .opacity))
      .axContainer("toast")
    }
  }
}

#if os(iOS)
  /// Keeps the socket alive for the short time iOS allows after leaving the
  /// app, so a turn that finishes right then still produces a notification.
  @MainActor
  enum BackgroundGrace {
    private static var task: UIBackgroundTaskIdentifier = .invalid

    static func begin() {
      guard task == .invalid else { return }
      task = UIApplication.shared.beginBackgroundTask(withName: "wandr-sync") { end() }
    }

    static func end() {
      guard task != .invalid else { return }
      UIApplication.shared.endBackgroundTask(task)
      task = .invalid
    }
  }
#endif

/// Connection banner shown above a chat while the link is down.
struct ConnectionBanner: View {
  @Environment(AppModel.self) private var model

  var body: some View {
    switch model.client.status {
    case .open, .idle, .unauthorized:
      EmptyView()
    case .connecting, .reconnecting:
      #if os(macOS)
        if model.hub.isLocal(model.creds), model.hub.daemon == nil {
          notRunning
        } else {
          retrying
        }
      #else
        retrying
      #endif
    case .incompatible(let why):
      banner(why, "exclamationmark.triangle")
    }
  }

  @ViewBuilder
  private var retrying: some View {
    if case .reconnecting = model.client.status {
      banner("Reconnecting…", "arrow.triangle.2.circlepath")
    } else {
      banner("Connecting to \(SidebarView.displayName(model.client.host?.name ?? model.creds?.hostName))…", "antenna.radiowaves.left.and.right")
    }
  }

  #if os(macOS)
    /// The computer is this Mac and nothing answers: say so, and offer to start it.
    private var notRunning: some View {
      HStack(spacing: 12) {
        Label("wandr isn't running on this Mac", systemImage: "bolt.horizontal.circle")
          .font(.footnote.weight(.medium))
        if model.hub.binary != nil {
          Button("Start wandr") { model.hub.startDaemon() }
            .buttonStyle(.graphitePrimary)
            .controlSize(.small)
            .accessibilityIdentifier("banner-start-daemon")
        } else {
          Text("Run `wandr` in a terminal.")
            .font(.footnote)
            .foregroundStyle(.secondary)
        }
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 8)
      .glassEffect(.regular.tint(Theme.attention.opacity(0.2)), in: .capsule)
      .padding(.top, 6)
      .accessibilityElement(children: .contain)
      .accessibilityIdentifier("connection-banner")
    }
  #endif

  private func banner(_ text: String, _ symbol: String) -> some View {
    Button {
      model.client.retryNow()
    } label: {
      Label(text, systemImage: symbol)
        .font(.footnote.weight(.medium))
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
    }
    .buttonStyle(.plain)
    .glassEffect(.regular.tint(Theme.attention.opacity(0.2)), in: .capsule)
    .padding(.top, 6)
    .accessibilityIdentifier("connection-banner")
  }
}
