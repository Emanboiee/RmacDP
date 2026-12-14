// Offline capability probe. No live desktop, network connection or visible window.
// swift Tests/native-video-probe.swift
import AppKit
import WebKit
import VideoToolbox

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
print("VideoToolbox HEVC hardware:", VTIsHardwareDecodeSupported(kCMVideoCodecType_HEVC))
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
if #available(macOS 14, *) { config.preferences.inactiveSchedulingPolicy = .none }
let view = WKWebView(frame: .zero, configuration: config)
final class Probe: NSObject, WKNavigationDelegate {
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        webView.callAsyncJavaScript("""
            if (!globalThis.VideoDecoder) return "WebCodecs unavailable";
            const result = [];
            for (const codec of ["hev1.4.10.H153.BE.08", "hvc1.1.6.L93.B0"]) {
                const config = {codec, optimizeForLatency: true, hardwareAcceleration: "prefer-hardware"};
                result.push(codec + " supported=" + (await VideoDecoder.isConfigSupported(config)).supported);
            }
            return result.join(", ");
            """, arguments: [:], in: nil, in: .page) { result in
            switch result {
            case .success(let value): print(value); exit(0)
            case .failure(let error): print(error); exit(1)
            }
        }
    }
}
let probe = Probe()
view.navigationDelegate = probe
view.loadHTMLString("<!DOCTYPE html><title>Offline probe</title>", baseURL: URL(string: "https://localhost/"))
DispatchQueue.main.asyncAfter(deadline: .now() + 15) { exit(2) }
app.run()
