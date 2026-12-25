<picture>
  <source media="(prefers-color-scheme: dark)" srcset="Sources/Icons/RmacDPDark.png">
  <img alt="" width="96" src="Sources/Icons/RmacDPLight.png">
</picture>

# RmacDP

Run a second macOS user account in a window on your Mac so your macro can run in the background while you use your main desktop normally.

RmacDP connects to Apple's built-in Screen Sharing over `127.0.0.1` using a bundled `noVNC-ARD` viewer, and uses an input shield to keep macro events from the second account off your main desktop.

## Setup

The new build runs on Apple silicon with macOS 13.5 or later. It includes Node.js and the noVNC viewer. The older v0.1.1 download still needs a separate Node.js install.

1. Make a **Standard** account in **System Settings → Users & Groups**. Log it out completely before connecting. Switching users leaves the desktop running.
2. Open **RmacDP**. The launcher shows the next setup step and checks again when you return from System Settings.
3. Choose **Grant Access** to enable Accessibility for RmacDP. If the launcher asks, relaunch it to start the input shield.
4. Choose **Open Sharing** to turn on **Screen Sharing** and allow the second account.
5. Select the second account, enter its password, and choose **Connect**. **Set Up Logout** is optional. You can turn automatic logout off in Settings.

macOS controls permission prompts. Setup never logs you out or installs the logout helper without confirmation. If you used the earlier build, quit it before starting this one. Finish any remote work first since quitting can log out the other account.

### Sign-in timing

After the first picture appears, hover over the launcher's connection status to see elapsed milliseconds from **Connect**. The same timing line appears in Console under subsystem `local.rmacdp.app`, category `viewer`. The milestones overlap, so read `picture` for the total. The gap from `pageLoad` to `connected` includes the viewer loading, any credential prompt and macOS session startup. No passwords, account names or desktop content appear in the timing line.

## Build from source

Install the Xcode Command Line Tools with `xcode-select --install`, then run:

```bash
git clone https://github.com/Emanboiee/RmacDP.git
cd RmacDP
bash build-app.sh
open "dist/RmacDP.app"
```

The first build downloads a pinned Node.js archive and verifies its SHA-256 checksum. For an offline build using your own Node.js, run `bash build-app.sh --system-node`. Running the offline tests also requires Node.js.

No paid Apple developer account is required. Builds use ad hoc signing by default. To reuse a local code-signing identity, run `bash signing-identity.sh save "Your Certificate Name"` before building. Both builds and the logout agent are signed with the hardened runtime and minimal entitlements (`com.apple.security.automation.apple-events` for logout, `com.apple.security.cs.allow-jit` for the viewer). Rebuilding after an upgrade can require re-approving Accessibility, and the first logout after enabling hardened runtime may ask once more for Automation permission on System Events.

## Using the viewer

RmacDP uses WebKit’s native decompressor for RGB555 (Thousands), 16-gray, halftone and standard zlib rectangles at any resolution. On systems without native deflate support the same formats use the JavaScript decoder.

For **1366×768** or another size, choose **Settings → Prefer 16-bit color at all resolutions** before connecting to request Thousands. The checkbox is locked while a viewer is open because the color mode is negotiated when the viewer loads. This can cause visible banding. The server chooses the actual encoding. Leaving this option off keeps the existing defaults, with Thousands for one fixed 1920×1080 desktop and Adaptive elsewhere. Adaptive MVS frames still use the MVS decoder.

With **Settings → Forward system shortcuts** enabled, click inside the viewer. RmacDP forwards combinations of Command, Option, Control and Shift using the physical keys on a US ANSI keyboard. Plain typing stays with the viewer’s text input. Quit (⌘Q) and Disconnect Viewers (⌘⇧D) stay local.

Hold **⌘** or **⌥** and tap **Tab** to cycle through remote apps. Add **Shift** to go backwards. Release the modifier to select an app. Use **Control-Tab** for tabs within apps that support it.

