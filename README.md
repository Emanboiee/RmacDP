# RmacDP

Run a second macOS user account in a window on your Mac so your macro can run in the background while you use your main desktop normally.

RmacDP connects to Apple's built-in Screen Sharing over `127.0.0.1` using a bundled `noVNC-ARD` viewer, and includes a HID input shield so macro keystrokes and clicks from the second account never leak onto your main desktop.

## What you need

- macOS with **Node.js** installed (`brew install node`)
- Xcode Command Line Tools (`xcode-select --install`) to build from source

## Setup

### 1. Make a second macOS user
1. Go to **System Settings → Users & Groups** and create a **Standard** account (for example `macro`).
2. Go to **System Settings → General → Sharing → Screen Sharing**, turn it on, and allow that account.
3. Make sure that account is **logged out** before connecting (Apple menu → Log Out). If it's already logged in on the main screen, macOS will hand over your physical display to it.

### 2. Build and open RmacDP
```bash
git clone https://github.com/Emanboiee/RmacDP.git
cd RmacDP
bash build-experimental.sh
open "RmacDP Experimental.app"
```
> Tip: If you have a local code-signing cert in Keychain, run `RMACDP_SIGN_IDENTITY="Your Cert" bash build-experimental.sh` so rebuilding doesn't reset Accessibility permissions.

### 3. Grant Accessibility
1. Check the status pills at the top of the launcher (**Screen Sharing**, **Accessibility**, **Logout Helper**).
2. Click **Grant Accessibility**, enable `RmacDP Experimental` in System Settings, then click **Relaunch**.
3. Once it says **Shield On**, type the second account's short name and password, pick a resolution (default `1366x768`), and click **Connect**.

The input shield is always required before connecting so background macro inputs can't hijack your main cursor or keyboard.

## Using the viewer

- **Always-on control:** You can click and type in the viewer window as soon as it connects.
- **Pause Video:** Stops video updates to save CPU/GPU while macro inputs keep running in the background. Pausing also switches the viewer to view-only so accidental clicks don't hit the remote screen; clicking **Resume Video** restores control.
- **Saved password:** Your second account's password is saved locally in `~/Library/Application Support/RmacDP Experimental/passwords.json` (`0600`, no Keychain popups). Viewing or unlocking the password field requires Touch ID or your macOS login password.
- **Disconnect Viewers** (`⌘⇧D`): Closes open viewers and logs the second account out cleanly.

## Optional: Automatic logout helper

By default, RmacDP sends a macOS logout shortcut when you disconnect. If you also want the fallback logout helper (so accounts log out cleanly even if an app swallows the shortcut):

```bash
sudo bash install-logout-helper.sh
sudo bash install-logout-helper.sh --agent SHORT_NAME "/path/to/RmacDP Experimental.app"
```

Replace `SHORT_NAME` with your second account's short name. The first time it triggers, approve the Automation prompt inside the second account.

To uninstall the helper later:
```bash
sudo rm -f /usr/local/libexec/rmacdp-logout /etc/sudoers.d/rmacdp-logout
sudo rm -rf /usr/local/libexec/rmacdp-logout-agent
sudo rm -f ~SHORT_NAME/Library/LaunchAgents/local.rmacdp.logout-agent.plist
```

## Running multiple Roblox accounts

You can connect to more than one macOS user at the same time from the same RmacDP window (each user gets its own viewer and isolated input routing).

Because macOS's shared `/Applications/Roblox.app` blocks a second user from launching it at the same time, copy `Roblox.app` into each user's own `~/Applications/Roblox.app` folder.

## Safety & troubleshooting

- **Built-in display guard:** RmacDP watches your Mac's built-in screen and automatically disconnects if macOS tries to deactivate it.
- **Memory pressure:** If macOS hits critical memory pressure, RmacDP disconnects viewers automatically to keep your Mac responsive.
- **Stuck or weird window resizing after disconnect:** macOS's Screen Sharing virtual display teardown can occasionally desync `WindowServer`. Holding **Option (`⌥`)** while dragging a window's bottom edge pulls a stuck title bar down, and logging out/rebooting resets `WindowServer`.
- **Natro Macro note:** Natro Macro is Windows/AutoHotkey-only — use a macOS-compatible macro inside the second desktop.

## Development & tests

Run the full offline test suite (Swift typecheck, display guard, JS syntax, vendor tests, and unit tests):

```bash
bash Tests/check-offline.sh
```

Built on [noVNC-ARD](https://github.com/peetinc/noVNC-ARD) and Apple's [Screen Sharing virtual display](https://support.apple.com/guide/remote-desktop/apd4f46319e/mac) support.
