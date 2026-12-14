// Launched by native-viewer.mjs with a loopback port and synthetic frames.
import AppKit
import WebKit

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
if #available(macOS 14, *) { config.preferences.inactiveSchedulingPolicy = .none }
let view = WKWebView(frame: .zero, configuration: config)
let frames = try String(contentsOfFile: CommandLine.arguments[2], encoding: .utf8)
final class Probe: NSObject, WKNavigationDelegate {
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        webView.callAsyncJavaScript("""
            const {default: RFB} = await import('/noVNC/core/rfb.js');
            await import('/ard/ard-patch.js');
            const {default: Sock} = await import('/noVNC/core/websock.js');
            const {default: Decoder} = await import('/ard/decoders/zlib-thousands.js');
            const sock = new Sock(), decoder = new Decoder();
            sock._rQ = Uint8Array.from(atob(wire), c => c.charCodeAt(0));
            sock._rQlen = sock._rQ.length;
            return await new Promise((resolve, reject) => {
                const sizes = [];
                const canvas = document.createElement("canvas");
                canvas.width = 1920;
                canvas.height = 1080;
                const ctx = canvas.getContext("2d");
                const rfb = Object.assign(Object.create(RFB.prototype), {
                    _sock: sock, _rfbConnectionState: 'connected', _rfbAppleARD: true,
                    _ardEmbeddedViewer: true, _ardPendingMsgType: null,
                    _enabledContinuousUpdates: true, _messageResumeChannel: null,
                    _FBU: {rects:0,encoding:null}, _decoders: {1002:decoder},
                    _fail: error => reject(Error(error)),
                    _display: {
                        pending: () => false,
                        blitImage(x,y,w,h,data) {
                            const pixels = new Uint8ClampedArray(data.buffer,0,w*h*4);
                            ctx.putImageData(new ImageData(pixels,w,h),x,y);
                            const pixel = ctx.getImageData(w-1,h-1,1,1).data;
                            if (pixel[sizes.length%2] !== 255 || pixel[3] !== 255) throw Error('pixel mismatch');
                            sizes.push(w+'x'+h);
                        },
                        flip() {
                            if (sizes.length === 8) {
                                if (!decoder._zlib._native || sock.rQlen() !== 0) return reject(Error('native path or queue'));
                                decoder.dispose();
                                resolve(sizes.join(', '));
                            }
                        }
                    }
                });
                rfb._handleMessage();
            });
            """, arguments: ["wire":frames], in: nil, in: .page) { result in
            switch result {
            case .success(let value): print("Native WebKit frames:", value); exit(0)
            case .failure(let error): print(error as NSError); exit(1)
            }
        }
    }
}
let probe = Probe()
view.navigationDelegate = probe
view.load(URLRequest(url: URL(string: "http://127.0.0.1:\(CommandLine.arguments[1])/ard.css")!))
DispatchQueue.main.asyncAfter(deadline: .now()+25) { print("WebKit timed out"); exit(2) }
app.run()