- **F1–F12** go to the focused viewer with shortcut forwarding enabled. Brightness, playback and volume stay local. If your top row controls those features, hold **Fn** while pressing a function key.
- **Connecting** shows the account and current step. Cancel stops the connection attempt. During sign-out, **Hide** returns to the launcher while RmacDP continues checking whether logout finished.
- **Always-on control:** You can click and type in the viewer window as soon as it connects.
- **View Only / Take Control:** Click **View Only** in the viewer titlebar to keep your own mouse, scrolling and keyboard from reaching the remote desktop while the picture stays live and forwarded macro input keeps running. Click **Take Control** to restore local input. The choice is remembered across connections.
- **Automatic Low-RAM hibernation:** By default, a viewer whose window is unfocused for 15 minutes (or minimized for 1 minute) auto-pauses video and hibernates WebKit to free ~180–500 MB of RAM while background macro input keeps running. A covered window pauses video immediately and escalates to hibernation after 30 seconds; high memory pressure hibernates live viewers with a 60-second dwell. Click the viewer window, un-minimize it, or click **Resume Video** on the placeholder to bring video back. Toggle idle hibernation under **Settings → Memory & Lite Desktop**.
- **Saved password:** Your second account's password is encrypted at rest with AES-256-GCM in `~/Library/Application Support/RmacDP Experimental/passwords.json`. The file key is derived from a random 32-byte master secret stored in your login Keychain (never in the file, so hardware UUID alone cannot decrypt it) and the file is written `0600` from creation. Older vaults and plaintext vaults are migrated automatically on first read. Viewing or unlocking the password field requires Touch ID or your macOS login password.
- **Disconnect Viewers** (`⌘⇧D`): Closes the viewers. With **Log the account out when the viewer closes** enabled, RmacDP requests a normal macOS logout and checks whether it finished. Unsaved work or a confirmation dialog can delay logout.

## Optional: Automatic logout helper

Use this if the shortcut alone doesn’t reliably sign the second account out. The helper can request a normal logout. It asks regular apps to quit gracefully and force-closes stubborn apps after a short wait so logout doesn’t stall.

1. Select the second account in the launcher. If you see **Logout Off**, click it to turn on automatic logout. Click **Set Up Logout** and approve the macOS administrator prompt. This installs a system helper and a background agent for that account.
2. Sign in directly to the second account. Click **Check Permission** and allow System Events. If you chose **Later**, click **Finish Setup** in the menu bar. If access was denied, choose **Open Automation** and enable System Events under **RmacDP Logout Agent**.
3. Save your work, log out of the second account and return to the launcher. **Logout Ready** means the agent last reported permission. **Check Logout** means it hasn’t been verified. **Allow Logout** means access was denied.
4. Use **Repair Setup** if files are missing or to install a newer logout agent. Updating the viewer alone leaves the installed agent in place. All configured accounts share the agent. If setup names an account that still has the old agent loaded, save its work, sign out of that account (switching users is insufficient), then retry setup. The new agent starts at the next sign-in. Check permission again if macOS asks.

For a manual install from the source folder, replace `SHORT_NAME` below with the second account’s short name and follow steps 2 and 3.

```bash
bash build-logout-agent.sh
sudo bash install-logout-helper.sh --agent SHORT_NAME "$PWD/RmacDP Logout Agent.app"
```

