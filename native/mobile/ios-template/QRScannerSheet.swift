import AVFoundation
import SwiftUI

/// Native AVFoundation QR scanner sheet for 1-tap Dari server pairing (`dari://connect?url=...&name=...` or direct URL).
struct QRScannerSheet: View {
    let onScanned: (URL, String?) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var permission: AVAuthorizationStatus = AVCaptureDevice.authorizationStatus(for: .video)
    @State private var scanError: String?
    @State private var didScan = false

    var body: some View {
        ZStack {
            DariTheme.bg.ignoresSafeArea()

            switch permission {
            case .authorized:
                QRCameraPreview(onCode: handleRawCode)
                    .ignoresSafeArea()

                // Dark viewfinder overlay
                VStack {
                    HStack {
                        Spacer()
                        Button {
                            dismiss()
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundColor(DariTheme.ink)
                                .frame(width: 36, height: 36)
                                .background(.ultraThinMaterial)
                                .clipShape(Circle())
                        }
                    }
                    .padding(.horizontal, 20)
                    .padding(.top, 18)

                    Spacer()

                    RoundedRectangle(cornerRadius: 24, style: .continuous)
                        .stroke(DariTheme.amber, lineWidth: 2.5)
                        .frame(width: 240, height: 240)
                        .background(Color.clear)
                        .shadow(color: DariTheme.amber.opacity(0.25), radius: 18)

                    VStack(spacing: 8) {
                        Text("Scanner le QR code Dari")
                            .font(.headline)
                            .foregroundColor(DariTheme.ink)
                        Text("Ouvrez Dari sur votre ordinateur → Réglages · Accès")
                            .font(.caption)
                            .foregroundColor(DariTheme.muted)
                            .multilineTextAlignment(.center)
                        if let scanError {
                            Text(scanError)
                                .font(.caption.weight(.medium))
                                .foregroundColor(DariTheme.red)
                                .padding(.top, 4)
                        }
                    }
                    .padding(.horizontal, 24)
                    .padding(.vertical, 14)
                    .background(.ultraThinMaterial)
                    .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .padding(.top, 26)
                    .padding(.horizontal, 24)

                    Spacer()
                }

            case .notDetermined:
                VStack(spacing: 16) {
                    ProgressView().tint(DariTheme.amber)
                    Text("Autorisation appareil photo…")
                        .font(.subheadline)
                        .foregroundColor(DariTheme.muted)
                }
                .task {
                    let granted = await AVCaptureDevice.requestAccess(for: .video)
                    permission = granted ? .authorized : .denied
                }

            default:
                VStack(spacing: 18) {
                    Image(systemName: "camera.fill")
                        .font(.system(size: 38))
                        .foregroundColor(DariTheme.muted)
                    Text("Appareil photo non autorisé")
                        .font(.headline)
                        .foregroundColor(DariTheme.ink)
                    Text("Autorisez l'accès à l'appareil photo dans Réglages iOS pour scanner le QR code de votre serveur Dari.")
                        .font(.subheadline)
                        .foregroundColor(DariTheme.muted)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 28)

                    Button {
                        if let u = URL(string: UIApplication.openSettingsURLString) {
                            UIApplication.shared.open(u)
                        }
                    } label: {
                        Text("Ouvrir Réglages iOS")
                            .font(.subheadline.weight(.semibold))
                            .foregroundColor(DariTheme.bg)
                            .padding(.horizontal, 22)
                            .padding(.vertical, 12)
                            .background(DariTheme.ink)
                            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }

                    Button("Fermer") { dismiss() }
                        .font(.subheadline)
                        .foregroundColor(DariTheme.muted)
                        .padding(.top, 4)
                }
                .padding(24)
            }
        }
        .preferredColorScheme(.dark)
    }

    private func handleRawCode(_ raw: String) {
        guard !didScan else { return }
        if let parsed = DariServerStore.parsePairingPayload(raw) {
            didScan = true
            DariHaptic.notify(.success)
            onScanned(parsed.url, parsed.name)
            dismiss()
        } else {
            DariHaptic.notify(.warning)
            scanError = "QR code non reconnu comme serveur Dari."
        }
    }
}

private struct QRCameraPreview: UIViewControllerRepresentable {
    let onCode: (String) -> Void

    func makeUIViewController(context: Context) -> QRCameraViewController {
        QRCameraViewController(onCode: onCode)
    }

    func updateUIViewController(_ uiViewController: QRCameraViewController, context: Context) {}
}

private final class QRCameraViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    private let onCode: (String) -> Void
    private let session = AVCaptureSession()
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var isConfigured = false

    init(onCode: @escaping (String) -> Void) {
        self.onCode = onCode
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) {
        self.onCode = { _ in }
        super.init(coder: coder)
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 12.0 / 255.0, green: 12.0 / 255.0, blue: 13.0 / 255.0, alpha: 1.0)
        configureCamera()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        guard isConfigured, !session.isRunning else { return }
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.session.startRunning()
        }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        guard session.isRunning else { return }
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.session.stopRunning()
        }
    }

    private func configureCamera() {
        guard let device = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device),
              session.canAddInput(input)
        else { return }

        session.addInput(input)

        let output = AVCaptureMetadataOutput()
        guard session.canAddOutput(output) else { return }
        session.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: .main)
        if output.availableMetadataObjectTypes.contains(.qr) {
            output.metadataObjectTypes = [.qr]
        }

        let layer = AVCaptureVideoPreviewLayer(session: session)
        layer.videoGravity = .resizeAspectFill
        layer.frame = view.bounds
        view.layer.addSublayer(layer)
        previewLayer = layer
        isConfigured = true

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.session.startRunning()
        }
    }

    func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        guard let obj = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              obj.type == .qr,
              let raw = obj.stringValue,
              !raw.isEmpty
        else { return }
        onCode(raw)
    }
}
