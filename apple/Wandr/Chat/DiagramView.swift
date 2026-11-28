import SwiftUI
import WebKit

/// A Mermaid diagram in an answer (a ```mermaid block): drawn by Mermaid in a small web
/// view, sized to the drawing, with its source a tap away. Mermaid is bundled with the
/// app (mermaid.min.js, copied in by the build). A diagram that cannot be drawn, or an
/// app built without Mermaid, shows the source as a code block.
struct DiagramBlock: View {
  let code: String
  @Environment(\.colorScheme) private var scheme
  @State private var state: DiagramState = .drawing
  @State private var height: CGFloat = 120
  @State private var showSource = false
  @State private var copied = false

  var body: some View {
    if state == .failed || DiagramPage.url == nil {
      VStack(alignment: .leading, spacing: 6) {
        Text("This diagram could not be drawn.").font(.footnote).foregroundStyle(.secondary)
        CodeBlock(code: code, language: "mermaid")
      }
    } else {
      VStack(alignment: .leading, spacing: 0) {
        HStack(spacing: 14) {
          Text("diagram").font(.caption.monospaced()).foregroundStyle(.secondary)
          Spacer()
          if state == .drawn {
            Button(showSource ? "Diagram" : "Source") { showSource.toggle() }
              .font(.caption)
              .buttonStyle(.borderless)
              .accessibilityIdentifier("diagram-source")
          }
          Button {
            Clipboard.copy(code)
            copied = true
            Task {
              try? await Task.sleep(for: .seconds(1.5))
              copied = false
            }
          } label: {
            Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc").font(.caption)
          }
          .buttonStyle(.borderless)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        Divider()
        ZStack {
          DiagramWebView(code: code, dark: scheme == .dark, state: $state, height: $height)
            .frame(height: height)
            .opacity(showSource || state != .drawn ? 0 : 1)
            .accessibilityLabel("Diagram")
          if state == .drawing { ProgressView().controlSize(.small) }
          if showSource {
            ScrollView(.horizontal, showsIndicators: false) {
              Text(CodeText.highlight(code, language: nil))
                .font(.callout.monospaced())
                .textSelection(.enabled)
                .padding(12)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
          }
        }
        .padding(.vertical, showSource ? 0 : 8)
      }
      .background(Theme.codeBackground, in: .rect(cornerRadius: 12))
      .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Theme.hairline))
      .axContainer("diagram-block")
    }
  }
}

enum DiagramState { case drawing, drawn, failed }

/// The page diagrams are drawn in, next to a copy of Mermaid, in the caches folder: a
/// web view reads files only from the folder it is allowed (loadFileURL).
enum DiagramPage {
  static let url: URL? = {
    guard let mermaid = Bundle.main.url(forResource: "mermaid.min", withExtension: "js") else { return nil }
    let fm = FileManager.default
    guard let caches = fm.urls(for: .cachesDirectory, in: .userDomainMask).first else { return nil }
    let dir = caches.appendingPathComponent("diagram", isDirectory: true)
    let page = dir.appendingPathComponent("diagram.html")
    let js = dir.appendingPathComponent("mermaid.min.js")
    do {
      try fm.createDirectory(at: dir, withIntermediateDirectories: true)
      // A new app may bring a new Mermaid: copied again when the sizes differ.
      let size = { (u: URL) in (try? fm.attributesOfItem(atPath: u.path)[.size] as? Int) ?? -1 }
      if size(js) != size(mermaid) {
        try? fm.removeItem(at: js)
        try fm.copyItem(at: mermaid, to: js)
      }
      try html.write(to: page, atomically: true, encoding: .utf8)
      return page
    } catch {
      return nil
    }
  }()