To uninstall the helper later (replace `SHORT_NAME` with the second account's short name):
```bash
sudo rm -f /usr/local/libexec/rmacdp-logout /etc/sudoers.d/rmacdp-logout
sudo rm -rf /usr/local/libexec/rmacdp-logout-agent "/Library/Application Support/RmacDP"
sudo rm -f "/Users/SHORT_NAME/Library/LaunchAgents/local.rmacdp.logout-agent.plist"
```

## Optional: Lite Desktop mode (reduce 2nd-account RAM)

On 8 GB Macs, a secondary macOS account boots 250+ background processes (Widgets, Siri, Apple Intelligence, iCloud, Photos, Spotlight, Continuity).

- **In RmacDP:** Select the second account on the **Connect** tab, open the **Settings** tab, and toggle **Lite Desktop Mode** under **Memory & Lite Desktop**. Approve the macOS administrator prompt, then sign the second account out and back in for the full ~700 MB–1 GB RAM/swap reduction. Uncheck it anytime to restore defaults.
- **From Terminal:** You can also run `optimize-second-account.sh` directly (works with SIP enabled, never touches your main account, 100% reversible):

```bash
sudo bash optimize-second-account.sh --apply SHORT_NAME
```

To check status or revert everything from Terminal:

```bash
bash optimize-second-account.sh --status SHORT_NAME
sudo bash optimize-second-account.sh --restore SHORT_NAME
```

## 24/7 unattended sessions

For long-running macro sessions:

- Leave **Prevent idle sleep while RmacDP is open** on (it is on by default) so the Mac does not sleep and drop the virtual displays.
- Turn **Log the account out when the viewer closes** **off** so RmacDP keeps every account signed in. Automatic logout stays opt-in via **Set Up Logout** / the logout helper.
- Let automatic hibernation shed WebKit RAM: idle, minimized, covered/occluded, and memory-warning paths pause video and free ~180–500 MB while the local relay keeps forwarding macro input. Bringing the window back resumes video.
- The built-in display guard stays active: if macOS deactivates your built-in panel while a viewer is open, RmacDP disconnects viewers without logging out to avoid blacking out the physical screen. Screen dimming or lock does not count as deactivation.
- If Apple's off-console logout path ever triggers an `audiomxd` CPU spin or a frozen display, **restart the Mac** rather than repeatedly forcing a logout.

## Notes & current limits

- **1 additional desktop for now:** RmacDP currently supports 1 extra macOS desktop at a time.
- **Running Roblox on both accounts:** macOS's shared `/Applications/Roblox.app` blocks a second user from launching it at the same time. A separate copy in the second account also blocked simultaneous launches in testing.

## Safety & troubleshooting

- **Built-in display guard:** RmacDP watches your Mac's built-in screen and automatically disconnects if macOS tries to deactivate it.
- **Memory pressure:** On a `.warning`, RmacDP hibernates open viewers (at most once per 60 seconds) to free WebKit RAM while macro input keeps running. If macOS hits critical memory pressure, RmacDP disconnects viewers automatically to keep your Mac responsive.
- **WebContent crash recovery:** One automatic WebKit rebuild per connection reattaches to the still-running local relay without requesting a new display resolution. A second crash soon after fails the viewer cleanly.
- **Stuck or weird window resizing after disconnect:** macOS's Screen Sharing virtual display teardown can occasionally desync `WindowServer`. Holding **Option (`⌥`)** while dragging a window's bottom edge pulls a stuck title bar down, and logging out/rebooting resets `WindowServer`.
- **Natro Macro note:** Natro Macro is Windows/AutoHotkey-only — use a macOS-compatible macro inside the second desktop.

## Development & tests

Run the full offline test suite (Swift typecheck, display guard, JS syntax, vendor tests, and unit tests):

```bash
bash Tests/check-offline.sh
```

### Video diagnostics

After building, run `node Tests/Benchmarks/native-viewer.mjs` to send synthetic frames through the packaged RFB parser, WebKit decompressor and canvas in a hidden window. It uses a temporary loopback relay and never signs into another account.

Run `swift Tests/native-video-probe.swift` to check hardware HEVC support and the WebKit codec configuration on this Mac. The embedded relay has no UDP media channels, so this probe does not enable High Performance mode. Adaptive quality uses MVS. The single fixed 1080p preset prefers RGB555 pixels compressed with zlib.

Run `node Tests/Benchmarks/native-inflate.mjs` to compare the viewer inflater with native zlib on synthetic desktop, gradient and noise frames at every fixed resolution in the launcher. It tests the Thousands format at each size without changing the viewer’s color defaults. The benchmark excludes network, interprocess transfer, pixel conversion and display costs. The viewer keeps a separate compression dictionary for each encoding across successive rectangles.

Built on [noVNC-ARD](https://github.com/peetinc/noVNC-ARD) and Apple's [Screen Sharing virtual display](https://support.apple.com/guide/remote-desktop/apd4f46319e/mac) support.
