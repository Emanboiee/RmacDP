<picture>
  <source media="(prefers-color-scheme: dark)" srcset="Sources/Icons/RmacDPDark.png">
  <img alt="" width="96" src="Sources/Icons/RmacDPLight.png">
</picture>

# RmacDP

Run a second macOS user account in a window so macros run in the background while you use your main desktop normally. Self-contained for Apple silicon (macOS 13.5+) over local Screen Sharing (`127.0.0.1`).

## Setup

1. Download the latest DMG from [Releases](https://github.com/Emanboiee/RmacDP/releases), drag **RmacDP.app** to **Applications**, and open it.
2. Click **Grant Access** (Accessibility) — and **Input Monitoring** if shown — then relaunch if prompted.
3. Click **Quick Setup…** to create a Standard second account, enable Screen Sharing, apply Lite Desktop Mode, and optionally install automatic logout in one admin prompt (or set them up manually in System Settings).
4. Pick the account, enter its password, and click **Connect**.

## Key Features

- **Input Shield & Shortcuts:** Keeps second-account macro events off your main desktop. With **Settings → Forward system shortcuts** on, `⌘Tab`/`⌥Tab` and `F1–F12` (hold `Fn` in media-key mode) go to the focused viewer; `⌘Q` and `⌘⇧D` (Disconnect) stay local.
- **View Only / Take Control & Remote Cursor:** Toggle in the viewer titlebar to block your own mouse/keyboard while video stays live and forwarded macro input keeps running. A visible remote cursor shows where the second desktop's pointer is in View Only or when your mouse leaves the window (auto-hides while you control to avoid a double cursor).
- **Auto Low-RAM Hibernation:** Automatically pauses video and hibernates WebKit to free ~180–500 MB when unfocused (15 min), minimized (1 min), covered (30 s), or under memory pressure while macro input keeps running. Click the window or **Resume Video** to wake it.
- **Lite Desktop Mode (8 GB Macs):** Enable in **Settings → Memory & Lite Desktop** (then sign the second account out and back in) to cut ~700 MB–1 GB of background RAM/swap. Reversible anytime, or run via Terminal: `sudo bash optimize-second-account.sh --apply SHORT_NAME` (`--status` / `--restore`).
- **Encrypted Passwords:** Saved passwords use AES-256-GCM with a Keychain-backed key (`0600`), unlocked via Touch ID or your macOS password.
- **Safety Guards:** Auto-disconnects on critical memory pressure or built-in display deactivation, and auto-recovers once from WebKit crashes.

## 24/7 unattended sessions

- Keep **Prevent idle sleep while RmacDP is open** on (default).
- Turn **Log the account out when the viewer closes** **off** so the second account stays signed in.
- Leave auto-hibernation on to shed WebKit RAM while the relay keeps forwarding macro input.
- The built-in display guard stays active (dimming/locking is fine). If Apple's off-console logout ever triggers an `audiomxd` CPU spin or frozen display, **restart the Mac**.

## Optional: Automatic Logout

If you want RmacDP to sign the second account out on close:

1. Select the account in the launcher, click **Set Up Logout**, and approve the admin prompt.
2. Sign in to the second account, click **Check Permission**, and allow **System Events**.
3. Log out of the second account and return to RmacDP (**Logout Ready**).

<details>
<summary>Manual install & uninstall commands</summary>

```bash
# Manual install (replace SHORT_NAME)
bash build-logout-agent.sh
sudo bash install-logout-helper.sh --agent SHORT_NAME "$PWD/RmacDP Logout Agent.app"

# Uninstall
sudo rm -f /usr/local/libexec/rmacdp-logout /etc/sudoers.d/rmacdp-logout
sudo rm -rf /usr/local/libexec/rmacdp-logout-agent "/Library/Application Support/RmacDP"
sudo rm -f "/Users/SHORT_NAME/Library/LaunchAgents/local.rmacdp.logout-agent.plist"
```

</details>

## Build & Test

Requires Xcode Command Line Tools (`xcode-select --install`):

```bash
git clone https://github.com/Emanboiee/RmacDP.git && cd RmacDP
bash build-app.sh          # or --system-node for an offline build
open dist/RmacDP.app
bash Tests/check-offline.sh
```

## Notes & Limits

- **1 extra desktop** at a time.
- **Roblox:** macOS blocks launching `/Applications/Roblox.app` simultaneously on two user accounts.
- **Macros:** Natro Macro is Windows-only; use a macOS-compatible macro in the second desktop.
- **Stuck window after disconnect:** Hold **Option (`⌥`)** and drag the bottom edge, or log out/reboot to reset `WindowServer`.

Built on [noVNC-ARD](https://github.com/peetinc/noVNC-ARD) and Apple [Screen Sharing virtual displays](https://support.apple.com/guide/remote-desktop/apd4f46319e/mac).
