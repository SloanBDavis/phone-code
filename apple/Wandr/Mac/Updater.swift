#if os(macOS)
  import AppKit
  import SwiftUI

  /// Updating the Mac app from inside it. On the stable channel the latest
  /// version is read from where GitHub sends `/releases/latest`; on the beta
  /// channel it is the newest of the recent releases GitHub's API lists, betas
  /// (`X.Y.Z-beta.N`, pre-releases built from the `beta` branch) included.
  /// Installing is install.sh (the script a first install runs) with `--app`:
  /// it downloads the new app, checks it, waits for this one to quit, swaps the
  /// bundle and opens it.
  ///
  /// Only a copy installed from a release updates itself (one in an
  /// Applications folder); a build from Xcode says where the new version is.
  @MainActor @Observable
  final class Updater {
    static let shared = Updater()

    enum State: Equatable {
      case idle
      case checking
      case upToDate
      case available(String)
      case installing(String)
      case failed(String)
    }

    private(set) var state: State = .idle
    /// How much of the new version is downloaded, 0...1, while installing; nil until known.
    private(set) var progress: Double?
    /// What the alert shows: a newer version, "up to date" after a check the user asked for, or an error.
    var alert: Alert?

    enum Alert: Equatable {
      case available(String)
      case upToDate
      case failed(String)
    }

    static let latestURL = URL(string: "https://github.com/SloanBDavis/wandr/releases/latest")!
    /// Newest first; drafts are not listed to anyone without push access.
    static let releasesURL = URL(string: "https://api.github.com/repos/SloanBDavis/wandr/releases?per_page=30")!
    static let scriptURL = URL(string: "https://raw.githubusercontent.com/SloanBDavis/wandr/main/install.sh")!

    /// Stable releases only, or betas as well.
    enum Channel: String {
      case stable, beta
    }

    /// The full version (a beta's included), from Info.plist's WandrVersion; the
    /// short version for a build that has none.
    nonisolated static var currentVersion: String {
      let info = Bundle.main.infoDictionary
      if let full = info?["WandrVersion"] as? String, parse(full) != nil { return full }
      return info?["CFBundleShortVersionString"] as? String ?? "0"
    }

    var current: String { Self.currentVersion }

    private nonisolated static let channelKey = "updateChannel"

    /// The channel chosen in Settings; when nobody chose one, the one this copy came from.
    private(set) var channel: Channel = Updater.savedChannel()

    private nonisolated static func savedChannel() -> Channel {
      if let raw = UserDefaults.standard.string(forKey: channelKey), let c = Channel(rawValue: raw) { return c }
      return isPrerelease(currentVersion) ? .beta : .stable
    }

    /// Switches channel; what was found on the other one no longer holds.
    func setChannel(_ c: Channel) {
      guard c != channel else { return }
      channel = c
      UserDefaults.standard.set(c.rawValue, forKey: Self.channelKey)
      switch state {
      case .installing, .checking: break
      default: state = .idle
      }
    }

    /// Installed from a release: in /Applications or ~/Applications.
    var selfUpdating: Bool {
      Bundle.main.bundleURL.deletingLastPathComponent().lastPathComponent == "Applications"
    }

    /// A version in Semantic Versioning's order (packages/daemon/src/version.ts is the
    /// same): `0.7.0-beta.2` < `0.7.0-beta.10` < `0.7.0`.
    struct Version: Comparable {
      var core: [Int]
      /// Pre-release identifiers: a number (`.number`) or a word; empty for a release.
      var pre: [Ident]

      enum Ident: Equatable {
        case number(Int)
        case word(String)
      }

      static func < (a: Version, b: Version) -> Bool {
        if a.core != b.core { return a.core.lexicographicallyPrecedes(b.core) }
        // A release is newer than any of its pre-releases.
        if a.pre.isEmpty || b.pre.isEmpty { return !a.pre.isEmpty && b.pre.isEmpty }
        for (x, y) in zip(a.pre, b.pre) where x != y {
          switch (x, y) {
          case (.number(let m), .number(let n)): return m < n
          case (.number, .word): return true
          case (.word, .number): return false
          case (.word(let m), .word(let n)): return m < n
          }
        }
        return a.pre.count < b.pre.count
      }
    }

    /// `1.2.3`, `v1.2.3` or `1.2.3-beta.4`; nil for anything else.
    nonisolated static func parse(_ v: String) -> Version? {
      var text = Substring(v.trimmingCharacters(in: .whitespaces))
      if text.first == "v" { text = text.dropFirst() }
      let halves = text.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
      guard let coreText = halves.first else { return nil }
      let parts = coreText.split(separator: ".", omittingEmptySubsequences: false)
      let core = parts.compactMap { p in !p.isEmpty && p.allSatisfy({ $0.isASCII && $0.isNumber }) ? Int(p) : nil }
      guard parts.count == 3, core.count == 3 else { return nil }
      var pre: [Version.Ident] = []
      if halves.count == 2 {
        for part in halves[1].split(separator: ".", omittingEmptySubsequences: false) {
          guard !part.isEmpty, part.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }) else {
            return nil
          }
          if part.allSatisfy(\.isNumber), let n = Int(part) {
            pre.append(.number(n))
          } else {
            pre.append(.word(String(part)))
          }
        }
      }
      return Version(core: core, pre: pre)
    }

    nonisolated static func isPrerelease(_ v: String) -> Bool { !(parse(v)?.pre.isEmpty ?? true) }

    nonisolated static func isNewer(_ candidate: String, than current: String) -> Bool {
      guard let a = parse(candidate), let b = parse(current) else { return false }
      return a > b
    }

    /// The newest version `channel` is offered, without the `v`.
    private func latest() async -> String? {
      switch channel {
      case .beta: return await latestBeta()
      case .stable: return await latestStable()
      }
    }

    /// The latest stable release, from where GitHub sends `/releases/latest`.
    private func latestStable() async -> String? {
      var req = URLRequest(url: Self.latestURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
      req.httpMethod = "HEAD"
      guard let (_, response) = try? await URLSession.shared.data(for: req) else { return nil }
      // URLSession follows the redirect: the final address ends in /releases/tag/vX.Y.Z.
      guard let url = response.url, url.pathComponents.suffix(2).first == "tag" else { return nil }
      let version = String(url.lastPathComponent.drop { $0 == "v" })
      return Self.parse(version)?.pre.isEmpty == true ? version : nil
    }

    private struct Release: Decodable {
      let tagName: String
      let draft: Bool?

      enum CodingKeys: String, CodingKey {
        case tagName = "tag_name"
        case draft
      }
    }

    /// The newest of the recent releases, betas included.
    private func latestBeta() async -> String? {
      var req = URLRequest(url: Self.releasesURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
      req.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
      guard let (data, response) = try? await URLSession.shared.data(for: req),
        (response as? HTTPURLResponse)?.statusCode == 200,
        let list = try? JSONDecoder().decode([Release].self, from: data)
      else { return nil }
      let versions = list.filter { $0.draft != true }.compactMap { r -> (String, Version)? in
        guard let v = Self.parse(r.tagName) else { return nil }
        return (String(r.tagName.drop { $0 == "v" }), v)
      }
      return versions.max { $0.1 < $1.1 }?.0
    }

    /// At launch (quiet unless there is something newer) and from the menu (always answers).
    func check(userAsked: Bool) async {
      if case .installing = state { return }
      if case .checking = state { return }
      // A build from Xcode is not replaced under the developer, so it does not ask at launch either.
      if !userAsked, !selfUpdating || ProcessInfo.processInfo.environment["PC_NO_AUTOSTART"] != nil { return }
      state = .checking
      guard let version = await latest() else {
        state = .failed("Could not reach GitHub to look for a newer version.")
        if userAsked { alert = .failed("Could not reach GitHub to look for a newer version.") }
        return
      }
      if Self.isNewer(version, than: current) {
        state = .available(version)
        alert = .available(version)
      } else {
        state = .upToDate
        if userAsked { alert = .upToDate }
      }
    }

    /// Downloads `version`, then quits so the installer can swap the app and open the new one.
    func install(_ version: String) {
      guard selfUpdating else {
        NSWorkspace.shared.open(URL(string: "https://github.com/SloanBDavis/wandr/releases/tag/v\(version)")!)
        return
      }
      // Installing quits the app, and with it the wandr it started.
      guard MacAppDelegate.mayQuit(toUpdate: true) else { return }
      state = .installing(version)
      progress = nil
      Task {
        do {
          try await runInstaller(version)
          NSApp.terminate(nil)
        } catch {
          let message = "The update did not install: \(error.localizedDescription)"
          state = .failed(message)
          alert = .failed(message)
        }
      }
    }

    private struct InstallError: LocalizedError {
      let errorDescription: String?
    }

    private func runInstaller(_ version: String) async throws {
      let (script, response) = try await URLSession.shared.data(from: Self.scriptURL)
      guard (response as? HTTPURLResponse)?.statusCode == 200 else {
        throw InstallError(errorDescription: "could not download the installer.")
      }
      let fm = FileManager.default
      let work = fm.temporaryDirectory.appendingPathComponent("wandr-update-\(UUID().uuidString.prefix(8))")
      try fm.createDirectory(at: work, withIntermediateDirectories: true)
      let scriptFile = work.appendingPathComponent("install.sh")
      let ready = work.appendingPathComponent("ready")
      let progressFile = work.appendingPathComponent("progress")
      async let total = Self.downloadSize(version)
      let log = work.appendingPathComponent("update.log")
      try script.write(to: scriptFile)
      fm.createFile(atPath: log.path, contents: nil)

      let p = Process()
      p.executableURL = URL(fileURLWithPath: "/bin/sh")
      p.arguments = [scriptFile.path, "--app"]
      var env = ProcessInfo.processInfo.environment
      env["WANDR_APP_DIR"] = Bundle.main.bundleURL.deletingLastPathComponent().path
      env["WANDR_VERSION"] = "v\(version)"
      env["WANDR_WAIT_PID"] = String(ProcessInfo.processInfo.processIdentifier)
      env["WANDR_READY_FILE"] = ready.path
      env["WANDR_PROGRESS_FILE"] = progressFile.path
      env["WANDR_OPEN_APP"] = "1"
      env["WANDR_QUIET"] = "1"
      p.environment = env
      // A file, not a pipe: the installer outlives this app and must not lose its output's reader.
      let out = try FileHandle(forWritingTo: log)
      p.standardOutput = out
      p.standardError = out
      p.standardInput = FileHandle.nullDevice
      try p.run()

      // The installer writes `ready` once the new app is downloaded and checked; it then waits for us to quit.
      let deadline = Date().addingTimeInterval(10 * 60)
      while !fm.fileExists(atPath: ready.path) {
        if !p.isRunning {
          let text = (try? String(contentsOf: log, encoding: .utf8)) ?? ""
          let last = text.split(separator: "\n").last.map(String.init) ?? "the installer stopped."
          throw InstallError(errorDescription: last)
        }
        if Date() > deadline {
          p.terminate()
          throw InstallError(errorDescription: "the download took too long.")
        }
        // The installer names the file it is downloading: its size against the release's.
        if let size = await total, size > 0,
          let path = try? String(contentsOf: progressFile, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines),
          path.hasSuffix(".zip"),
          let have = (try? fm.attributesOfItem(atPath: path))?[.size] as? Int64
        {
          progress = min(1, Double(have) / Double(size))
        }
        try await Task.sleep(for: .milliseconds(200))
      }
      progress = 1
    }

    /// What an update does to the chats: the app's own wandr restarts with it, one
    /// started in a terminal does not.
    static func chatsNote(_ model: AppModel) -> String {
      model.hub.runsOwnDaemon
        ? "Chats that are working stop when it quits; you can continue them afterwards."
        : "Your chats keep running on the computer."
    }

    /// The size of a release's Mac app download, in bytes; nil when it cannot be asked.
    private static func downloadSize(_ version: String) async -> Int64? {
      guard let url = URL(string: "https://github.com/SloanBDavis/wandr/releases/download/v\(version)/Wandr-mac.zip")
      else { return nil }
      var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
      req.httpMethod = "HEAD"
      guard let (_, response) = try? await URLSession.shared.data(for: req) else { return nil }
      let size = response.expectedContentLength
      return size > 0 ? size : nil
    }
  }

  /// The alerts for updates, on the main window.
  struct UpdatePrompt: ViewModifier {
    @Environment(AppModel.self) private var model
    @State private var updater = Updater.shared

    func body(content: Content) -> some View {
      let shown = Binding(get: { updater.alert != nil }, set: { if !$0 { updater.alert = nil } })
      content
        .task { await updater.check(userAsked: false) }
        .alert(title, isPresented: shown, presenting: updater.alert) { alert in
          switch alert {
          case .available(let version):
            // Once this alert has closed: installing asks again when chats are working.
            Button(updater.selfUpdating ? "Update and Restart" : "Show Release") { Task { updater.install(version) } }
              .keyboardShortcut(.defaultAction)
            Button("Later", role: .cancel) {}
          case .upToDate, .failed:
            Button("OK", role: .cancel) {}
          }
        } message: { alert in
          switch alert {
          case .available(let version):
            Text(
              updater.selfUpdating
                ? "You have \(updater.current). The app downloads \(version), quits and opens again. \(Updater.chatsNote(model))"
                : "You have \(updater.current). This copy was built from source, so it does not replace itself.")
          case .upToDate:
            Text("Wandr \(updater.current) is the latest version.")
          case .failed(let message):
            Text(message)
          }
        }
    }

    private var title: String {
      switch updater.alert {
      case .available(let version): "Wandr \(version) is available"
      case .upToDate: "You're up to date"
      case .failed: "Update"
      case nil: ""
      }
    }
  }

  /// While an update downloads: what is happening and how far it is, over the window.
  struct UpdateProgress: View {
    @Environment(AppModel.self) private var model
    @State private var updater = Updater.shared

    var body: some View {
      if case .installing(let version) = updater.state {
        ZStack {
          Color.black.opacity(0.28).ignoresSafeArea()
          VStack(spacing: 12) {
            Text("Updating to Wandr \(version)").font(.headline)
            if let p = updater.progress {
              ProgressView(value: p).frame(width: 240)
              Text(p >= 1 ? "Installing… the app will reopen." : "Downloading… \(Int(p * 100))%")
                .font(.callout).foregroundStyle(.secondary).monospacedDigit()
            } else {
              ProgressView().progressViewStyle(.linear).frame(width: 240)
              Text("Downloading…").font(.callout).foregroundStyle(.secondary)
            }
            Text(Updater.chatsNote(model)).font(.footnote).foregroundStyle(.tertiary)
          }
          .padding(24)
          .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16))
          .accessibilityIdentifier("update-progress")
        }
        .transition(.opacity)
      }
    }
  }
#endif
