<picture>
  <source media="(prefers-color-scheme: dark)" srcset="Sources/Icons/RmacDPDark.png">
  <img alt="" width="96" src="Sources/Icons/RmacDPLight.png">
</picture>

# RmacDP

Run a second macOS user account in a window on your Mac so your macro can run in the background while you use your main desktop normally.

RmacDP connects to Apple's built-in Screen Sharing over `127.0.0.1` using a bundled `noVNC-ARD` viewer, and uses an input shield to keep macro events from the second account off your main desktop.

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
bash build-logout-agent.sh
bash build-experimental.sh
open "RmacDP Experimental.app"
```
If you have a code-signing identity for RmacDP, save its exact Keychain name **before building** with `bash signing-identity.sh save "Your Certificate Name"`. Both builds will reuse it. Run `bash signing-identity.sh show` to check the setting or `bash signing-identity.sh clear` to go back to ad hoc signing. Consistent signing reduces repeat permission prompts. With ad hoc signing, macOS may ask again after a rebuild.

### 3. Grant Accessibility
1. Check the status pills at the top of the launcher (**Screen Sharing**, **Accessibility**, **Logout Helper** / **Set Up Logout**, and **Relaunch**).
2. Click **Grant Accessibility**, enable `RmacDP Experimental` in System Settings, then click **Relaunch**.
3. Once it says **Shield On**, choose the second account from the dropdown or type its short name. Enter its password, pick a resolution (default `1366x768`), and click **Connect**.

The input shield is always required before connecting so background macro inputs can't hijack your main cursor or keyboard.

## Using the viewer

With **Settings → Forward system shortcuts** enabled, click inside the viewer. RmacDP forwards combinations of Command, Option, Control and Shift using the physical keys on a US ANSI keyboard. Plain typing stays with the viewer’s text input. Quit (⌘Q) and Disconnect Viewers (⌘⇧D) stay local.

Hold **⌘** or **⌥** and tap **Tab** to cycle through remote apps. Add **Shift** to go backwards. Release the modifier to select an app. Use **Control-Tab** for tabs within apps that support it.

- **F1–F12** go to the focused viewer with shortcut forwarding enabled. Brightness, playback and volume stay local. If your top row controls those features, hold **Fn** while pressing a function key.
- **Connecting** shows the account and current step. Cancel stops the connection attempt. During sign-out, **Hide** returns to the launcher while RmacDP continues checking whether logout finished.
- **Always-on control:** You can click and type in the viewer window as soon as it connects.
- **Pause Video:** Stops video updates to save CPU/GPU while macro inputs keep running in the background. Pausing also switches the viewer to view-only so accidental clicks don't hit the remote screen; clicking **Resume Video** restores control.
- **Saved password:** Your second account's password is saved locally in `~/Library/Application Support/RmacDP Experimental/passwords.json` (`0600`, no Keychain popups). Viewing or unlocking the password field requires Touch ID or your macOS login password.
- **Disconnect Viewers** (`⌘⇧D`): Closes the viewers. With **Log the account out when the viewer closes** enabled, RmacDP requests a normal macOS logout and checks whether it finished. Unsaved work or a confirmation dialog can delay logout.

## Optional: Automatic logout helper

Use this if the shortcut alone doesn’t reliably sign the second account out. The helper can request a normal logout. It can’t force apps to quit.

1. Select the second account in the launcher. If you see **Logout Off**, click it to turn on automatic logout. Click **Set Up Logout** and approve the macOS administrator prompt. This installs a system helper and a background agent for that account.
2. Sign in directly to the second account. Click **Check Permission** and allow System Events. If you chose **Later**, click **Finish Setup** in the menu bar. If access was denied, choose **Open Automation** and enable System Events under **RmacDP Logout Agent**.
3. Save your work, log out of the second account and return to the launcher. **Logout Ready** means the agent last reported permission. **Check Logout** means it hasn’t been verified. **Allow Logout** means access was denied.
4. Use **Repair Setup** if files are missing. The viewer and agent have separate identities, so updating the viewer alone leaves the installed agent in place.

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

## Notes & current limits

- **1 additional desktop for now:** RmacDP currently supports 1 extra macOS desktop at a time.
- **Running Roblox on both accounts:** macOS's shared `/Applications/Roblox.app` blocks a second user from launching it at the same time. A separate copy in the second account also blocked simultaneous launches in testing.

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