  /// draw(source, dark) draws one diagram (Mermaid's strict mode: no scripts, no clicks in
  /// it) and reports its height, again when the width changes; or that it could not.
  private static let html = """
    <!doctype html><html><head>
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>
    html, body { margin: 0; padding: 0; background: transparent; }
    #d { display: flex; justify-content: center; padding: 0 12px; }
    #d svg { max-width: 100%; height: auto; }
    </style>
    <script src="mermaid.min.js"></script>
    </head><body><div id="d"></div><script>
    const post = (m) => window.webkit.messageHandlers.diagram.postMessage(m);
    const box = document.getElementById('d');
    new ResizeObserver(() => { if (box.firstChild) post({ height: box.getBoundingClientRect().height }); }).observe(box);
    async function draw(source, dark) {
      try {
        mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: dark ? 'dark' : 'neutral',
          fontFamily: '-apple-system, system-ui, sans-serif' });
        if ((await mermaid.parse(source, { suppressErrors: true })) === false) throw new Error('not a diagram');
        const { svg } = await mermaid.render('diagram', source);
        box.innerHTML = svg;
        post({ height: box.getBoundingClientRect().height });
      } catch (e) {
        post({ failed: true });
      }
    }
    </script></body></html>
    """
}

#if os(iOS)
  typealias PlatformViewRepresentable = UIViewRepresentable
#else
  typealias PlatformViewRepresentable = NSViewRepresentable
#endif

struct DiagramWebView: PlatformViewRepresentable {
  let code: String
  let dark: Bool
  @Binding var state: DiagramState
  @Binding var height: CGFloat

  func makeCoordinator() -> Coordinator { Coordinator(self) }

  private func make(_ context: Context) -> WKWebView {
    let config = WKWebViewConfiguration()
    config.userContentController.add(context.coordinator, name: "diagram")
    config.websiteDataStore = .nonPersistent()
    let web = WKWebView(frame: .zero, configuration: config)
    web.navigationDelegate = context.coordinator
    #if os(iOS)
      web.isOpaque = false
      web.backgroundColor = .clear
      web.scrollView.isScrollEnabled = false
      web.scrollView.backgroundColor = .clear
    #else
      web.setValue(false, forKey: "drawsBackground")
    #endif
    if let page = DiagramPage.url {
      web.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
    }
    return web
  }

  private func update(_ web: WKWebView, _ context: Context) {
    context.coordinator.parent = self
    context.coordinator.draw(web)
  }

  #if os(iOS)
    func makeUIView(context: Context) -> WKWebView { make(context) }
    func updateUIView(_ web: WKWebView, context: Context) { update(web, context) }
  #else
    func makeNSView(context: Context) -> WKWebView { make(context) }
    func updateNSView(_ web: WKWebView, context: Context) { update(web, context) }
  #endif

  static func dismantle(_ web: WKWebView, coordinator: Coordinator) {
    web.configuration.userContentController.removeScriptMessageHandler(forName: "diagram")
  }
  #if os(iOS)
    static func dismantleUIView(_ web: WKWebView, coordinator: Coordinator) { dismantle(web, coordinator: coordinator) }
  #else
    static func dismantleNSView(_ web: WKWebView, coordinator: Coordinator) { dismantle(web, coordinator: coordinator) }
  #endif

  final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    var parent: DiagramWebView
    private var loaded = false
    /// What was last drawn (source and theme): drawn again only when it changes.
    private var drawn: String?

    init(_ parent: DiagramWebView) { self.parent = parent }

    func draw(_ web: WKWebView) {
      guard loaded else { return }
      let key = "\(parent.dark)\n\(parent.code)"
      guard key != drawn else { return }
      drawn = key
      web.callAsyncJavaScript(
        "draw(source, dark)", arguments: ["source": parent.code, "dark": parent.dark], in: nil, in: .page,
        completionHandler: nil)
    }

    func webView(_ web: WKWebView, didFinish navigation: WKNavigation!) {
      loaded = true
      draw(web)
    }

    func webView(_ web: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
      parent.state = .failed
    }

    func webView(_ web: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
      parent.state = .failed
    }

    /// Links in a diagram go nowhere: the page itself is the only thing it loads.
    func webView(
      _ web: WKWebView, decidePolicyFor action: WKNavigationAction,
      decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
    ) {
      decisionHandler(action.request.url?.isFileURL == true ? .allow : .cancel)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
      guard let body = message.body as? [String: Any] else { return }
      if body["failed"] as? Bool == true {
        parent.state = .failed
      } else if let h = body["height"] as? Double, h > 0 {
        parent.height = ceil(h)
        parent.state = .drawn
      }
    }
  }
}
