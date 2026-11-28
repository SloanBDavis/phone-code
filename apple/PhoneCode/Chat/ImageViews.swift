import PhoneCodeCore
import SwiftUI

#if os(iOS)
  import UIKit
#else
  import AppKit
#endif

/// Thumbnails of a message's images; tap one to open the viewer.
struct ImageStrip: View {
  let sessionId: String
  let images: [ImageRef]
  @State private var viewing: ImageRef?

  var body: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 8) {
        ForEach(images) { ref in
          Button {
            viewing = ref
          } label: {
            AuthImage(sessionId: sessionId, ref: ref, width: 320)
              .frame(width: 120, height: 120)
              .clipShape(.rect(cornerRadius: 12))
          }
          .buttonStyle(.plain)
          .accessibilityLabel(ref.name ?? "Image")
          .accessibilityIdentifier("chat-image")
        }
      }
    }
    #if os(iOS)
      .fullScreenCover(item: $viewing) { ref in
        ImageViewer(sessionId: sessionId, ref: ref)
      }
    #else
      .sheet(item: $viewing) { ref in
        ImageViewer(sessionId: sessionId, ref: ref)
          .frame(minWidth: 640, minHeight: 480)
      }
    #endif
  }
}

/// An image fetched with the device token (and cached by Core's ImageLoader).
struct AuthImage: View {
  @Environment(AppModel.self) private var model
  let sessionId: String
  let ref: ImageRef
  var width: Int?
  var contentMode: ContentMode = .fill
  @State private var image: PlatformImage?
  @State private var failed = false

  var body: some View {
    ZStack {
      if let image {
        Image(platformImage: image)
          .resizable()
          .aspectRatio(contentMode: contentMode)
      } else if failed {
        Image(systemName: "photo.badge.exclamationmark")
          .foregroundStyle(.secondary)
      } else {
        Rectangle().fill(.fill.tertiary)
        ProgressView()
      }
    }
    .task(id: "\(ref.id)-\(width ?? 0)") {
      guard let loader = model.images else { return }
      do {
        let data = try await loader.data(sessionId: sessionId, imageId: ref.id, width: width)
        image = PlatformImage(data: data)
        failed = image == nil
      } catch {
        failed = true
      }
    }
  }
}

