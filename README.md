# RmacDP

Run a second macOS desktop in a background window on the same Mac — built for macOS macro users who want to keep using their Mac normally while automation runs in an isolated account.

## Highlights

- **Isolated background desktop:** Uses Apple's built-in Screen Sharing over localhost (`127.0.0.1`) with bundled `noVNC-ARD` — no external VNC client needed.
- **Mandatory Macro Input Shield:** Blocks leaked HID/macro keystrokes and clicks from the secondary account from touching your main desktop, forwarding them directly into the remote session.
- **Pause Video:** Stops video decoding while keeping input forwarding active (and switches the viewer to Observe mode so accidental clicks don't interfere).
- **Auto-login with protected password storage:** Auto-saves the secondary account's password locally (`0600`) with Show/Hide and Lock controls gated by Touch ID / macOS login password.
- **Automatic Logout & Multi-Account Support:** Cleanly logs out the secondary account on disconnect, and supports running multiple isolated user accounts simultaneously.

## 5-Minute Quick Start

### Prerequisites
- macOS with **Node.js** installed (`brew install node`)
- Xcode Command Line Tools (`xcode-select --install`) if building from source

### 1. Create & Allow a Second macOS Account
1. Open **System Settings → Users & Groups** and create a dedicated **Standard** account (e.g. `macro`).
2. Open **System Settings → General → Sharing → Screen Sharing**, turn it **On**, and allow that account.
3. Make sure the new account is **logged out** before connecting (Apple menu → Log Out).

### 2. Build & Launch
```bash
git clone <repo-url>
cd RmacDP
bash build-experimental.sh
open "RmacDP Experimental.app"
```
*(Optional: set `RMACDP_SIGN_IDENTITY="Your Cert"` before running `build-experimental.sh` so rebuilds don't reset Accessibility permissions.)*

### 3. First-Run Setup (In-App Checklist)
- Check the status pills at the top of the launcher (**Screen Sharing**, **Accessibility**, **Logout Helper**).
- Click **Grant Accessibility** → enable `RmacDP Experimental` in System Settings → click **Relaunch** so the input shield activates (`Shield On`).
- Enter your secondary account's short name and password, then click **Connect**.

### 4. Multi-Account Roblox Tip
macOS's shared `/Applications/Roblox.app` refuses to run in two macOS users at once. To run 1 Roblox instance per user account, copy `Roblox.app` into each user's own `~/Applications/Roblox.app`.

---

## Detailed Reference

RmacDP forwards a localhost port to Apple's Screen Sharing service. macOS authenticates the user and creates or resumes the graphical session.

1. Create a dedicated Standard account in System Settings → Users & Groups.
2. In System Settings → General → Sharing, open Screen Sharing settings and
   allow that account. If Remote Management is already enabled, configure access
   there instead.
3. **Log that account out** before connecting (Apple menu → Log Out). If it is
   still logged in on this Mac, Screen Sharing attaches to that live session and
   moves the physical display onto it, which blacks out the local screen. RmacDP
   refuses to connect while the account has a live session.
4. Double-click **RmacDP Experimental.app** (or **RmacDP.app**) in Finder. Enter
   the second account's short name and click **Connect** (or press Return).
5. Open Roblox and your macOS automation inside that desktop.

Keep RmacDP open while viewing. The remote desktop is a standard Apple Screen
Sharing session, so the display it sees is whatever macOS gives that session.

Natro Macro requires Windows and AutoHotkey. The second macOS desktop needs
macOS-compatible automation.

## Launcher

- **Account short name** accepts a short name, remembers the last one, and lists
  recent accounts. **Connect** is enabled once a different account is named and
  the relay is ready. **Reconnect** reopens the last account.
- **Disconnect Viewers** closes every embedded viewer and its tunnel. Closing the
  last viewer window also logs the account out, so the next Connect starts a
  fresh session instead of attaching to a live one.
- **Prevent idle sleep while RmacDP is open** keeps the Mac from sleeping for
  inactivity. It applies to the launcher process even when its window is closed.
- **Minimize RmacDP after opening the viewer** minimizes the launcher; the viewer
  stays open. All three options are saved per macOS user.
- **Log the account out when the viewer closes** is on by default. Stable
  RmacDP logs another account out with
  `sudo -n /bin/launchctl bootout gui/<uid>` through the one-time rule in
  `/etc/sudoers.d/rmacdp`; without that rule the viewer still closes and the
  account stays signed in. Delete the file to revoke it. RmacDP Experimental
  uses the normal macOS logout request described below instead, and never
  bootstraps a session out.
- The status line shows the loopback address (`127.0.0.1:15900` unless that port
  is occupied) and the number of open viewer tunnels. A tunnel can open before
  sign-in completes.

### Experimental logout helper and agent

With **Log the account out when the viewer closes** enabled, closing a viewer,
choosing **Disconnect Viewers**, or quitting Experimental requests logout for
each eligible remote account. RmacDP first sends the logout shortcut to the
verified remote desktop. If delivery fails, it rechecks the target session
before attempting the System Events fallback described below.

**Zero open tunnels** means the viewer disconnected. macOS may still be
counting down a 60-second logout confirmation on the remote desktop. Allow
time for applications to close and check the launcher's final status before
reconnecting. Old `who` and console records can survive a completed logout.
If the launcher cannot verify the session, avoid forcing a fixed-size
connection or changing ownership of `/dev/console`.

There are two pieces:

1. A narrow root helper, `/usr/local/libexec/rmacdp-logout`, plus a sudoers rule
   that names only that helper.
2. A per-user LaunchAgent that runs RmacDP's `--logout-agent` inside the target
   account's Aqua session. It watches the root-owned request file and sends the
   System Events logout from that account's own GUI context.

Install from the account that administers the Mac (the account that runs
RmacDP), naming the account to log out and the verified Experimental app:

    sudo bash install-logout-helper.sh
    sudo bash install-logout-helper.sh --agent SHORT_NAME \
        "/Applications/RmacDP Experimental.app"

The first command installs the helper and `/etc/sudoers.d/rmacdp-logout`. The
second also installs:

- `/usr/local/libexec/rmacdp-logout-agent/RmacDP Experimental.app`, a separate
  root-owned signed bundle with the Automation permission description. Rebuilding
  the viewer leaves this copy unchanged. Replacing the agent may require renewed consent.
- `~/Library/LaunchAgents/local.rmacdp.logout-agent.plist` in the target
  account's home. The installer writes it as that account, so it is owned by
  that account. It is an Aqua-only agent that starts at the target account's
  next sign-in and does not keep restarting.

Requests are written under `/Library/Application Support/RmacDP`, which the
helper keeps root-owned; acknowledgements go in its `acks` subdirectory. The
acknowledgements directory is sticky, and the helper reads an acknowledgement
only when the target account owns the file. It accepts `NONCE:accepted` as
"the agent is present and still working" and keeps waiting; only `NONCE:ok` or
`NONCE:err:...` end the request. The wait is bounded at 28 seconds while the
agent is visible and 8 seconds when it is not, inside the agent's 30-second
request lifetime.

The helper refuses root, the account running RmacDP, and the account that owns
`/dev/console`. It also requires the target's GUI domain to report that account
as a `login`/`Aqua` session. Unknown evidence refuses. There is no bootout or
kill fallback.

Limitations:

- The LaunchAgent is not started in an already-running GUI session. The target
  account gets it at its next sign-in. The installer never bootstraps or
  kickstarts it.
- The target account must approve RmacDP Experimental in System Settings →
  Privacy & Security → Automation the first time it sends the logout.
- This is a request path, not a guarantee: if the agent is not running or macOS
  denies Automation, the account stays signed in and the helper reports why.
- `/Users/Shared/RmacDP` is no longer used. Old files there can be removed by
  their owner; the installer never changes ownership of `/Users/Shared`.

Remove the Experimental helper and agent with:

    sudo rm /usr/local/libexec/rmacdp-logout /etc/sudoers.d/rmacdp-logout
    sudo rm -rf /usr/local/libexec/rmacdp-logout-agent
    sudo rm ~SHORT_NAME/Library/LaunchAgents/local.rmacdp.logout-agent.plist

## Viewer controls

The viewer opens view-only (Observe mode).

- **Control remote** sends keyboard and mouse input to the desktop. **Release
  control** stops sending input.
- Input stops when the viewer window loses focus ("Input paused."). Returning
  focus does not restore control silently: press **Control remote** again.
- **Auto-click** appears while you control the desktop. Click it, then click a
  point on the remote desktop. RmacDP sends two left clicks per second through
  that viewer's RFB connection. **Stop Auto-click** or Escape (with the viewer
  focused) stops it. It also stops if the viewer disconnects, the canvas or
  desktop changes size, or a click fails.
- **Keep clicking in background** appears while auto-clicking. When it is
  enabled and the viewer loses focus, ordinary keyboard and mouse input is
  blocked but the selected clicks keep running. Unchecking it, or losing focus
  without it, stops the clicks. It never restores ordinary input on its own.
- The window subtitle shows the remote framebuffer size (W × H) reported by the
  drawing canvas. The embedded viewer requests that the ARD clipboard and
  screen-lock controls stay hidden.

The **RmacDP** menu's **Disconnect All Viewers** (Cmd Shift D) is handled by the
app: it disconnects every viewer and is not forwarded to the remote desktop.
**Quit RmacDP** is Cmd Q. The Edit menu's Cut/Copy/Paste/Select All act on normal
macOS text fields, such as the account field; while the viewer holds control,
keyboard input goes to the remote desktop.

## Display: Standard scaling vs resolution

The embedded viewer requests a Standard-quality virtual login
(`ardSessionType=virtual`, `ardQuality=adaptive`, `resize=scale`,
`ardControlMode=0`, `view_only=true`). It does not request a display size.

- In Standard quality, macOS decides the remote display's resolution and pixel
  scale. The viewer's `scale` setting only shrinks or enlarges the received
  picture to fit the window, like zooming a screenshot: it changes neither the
  remote resolution nor the sharpness of text inside the desktop.
- To change the real resolution or scaling, use **System Settings → Displays**
  inside the second desktop. The window subtitle updates when the framebuffer
  size changes.
- The viewer's settings panel also offers local scaling and quality presets.
  They change the picture in this window, not the remote display size.
- Resize-to-window (making the Mac's virtual display follow the viewer window)
  is a High Performance feature. The embedded viewer stays in Standard quality,
  which avoids the HEVC media stream.

## Auto-click in the background vs third-party automation

Background auto-click keeps only RmacDP's own selected clicks running while its
window is unfocused. It does not keep other apps awake.

A third-party automation app (for example Revolution) is separate: it injects
input with its own macOS APIs, and RmacDP neither drives nor pauses it.
RmacDP's background option applies only to its own selected clicks; it does not
change another app's focus or background rules. If Revolution runs inside the
remote desktop, the remote macOS session governs it; if it runs locally, this
Mac does. Whether it keeps working while a window is unfocused is that app's
decision, not RmacDP's.

## Memory pressure and the display guard

- **Memory pressure:** a high-pressure warning only updates the status line. On
  critical pressure, RmacDP disconnects all viewers (when any viewer, probe, or
  tunnel exists) and shows "Disconnected all viewers because memory pressure is
  critical." Nothing reconnects automatically. This is a whole-Mac signal, not a
  per-viewer RAM budget: other apps can trigger it, and the warning itself
  enforces nothing.
- **Display guard:** while RmacDP is the console session, it samples the
  built-in panel every 0.25 s. It arms only after seeing that panel active, and
  disconnects the viewers after two consecutive inactive or absent readings
  (about half a second). It ignores readings while off-console, treats an
  enumeration failure as unknown rather than inactive, and does not monitor at
  all when the session starts with no built-in panel (clamshell or a desktop
  Mac). It protects against macOS deactivating the built-in display, but it
  cannot re-activate the panel itself, does not watch external displays, and a
  short deactivation or a persistent enumeration failure may not trip it.

## Live acceptance checklist

Run this only with a test account and a remote desktop you can throw away.
`bash Tests/check-offline.sh` must pass first.

1. Launch RmacDP.app. Expect the launcher with the account field, disabled
   Connect, a loopback address, and the saved checkbox states.
2. Enter the second account and connect. Expect a viewer window and the macOS
   sign-in page. Abort if the status says Screen Sharing did not answer.
3. Sign in. Expect the remote desktop and a W × H subtitle. Abort if no frame
   arrives after the session connects.
4. View-only check: click and type in the viewer; the remote desktop must not
   react. Press Control remote; input must now work. Press Release control;
   input must stop.
5. Focus check: while controlling, click another app. Expect "Input paused."
   and no keystrokes reaching the remote desktop. Return focus; control must
   NOT resume until Control remote is pressed.
6. Auto-click: start it on a harmless point. Expect two clicks per second.
   Stop Auto-click, then start it again and press Escape; clicking must stop
   each time.
7. Background: start auto-click, enable Keep clicking in background, then
   focus another app. Expect background clicks to continue while ordinary
   input is blocked. Uncheck the option; clicking must stop. Refocus and press
   Control remote to resume.
8. Resolution: resize the viewer window. The picture scales but the subtitle
   and remote resolution must not change. Change resolution in the remote
   desktop's Displays settings. Auto-click must stop and ask for a new point.
9. Disconnect: use Disconnect Viewers, then reopen and use Cmd Shift D. All
   viewers must close and the remote desktop must not receive the shortcut.

Abort the live run and disconnect the viewers if any of these happen: ordinary
input reaches the remote desktop while paused or backgrounded; clicks continue
after Stop, Escape, opt-out, or disconnect; a remote mouse button stays held; the
viewer never draws a frame; the built-in display goes dark and the guard does not
disconnect within about a second; or the Mac becomes unresponsive. Do not try to
induce critical memory pressure on a working machine; if it happens, treat the
forced disconnect as the expected result and let the Mac recover.

## Rebuild and verification

To rebuild the app locally, run `bash build-app.sh` with Apple's Command Line
Tools installed. The embedded viewer uses Node.js from Homebrew's default Apple
Silicon or Intel location. It starts a loopback-only relay on demand and closes
it with the viewer window. The original command-line launcher is available as
`python3 rmacdp.py macro-user`.

`bash Tests/check-offline.sh` runs the offline gate: Swift typecheck, the
display-guard state-transition tests, JavaScript syntax for every source and
vendored file plus ard.html's inline module, the vendored noVNC-ARD tests, and
`Tests/*.test.mjs`. It launches no app and touches no network or system settings.

[Apple's virtual display documentation](https://support.apple.com/guide/remote-desktop/apd4f46319e/mac)

[noVNC-ARD project](https://github.com/peetinc/noVNC-ARD)