#if os(iOS)
  /// Full-screen image, all of it below the buttons on open: pinch to zoom, double-tap to
  /// zoom on that spot (and back), drag to pan inside it; Copy, and Share (Save Image is there).
  struct ImageViewer: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(AppModel.self) private var model
    let sessionId: String
    let ref: ImageRef
    @State private var image: UIImage?
    @State private var failed = false
    @State private var copied = false

    var body: some View {
      ZStack {
        Color.black.ignoresSafeArea()
        if let image {
          ZoomableImage(image: image)
            .accessibilityLabel(ref.name ?? "Image")
            .accessibilityIdentifier("image-viewer-image")
        } else if failed {
          Label("This image is not available.", systemImage: "photo.badge.exclamationmark")
            .foregroundStyle(.white.opacity(0.7))
        } else {
          ProgressView().tint(.white)
        }
      }
      .safeAreaInset(edge: .top, spacing: 8) { bar }
      .task {
        do {
          let data = try await model.images?.data(sessionId: sessionId, imageId: ref.id)
          image = data.flatMap(UIImage.init(data:))
          failed = image == nil
        } catch {
          failed = true
        }
      }
      .axContainer("image-viewer")
    }

    private var bar: some View {
      HStack(spacing: 10) {
        Button {
          dismiss()
        } label: {
          Image(systemName: "xmark").font(.headline).frame(width: 44, height: 44)
        }
        .buttonStyle(.graphite)
        .accessibilityLabel("Close")
        .accessibilityIdentifier("image-viewer-close")
        Spacer()
        if let image {
          Button {
            UIPasteboard.general.image = image
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            copied = true
            Task {
              try? await Task.sleep(for: .seconds(1.5))
              copied = false
            }
          } label: {
            Image(systemName: copied ? "checkmark" : "doc.on.doc").font(.headline).frame(width: 44, height: 44)
              .contentTransition(.symbolEffect(.replace))
          }
          .buttonStyle(.graphite)
          .accessibilityLabel(copied ? "Copied" : "Copy")
          .accessibilityIdentifier("image-viewer-copy")
          ShareLink(
            item: Image(uiImage: image), preview: SharePreview(ref.name ?? "Image", image: Image(uiImage: image))
          ) {
            Image(systemName: "square.and.arrow.up").font(.headline).frame(width: 44, height: 44)
          }
          .buttonStyle(.graphite)
          .accessibilityLabel("Share")
          .accessibilityIdentifier("image-viewer-share")
        }
      }
      .padding(.horizontal)
    }
  }

  /// A UIScrollView's zoom: the image fitted and centred, pinch, double-tap on a spot, and
  /// panning that stops at the image's edges.
  struct ZoomableImage: UIViewRepresentable {
    let image: UIImage

    func makeUIView(context: Context) -> ZoomScrollView { ZoomScrollView(image: image) }
    func updateUIView(_ view: ZoomScrollView, context: Context) { view.show(image) }
  }

  final class ZoomScrollView: UIScrollView, UIScrollViewDelegate {
    private let imageView = UIImageView()
    private var laidOut: CGSize = .zero
    /// Double-tap zoom: this, or enough to see the image at its own size, if more.
    private let doubleTapZoom: CGFloat = 2.5

    init(image: UIImage) {
      super.init(frame: .zero)
      delegate = self
      minimumZoomScale = 1
      maximumZoomScale = 8
      showsVerticalScrollIndicator = false
      showsHorizontalScrollIndicator = false
      contentInsetAdjustmentBehavior = .never
      decelerationRate = .fast
      backgroundColor = .clear
      imageView.contentMode = .scaleAspectFit
      imageView.isUserInteractionEnabled = true
      imageView.image = image
      addSubview(imageView)
      let tap = UITapGestureRecognizer(target: self, action: #selector(doubleTapped(_:)))
      tap.numberOfTapsRequired = 2
      addGestureRecognizer(tap)
    }

    required init?(coder: NSCoder) { nil }

    func show(_ image: UIImage) {
      guard imageView.image !== image else { return }
      imageView.image = image
      laidOut = .zero
      setNeedsLayout()
    }

    override func layoutSubviews() {
      super.layoutSubviews()
      if bounds.size != laidOut, bounds.width > 0, bounds.height > 0 {
        laidOut = bounds.size
        zoomScale = 1
        imageView.frame = CGRect(origin: .zero, size: fitted())
        contentSize = imageView.frame.size
      }
      center()
    }

    /// The image's size, all of it inside the view.
    private func fitted() -> CGSize {
      guard let size = imageView.image?.size, size.width > 0, size.height > 0 else { return bounds.size }
      let k = min(bounds.width / size.width, bounds.height / size.height)
      return CGSize(width: size.width * k, height: size.height * k)
    }

    /// Smaller than the view (on open, or along one side): in the middle.
    private func center() {
      let dx = max(0, (bounds.width - contentSize.width) / 2)
      let dy = max(0, (bounds.height - contentSize.height) / 2)
      contentInset = UIEdgeInsets(top: dy, left: dx, bottom: dy, right: dx)
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { imageView }

    func scrollViewDidZoom(_ scrollView: UIScrollView) { center() }

    @objc private func doubleTapped(_ g: UITapGestureRecognizer) {
      if zoomScale > minimumZoomScale {
        setZoomScale(minimumZoomScale, animated: true)
        return
      }
      let natural = (imageView.image?.size.width ?? 0) / max(1, imageView.bounds.width)
      let scale = min(maximumZoomScale, max(doubleTapZoom, natural))
      let p = g.location(in: imageView)
      let w = bounds.width / scale
      let h = bounds.height / scale
      zoom(to: CGRect(x: p.x - w / 2, y: p.y - h / 2, width: w, height: h), animated: true)
    }
  }
#else
  /// Full-screen image: pinch or scroll to zoom, double-tap to reset, share.
  struct ImageViewer: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(AppModel.self) private var model
    let sessionId: String
    let ref: ImageRef
    @State private var scale: CGFloat = 1
    @State private var base: CGFloat = 1
    @State private var offset: CGSize = .zero
    @State private var baseOffset: CGSize = .zero
    @State private var data: Data?

    var body: some View {
      ZStack(alignment: .top) {
        Color.black.ignoresSafeArea()
        AuthImage(sessionId: sessionId, ref: ref, width: nil, contentMode: .fit)
          .scaleEffect(scale)
          .offset(offset)
          .gesture(
            MagnifyGesture()
              .onChanged { v in scale = max(1, min(8, base * v.magnification)) }
              .onEnded { _ in base = scale }
              .simultaneously(
                with: DragGesture()
                  .onChanged { v in
                    guard scale > 1 else { return }
                    offset = CGSize(
                      width: baseOffset.width + v.translation.width, height: baseOffset.height + v.translation.height)
                  }
                  .onEnded { _ in baseOffset = offset })
          )
          .onTapGesture(count: 2) {
            withAnimation(.snappy) {
              if scale > 1 {
                scale = 1
                offset = .zero
              } else {
                scale = 2.5
              }
              base = scale
              baseOffset = offset
            }
          }
          .padding(.top, 60)
          .accessibilityIdentifier("image-viewer-image")
        HStack {
          Button {
            dismiss()
          } label: {
            Image(systemName: "xmark").font(.headline).frame(width: 44, height: 44)
          }
          .buttonStyle(.graphite)
          .accessibilityLabel("Close")
          .accessibilityIdentifier("image-viewer-close")
          Spacer()
          if let data, let img = PlatformImage(data: data) {
            Button {
              NSPasteboard.general.clearContents()
              NSPasteboard.general.writeObjects([img])
            } label: {
              Image(systemName: "doc.on.doc").font(.headline).frame(width: 44, height: 44)
            }
            .buttonStyle(.graphite)
            .accessibilityLabel("Copy")
            .accessibilityIdentifier("image-viewer-copy")
            ShareLink(
              item: Image(platformImage: img), preview: SharePreview(ref.name ?? "Image", image: Image(platformImage: img))
            ) {
              Image(systemName: "square.and.arrow.up").font(.headline).frame(width: 44, height: 44)
            }
            .buttonStyle(.graphite)
          }
        }
        .padding()
      }
      .task {
        data = try? await model.images?.data(sessionId: sessionId, imageId: ref.id)
      }
      .axContainer("image-viewer")
    }
  }
#endif
