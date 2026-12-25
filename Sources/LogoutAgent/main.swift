import AppKit
import Carbon
import Darwin

// This agent is independent of the viewer: it never opens or launches it.

// BEGIN logout-atomic-writer
/// Publishes exact bytes to `destination` via an exclusive temp file, fsync,
/// and rename. O_NOFOLLOW | O_EXCL prevents following a symlink planted in a
/// sticky directory; the temp file is always unlinked on any error.
@discardableResult
func publishAtomicFile(_ bytes: [UInt8], to destination: String,
                       temporary: String, permissions: mode_t = 0o644) -> Bool {
    let descriptor = open(temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, permissions)
    guard descriptor >= 0 else {
        NSLog("RmacDP publish: cannot create %@ (errno %d)", temporary, errno)
        return false
    }
    defer { close(descriptor) }
    var offset = 0
    while offset < bytes.count {
        let written = bytes.withUnsafeBytes { raw in
            Darwin.write(descriptor, raw.baseAddress!.advanced(by: offset), bytes.count - offset)
        }
        guard written > 0 else {
            unlink(temporary)
            NSLog("RmacDP publish: short write (errno %d)", errno)
            return false
        }
        offset += written
    }
    guard fsync(descriptor) == 0 else {
        unlink(temporary)
        NSLog("RmacDP publish: fsync failed (errno %d)", errno)
        return false
    }
    guard rename(temporary, destination) == 0 else {
        unlink(temporary)
        NSLog("RmacDP publish: cannot publish %@ (errno %d)", destination, errno)
        return false
    }
    return true
}
// END logout-atomic-writer

// MARK: - Automation readiness

/// Whether this agent may control System Events. The raw value is exactly the
/// content of the readiness file.
enum AutomationReadiness: String {
    case ready
    case denied
    case unknown
}

/// Publishes the Automation readiness of this account.
///
/// The check never prompts: an undecided permission reports `unknown` instead
/// of showing a dialog. The report is a user-owned file in the sticky
/// acknowledgement directory created by the installer, so the app can tell
/// "not allowed yet" from "agent not installed" without asking for a password.
enum ReadinessReporter {
    static let directory = "/Library/Application Support/RmacDP/acks"
    private static let loginwindowBundleID = "com.apple.loginwindow"
    private static let systemEventsBundleID = "com.apple.systemevents"

    static func path(for uid: uid_t = getuid()) -> String {
        "\(directory)/readiness-\(uid)"
    }

    /// Nonprompting Automation check against loginwindow (primary fast logout
    /// target, always running in Aqua) and System Events (fallback).
    static func current() -> AutomationReadiness {
        func probe(_ targetBundleID: String) -> OSStatus {
            var address = AEAddressDesc()
            let bundleID = Array(targetBundleID.utf8)
            let created = bundleID.withUnsafeBytes { bytes in
                AECreateDesc(DescType(typeApplicationBundleID), bytes.baseAddress,
                             bytes.count, &address)
            }
            guard created == noErr else { return OSStatus(created) }
            defer { AEDisposeDesc(&address) }
            return AEDeterminePermissionToAutomateTarget(
                &address, AEEventClass(typeWildCard), AEEventID(typeWildCard), false)
        }
        let lw = probe(loginwindowBundleID)
        if lw == noErr { return .ready }
        let se = probe(systemEventsBundleID)
        if se == noErr { return .ready }
        if se == OSStatus(errAEEventNotPermitted)
            || (lw == OSStatus(errAEEventNotPermitted) && se == OSStatus(procNotFound)) {
            return .denied
        }
        return .unknown
    }

    /// Writes exactly the readiness word. A private temp file plus rename keeps
    /// readers from seeing a partial file; the sticky directory stops another
    /// account's file from being replaced.
    @discardableResult
    static func publish(_ readiness: AutomationReadiness,
                        for uid: uid_t = getuid()) -> Bool {
        let destination = path(for: uid)
        let temporary = "\(directory)/.readiness-\(uid)-\(getpid())-\(UInt32.random(in: 0...UInt32.max))"
        return publishAtomicFile(Array(readiness.rawValue.utf8), to: destination, temporary: temporary)
    }
}

// MARK: - Consent

enum SetupInvitation {
    static func showRetry(currentInstall: Bool, onConsole: Bool, loginDone: Bool,
                          readiness: AutomationReadiness) -> Bool {
        currentInstall && onConsole && loginDone && readiness != .ready
    }

    static func shouldOffer(installation: String?, seen: String?, onConsole: Bool,
                            loginDone: Bool, readiness: AutomationReadiness) -> Bool {
        guard let installation, !installation.isEmpty, installation != seen else { return false }
        return showRetry(currentInstall: true, onConsole: onConsole, loginDone: loginDone, readiness: readiness)
    }

    static func installationID() -> String? {
        let path = "/Library/Application Support/RmacDP/installed-\(getuid())"
        var info = stat()
        guard lstat(path, &info) == 0, info.st_uid == 0,
              info.st_mode & S_IFMT == S_IFREG, info.st_mode & 0o022 == 0 else { return nil }
        return "\(info.st_ino)-\(info.st_mtimespec.tv_sec)-\(info.st_mtimespec.tv_nsec)"
    }
}

// Double-clicking the agent can request consent, but never triggers logout.
final class ConsentDelegate: NSObject, NSApplicationDelegate {
    private let invitationKey = "lastLogoutSetupInvitation"
    private var showing = false

    private let installation = SetupInvitation.installationID()
    private var nextCheck = Date().addingTimeInterval(4)
    private var retryItem: NSStatusItem?
    var onReadinessPublished: ((AutomationReadiness) -> Void)?

    private func setRetryVisible(_ visible: Bool) {
        if !visible, let item = retryItem {
            NSStatusBar.system.removeStatusItem(item)
            retryItem = nil
        } else if visible && retryItem == nil {
            let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
            item.button?.title = "Finish Setup"
            item.button?.toolTip = "Check RmacDP logout permission"
            item.button?.setAccessibilityLabel("Finish RmacDP logout setup")
            item.button?.target = self
            item.button?.action = #selector(checkPermission)
            retryItem = item
        }
    }

    func offerSetup(readiness: AutomationReadiness) {
        guard !showing, Date() >= nextCheck, let installation else { return }
        nextCheck = Date().addingTimeInterval(10)
        let seen = UserDefaults.standard.string(forKey: invitationKey)
        guard SetupInvitation.installationID() == installation else {
            setRetryVisible(false)
            nextCheck = .distantFuture
            return
        }
        let session = CGSessionCopyCurrentDictionary() as? [String: Any]
        let onConsole = session?[kCGSessionOnConsoleKey as String] as? Bool == true
        let loginDone = session?[kCGSessionLoginDoneKey as String] as? Bool == true
        setRetryVisible(SetupInvitation.showRetry(currentInstall: true, onConsole: onConsole,
                                                 loginDone: loginDone, readiness: readiness))
        guard onConsole && loginDone && seen != installation else { return }
        guard SetupInvitation.shouldOffer(installation: installation, seen: seen,
            onConsole: onConsole, loginDone: loginDone, readiness: readiness) else {
            if readiness == .ready { UserDefaults.standard.set(installation, forKey: invitationKey) }
            return
        }
        showing = true
        let alert = NSAlert()
        alert.messageText = "Finish RmacDP logout setup for \(NSUserName())"
        alert.informativeText = "RmacDP uses System Events to log out this account when you disconnect. Checking permission won’t log you out." +
            (readiness == .denied ? "\n\nEnable System Events for RmacDP Logout Agent in System Settings → Privacy & Security → Automation, then check again." : "")
        alert.addButton(withTitle: "Check Permission")
        alert.addButton(withTitle: "Later")
        alert.informativeText += "\n\nYou can come back using Finish Setup in the menu bar."
        NSApp.activate(ignoringOtherApps: true)
        let response = alert.runModal()
        showing = false
        UserDefaults.standard.set(installation, forKey: invitationKey)
        if response == .alertFirstButtonReturn { checkPermission() }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        checkPermission()
        return false
    }

    @objc func checkPermission() {
        guard !showing, let session = CGSessionCopyCurrentDictionary() as? [String: Any],
              session[kCGSessionOnConsoleKey as String] as? Bool == true,
              session[kCGSessionLoginDoneKey as String] as? Bool == true else { return }
        showing = true
        defer { showing = false }
        NSApp.activate(ignoringOtherApps: true)
        var error: NSDictionary?
        let probe = NSAppleScript(source: "tell application \"System Events\" to count processes")
        let allowed = probe?.executeAndReturnError(&error) != nil
        let readiness: AutomationReadiness
        if allowed {
            readiness = .ready
            // System Events auto-exits shortly after an AppleScript probe, so
            // subsequent non-prompting checks see procNotFound (.unknown).
            // Record the installation+OS proof right away so refreshReadiness()
            // does not clobber a freshly verified .ready back to .unknown.
            if let currentInstall = SetupInvitation.installationID() {
                let fingerprint = "\(currentInstall)|\(ProcessInfo.processInfo.operatingSystemVersionString)"
                UserDefaults.standard.set(fingerprint, forKey: "provenLogoutInstallation")
            }
        } else if (error?[NSAppleScript.errorNumber] as? Int) == -1743 {
            readiness = .denied
            UserDefaults.standard.removeObject(forKey: "provenLogoutInstallation")
        } else {
            readiness = .unknown
        }
        let reported = ReadinessReporter.publish(readiness)
        if reported {
            onReadinessPublished?(readiness)
        }
        if allowed && reported { setRetryVisible(false) }
        let alert = NSAlert()
        alert.messageText = allowed ? "Logout permission is ready" : "Logout permission is missing"
        alert.informativeText = allowed ? "Save your work, then log out of this account from the Apple menu. Return to your main account to connect." :
            "In System Settings → Privacy & Security → Automation, allow RmacDP Logout Agent to control System Events."
        if allowed && !reported {
            alert.messageText = "Permission granted, but setup couldn’t save the result"
            alert.informativeText = "Return to the launcher and choose Repair Setup for this account."
        }
        if readiness == .denied {
            alert.addButton(withTitle: "Open Automation")
            alert.addButton(withTitle: "Later")
        }
        if alert.runModal() == .alertFirstButtonReturn, readiness == .denied,
           let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation") {
            NSWorkspace.shared.open(url)
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let consent = ConsentDelegate()
app.delegate = consent
guard CommandLine.arguments.dropFirst().first == "--logout-agent" else {
    consent.checkPermission()
    exit(0)
}

// Runs inside the secondary macOS user's Aqua session. Watches for a
// root-owned logout request written by /usr/local/libexec/rmacdp-logout
// and issues System Events "log out" from this user's own GUI context.
final class RemoteLogoutAgent {
    private let uid = getuid()
    private let requestPath: String
    private let ackPath: String
    private let provenKey = "provenLogoutInstallation"
    private var lastNonce: String?
    private var handlingRequest = false
    private(set) var lastReadiness: AutomationReadiness?
    private var lastReadinessCheck = Date.distantPast
    private let readinessInterval: TimeInterval = 10

    init() {
        requestPath = "/Library/Application Support/RmacDP/logout-request-\(uid)"
        ackPath = "/Library/Application Support/RmacDP/acks/logout-ack-\(uid)"
    }

    private var isOffConsole: Bool {
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
        return (session["kCGSSessionOnConsoleKey"] as? Bool) == false
    }

    private func currentInstallationID() -> String? {
        let path = "/Library/Application Support/RmacDP/installed-\(uid)"
        var info = stat()
        guard lstat(path, &info) == 0, info.st_uid == 0,
              info.st_mode & S_IFMT == S_IFREG, info.st_mode & 0o022 == 0 else { return nil }
        return "\(info.st_ino)-\(info.st_mtimespec.tv_sec)-\(info.st_mtimespec.tv_nsec)"
    }

    /// A macOS update invalidates a proof collected on the old system, so the
    /// marker identity is bound to the running OS version.
    private var provenFingerprint: String? {
        guard let currentInstall = currentInstallationID() else { return nil }
        return "\(currentInstall)|\(ProcessInfo.processInfo.operatingSystemVersionString)"
    }

    /// Updates the cached readiness immediately after ConsentDelegate verifies
    /// permission so the 10-second poll does not overwrite it back to unknown.
    func syncVerifiedReadiness(_ readiness: AutomationReadiness) {
        lastReadiness = readiness
        lastReadinessCheck = Date()
    }

    /// Rechecks Automation permission without prompting. The value is written
    /// only when it changes, so granting access in System Settings while this
    /// agent runs is reflected without churn.
    func refreshReadiness(force: Bool = false) {
        let now = Date()
        guard force || now.timeIntervalSince(lastReadinessCheck) >= readinessInterval else { return }
        lastReadinessCheck = now
        var readiness = ReadinessReporter.current()
        if readiness == .unknown,
           let proven = provenFingerprint,
           UserDefaults.standard.string(forKey: provenKey) == proven {
            readiness = .ready
        }
        guard readiness != lastReadiness else { return }
        if ReadinessReporter.publish(readiness) {
            lastReadiness = readiness
        }
    }

    @discardableResult
    private func writeAck(_ text: String) -> Bool {
        let temporary = "\(ackPath).\(getpid())-\(UInt32.random(in: 0...UInt32.max)).tmp"
        return publishAtomicFile(Array((text + "\n").utf8), to: ackPath, temporary: temporary)
    }

    func poll() {
        // App termination below runs a nested run loop, which can fire the
        // timer and directory watcher again. Never re-enter a request in flight.
        guard !handlingRequest else { return }
        handlingRequest = true
        defer { handlingRequest = false }
        guard uid != 0 else { return }
        refreshReadiness()
        var st = stat()
        guard lstat(requestPath, &st) == 0,
              (st.st_mode & S_IFMT) == S_IFREG,
              st.st_uid == 0 else { return }
        guard let raw = try? String(contentsOfFile: requestPath, encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines) else { return }
        let parts = raw.split(separator: ":", maxSplits: 1)
        guard parts.count == 2,
              let epoch = TimeInterval(parts[1]) else { return }
        let nonce = String(parts[0])
        guard nonce != lastNonce else { return }
        let age = Date().timeIntervalSince1970 - epoch
        guard age <= 30, age >= 0 else { return }

        guard isOffConsole else {
            writeAck("\(nonce):err:Refused: this session is on the physical display.")
            return
        }

        guard writeAck("\(nonce):accepted") else { return }
        // Only remember the nonce after the progress ack succeeds, or a
        // transient write failure would drop the request permanently.
        lastNonce = nonce
        // Never act on a request withdrawn or replaced during acknowledgement.
        guard isOffConsole,
              let current = try? String(contentsOfFile: requestPath, encoding: .utf8),
              current.trimmingCharacters(in: .whitespacesAndNewlines) == raw else {
            writeAck("\(nonce):err:Session or request changed before logout.")
            return
        }
        if let before = onBeforeLogout {
            before()
            guard isOffConsole else {
                writeAck("\(nonce):err:Refused: session moved to the physical display.")
                return
            }
            // The preparation can take seconds. Re-check the request and its
            // lifetime before sending logout, and leave the session alone if
            // the helper withdrew it or the request aged out.
            var currentStat = stat()
            guard lstat(requestPath, &currentStat) == 0,
                  (currentStat.st_mode & S_IFMT) == S_IFREG,
                  currentStat.st_uid == 0,
                  let currentRequest = try? String(contentsOfFile: requestPath, encoding: .utf8),
                  currentRequest.trimmingCharacters(in: .whitespacesAndNewlines) == raw else {
                writeAck("\(nonce):err:Session or request changed during logout preparation.")
                return
            }
            let currentAge = Date().timeIntervalSince1970 - epoch
            guard currentAge <= 30, currentAge >= 0 else {
                writeAck("\(nonce):err:Logout request expired before logout could complete.")
                return
            }
        }
        var errorDict: NSDictionary?
        let script = preparedLogoutScript ?? Self.makeLogoutScript()
        if script?.executeAndReturnError(&errorDict) != nil {
            if let proven = provenFingerprint {
                UserDefaults.standard.set(proven, forKey: provenKey)
            }
            ReadinessReporter.publish(.ready)
            lastReadiness = .ready
            writeAck("\(nonce):ok")
        } else {
            // A failed logout must clear any old proof immediately instead of
            // reporting readiness that no longer holds.
            UserDefaults.standard.removeObject(forKey: provenKey)
            let msg = (errorDict?[NSAppleScript.errorMessage] as? String)
                ?? "System Events denied the logout request."
            writeAck("\(nonce):err:\(msg)")
        }
    }

    var onBeforeLogout: (() -> Void)?
    var preparedLogoutScript: NSAppleScript?

    static func makeLogoutScript() -> NSAppleScript? {
        // Try kAEReallyLogOut first (same normal graceful logout as ⌥⇧⌘Q,
        // without the 60-second confirmation dialog). Fall back to System
        // Events if loginwindow Automation is not authorized.
        NSAppleScript(source: """
            with timeout of 25 seconds
                try
                    tell application "loginwindow" to «event aevtrlgo»
                on error
                    tell application "System Events" to log out
                end try
            end timeout
            """)
    }
}

let agent = RemoteLogoutAgent()

/// Closes regular user apps and third-party accessory apps (e.g. RobloxMenuBar,
/// menu-bar macro helpers under /Applications or /Users) in this off-console
/// session before kAEReallyLogOut so stubborn apps cannot block or abort macOS
/// logout. Runs sequentially before loginwindow logout so WindowServer teardown
/// never races.
func terminateUserAppsBeforeLogout() {
    let myPID = getpid()
    let protectedBundles: Set<String> = [
        "com.apple.finder",
        "com.apple.dock",
        "com.apple.loginwindow",
        "com.apple.systemuiserver",
    ]
    let userAccessoryPrefixes = ["/Applications/", "/Users/"]
    let targets = NSWorkspace.shared.runningApplications.filter { app in
        guard app.processIdentifier != myPID, !app.isTerminated else { return false }
        let bundleID = app.bundleIdentifier?.lowercased() ?? ""
        if protectedBundles.contains(bundleID) || bundleID.hasPrefix("local.rmacdp.") {
            return false
        }
        if app.activationPolicy == .regular { return true }
        if app.activationPolicy == .accessory,
           let execPath = app.executableURL?.path,
           userAccessoryPrefixes.contains(where: { execPath.hasPrefix($0) }) {
            return true
        }
        return false
    }
    guard !targets.isEmpty else { return }

    // Step 1: Ask every regular app to quit gracefully (up to 1.5s).
    // Together with the forced wait and SIGKILL settle below (2.5s total),
    // this stays inside rmacdp-logout's 28s acknowledgement window with the
    // 25s AppleScript timeout in makeLogoutScript().
    for app in targets {
        _ = app.terminate()
    }
    let gracefulDeadline = Date().addingTimeInterval(1.5)
    while Date() < gracefulDeadline, targets.contains(where: { !$0.isTerminated }) {
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.1))
    }

    // Step 2: Force-terminate any stubborn app that ignored quit (up to 0.5s).
    let stubborn = targets.filter { !$0.isTerminated }
    guard !stubborn.isEmpty else { return }
    for app in stubborn {
        _ = app.forceTerminate()
    }
    let forceDeadline = Date().addingTimeInterval(0.5)
    while Date() < forceDeadline, stubborn.contains(where: { !$0.isTerminated }) {
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.1))
    }
    // Brief settle so WindowServer cleans up force-closed surfaces before kAEReallyLogOut.
    Thread.sleep(forTimeInterval: 0.25)

    // Step 3: Apps blocked on a sheet (e.g. Terminal, Roblox) may ignore
    // SIGTERM and forceTerminate. Batch-verify the surviving PIDs before
    // escalating to SIGKILL so a recycled PID, another uid, or a core session
    // process is never killed. Do NOT use LiteDesktopReclaimer.isProtectedProcess
    // here — that list intentionally spares user apps and Terminal.
    let protectedLogoutExecutables: Set<String> = [
        "Finder", "Dock", "loginwindow", "SystemUIServer",
        "ScreensharingAgent", "SSMenuAgent", "RmacDP Logout Agent", "WindowServer",
    ]
    let remaining = stubborn.filter { !$0.isTerminated }
    guard !remaining.isEmpty else { return }
    let identities = LiteDesktopReclaimer.processIdentities(pids: remaining.map(\.processIdentifier))
    for app in remaining {
        let pid = app.processIdentifier
        let bundleID = app.bundleIdentifier?.lowercased() ?? ""
        guard pid != myPID,
              let identity = identities[pid],
              identity.uid == getuid(),
              (app.executableURL?.path == nil || app.executableURL?.path == identity.path),
              !protectedLogoutExecutables.contains(identity.executable),
              !protectedBundles.contains(bundleID) else { continue }
        _ = Darwin.kill(pid, SIGKILL)
    }
    let killDeadline = Date().addingTimeInterval(0.25)
    while Date() < killDeadline, remaining.contains(where: { !$0.isTerminated }) {
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
    }
    // Give SkyLight a brief settle after SIGKILL so dead CGSConnections detach
    // before loginwindow starts sessionDeallocateCallback / PKGSpaceDestroy.
    Thread.sleep(forTimeInterval: 0.35)
}

// BEGIN lite-desktop-reclaimer
/// Reclaims RAM from idle, non-KeepAlive consumer macOS daemons and widget
/// extensions inside an off-console secondary session when Lite Desktop Mode
/// is enabled (`/Library/Application Support/RmacDP/lite-desktop-<uid>`).
///
/// macOS 26+ with SIP enabled resets `/System/Library/LaunchAgents` disabled
/// overrides on sign-in, so this agent runs inside the secondary user's own
/// session, sets per-user `pluginkit -e ignore` for widget/wallpaper plugins,
/// and sends clean SIGTERM to strictly allowlisted non-essential bloat with an
/// anti-respawn circuit breaker so nothing ever enters a respawn loop.
final class LiteDesktopReclaimer {
    static let supportDirectory = "/Library/Application Support/RmacDP"

    static let ignoredPlugins: [String] = [
        "com.apple.calendar.CalendarIntentsExtension",
        "com.apple.iCal.CalendarWidgetExtension",
        "com.apple.clock.WorldClockWidget",
        "com.apple.findmy.FindMyWidgetItems",
        "com.apple.findmy.FindMyWidgetPeople",
        "com.apple.Home.HomeEnergyWidgets",
        "com.apple.Home.HomeWidget.Interactive",
        "com.apple.journal.widgets",
        "com.apple.journal.widgets.secure",
        "com.apple.MobileSMS.MessagesActionExtension",
        "com.apple.Notes.WidgetExtension",
        "com.apple.Photos.PhotosReliveWidget",
        "com.apple.podcasts.widget",
        "com.apple.reminders.WidgetExtension",
        "com.apple.shortcuts.ShortcutsWidget",
        "com.apple.stocks.widget",
        "com.apple.tips.Widget",
        "com.apple.VoiceMemos.RecordWidget",
        "com.apple.VoiceMemos.VoiceMemosSettingsWidget",
        "com.apple.weather.WeatherIntents",
        "com.apple.weather.widget",
        "com.apple.Batteries.BatteriesAvocadoWidgetExtension",
        "com.apple.PeopleViewService.PeopleWidget-macOS",
        "com.apple.ScreenTimeWidgetApplication.ScreenTimeWidgetExtension",
        "com.apple.ScreenTimeWidgetApplication.ScreenTimeWidgetIntentsExtension",
        "com.apple.lighthouse.BiomeSELFIngestor",
        "com.apple.siri.GMSSELFIngestor",
        "com.apple.lighthouse.IFTelemetrySELFIngestor",
        "com.apple.lighthouse.IFTranscriptSELFIngestor",
        "com.apple.wallpaper.extension.aerials",
        "com.apple.speech.MacinTalkFramework.MacinTalkAUSP",
        "com.apple.speech.MacinTalkFramework.WardaSynthesizer",
        "com.apple.mobiletimer-framework.MobileTimerIntents",
        "com.apple.Safari.SafariLinkExtension",
        "com.apple.Safari.SafariWidgetExtension",
        "com.apple.ax.KonaTTSSupport.KonaSynthesizer",
        "com.apple.ax.MauiTTSSupport.MauiAUSP",
        "com.apple.texttospeech.SiriAUSP",
    ]

    static let protectedExecutables: Set<String> = [
        "AirPlayUIAgent", "AccessibilityUIServer", "AssetCacheLocatorService",
        "AudioComponentRegistrar", "CommCenter", "ControlCenter", "ControlStrip",
        "CoreLocationAgent", "CoreServicesUIAgent", "CursorUIViewService",
        "Dock", "Finder", "FolderActionsDispatcher", "GamePolicyAgent",
        "LocalAuthentication", "MTLCompilerService", "NotificationCenter",
        "OSDUIHelper", "PowerChime", "SSMenuAgent", "ScreensharingAgent",
        "SecurityAgent", "SystemUIServer", "Terminal", "TextInputMenuAgent",
        "TextInputSwitcher", "UserEventAgent", "VTDecoderXPCService",
        "ViewBridgeAuxiliary", "WallpaperAgent", "WiFiAgent", "WindowManager",
        "accountsd", "akd", "axassetsd", "cfprefsd", "containermanagerd",
        "coreaudiod", "corespeechd", "ctkd", "diagnostics_agent", "distnoted",
        "fontd", "icdd", "iconservicesagent", "imklaunchagent", "loginwindow",
        "lsd", "mediaremoteagent", "networkserviceproxy", "nsurlsessiond",
        "pboard", "pbs", "pkd", "secd", "secinitd", "sharedfilelistd",
        "sharingd", "talagentd", "tccd", "trustd", "universalaccessd",
        "usernoted", "com.apple.dock.extra",
    ]

    static let protectedPathSubstrings: [String] = [
        "accessibility", "screensharing", "webkit", "audio", "security",
        "keychain", "cryptotoken", "inputmethod", "textinput", "loginwindow",
        "rmacdp", "metal", "opengl", "skylight", "windowserver", "cfnetwork",
        "coregraphics", "hid", "bluetooth",
    ]

    static let appleSystemPrefixes: [String] = [
        "/System/Library/", "/System/Applications/", "/usr/libexec/", "/usr/sbin/",
    ]

    static func isProtectedProcess(path: String, executable: String) -> Bool {
        guard appleSystemPrefixes.contains(where: { path.hasPrefix($0) }) else { return true }
        if protectedExecutables.contains(executable) { return true }
        let lower = path.lowercased()
        return protectedPathSubstrings.contains(where: { lower.contains($0) })
    }

    let uid: uid_t
    let supportDirectory: String
    private var pluginsConfigured = false
    private var signaledNames = Set<String>()
    private(set) var skippedRespawners = Set<String>()
    private var nextRunAt: Date
    private var running = false
    private let queue = DispatchQueue(label: "local.rmacdp.lite-reclaimer", qos: .utility)

    init(uid: uid_t = getuid(),
         supportDirectory: String = LiteDesktopReclaimer.supportDirectory,
         initialDelay: TimeInterval = 18) {
        self.uid = uid
        self.supportDirectory = supportDirectory
        self.nextRunAt = Date().addingTimeInterval(initialDelay)
    }

    static func currentSessionIsOffConsole() -> Bool {
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
        return (session["kCGSSessionOnConsoleKey"] as? Bool) == false
    }

    static func isEnabled(for uid: uid_t = getuid(),
                          supportDirectory: String = supportDirectory) -> Bool {
        guard uid >= 501 else { return false }
        let marker = "\(supportDirectory)/lite-desktop-\(uid)"
        var st = stat()
        return lstat(marker, &st) == 0
            && st.st_uid == 0
            && (st.st_mode & S_IFMT) == S_IFREG
            && (st.st_mode & 0o022) == 0
    }

    static func parseProcessList(_ output: String) -> [(pid: pid_t, path: String, executable: String)] {
        var result: [(pid: pid_t, path: String, executable: String)] = []
        for raw in output.split(separator: "\n") {
            let trimmed = raw.trimmingCharacters(in: .whitespaces)
            guard !trimmed.isEmpty else { continue }
            let parts = trimmed.split(separator: " ", maxSplits: 1, omittingEmptySubsequences: true)
            guard parts.count == 2, let pid = pid_t(String(parts[0])), pid > 1 else { continue }
            let comm = String(parts[1]).trimmingCharacters(in: .whitespaces)
            let base = (comm as NSString).lastPathComponent
            guard !base.isEmpty else { continue }
            result.append((pid: pid, path: comm, executable: base))
        }
        return result
    }

    /// Reads `ps -p PID -o uid=,comm=` for one process. Used only to re-check a
    /// target's identity before the delayed SIGKILL fallback.
    static func currentProcessLine(pid: pid_t) -> String? {
        let ps = Process()
        ps.executableURL = URL(fileURLWithPath: "/bin/ps")
        ps.arguments = ["-p", "\(pid)", "-o", "uid=,comm="]
        let out = Pipe()
        ps.standardOutput = out
        ps.standardError = FileHandle.nullDevice
        do { try ps.run() } catch { return nil }
        let data = out.fileHandleForReading.readDataToEndOfFile()
        ps.waitUntilExit()
        return String(decoding: data, as: UTF8.self)
    }

    /// True only when a `ps -p PID -o uid=,comm=` line still names the same
    /// user and executable path selected before the grace period. A recycled
    /// PID must never be force-killed.
    static func processMatches(_ line: String, uid: uid_t, path: String) -> Bool {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        let parts = trimmed.split(separator: " ", maxSplits: 1, omittingEmptySubsequences: true)
        guard parts.count == 2, let liveUID = uid_t(String(parts[0])) else { return false }
        let livePath = String(parts[1]).trimmingCharacters(in: .whitespaces)
        return liveUID == uid && livePath == path
    }

    /// Parses `ps -p <pid1,pid2,...> -o pid=,uid=,comm=` output into live
    /// process identities. Negative UIDs (e.g. `-2` for an unknown process)
    /// are rejected because our own uid is always >= 501.
    static func parseProcessIdentities(_ output: String) -> [pid_t: (uid: uid_t, path: String, executable: String)] {
        var identities: [pid_t: (uid: uid_t, path: String, executable: String)] = [:]
        for raw in output.split(separator: "\n", omittingEmptySubsequences: false) {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            let parts = trimmed.split(separator: " ", maxSplits: 2, omittingEmptySubsequences: true)
            guard parts.count == 3,
                  let pid = pid_t(String(parts[0])), pid > 1,
                  let rawUID = Int(String(parts[1])), rawUID >= 0,
                  let uid = uid_t(exactly: rawUID) else { continue }
            let path = String(parts[2]).trimmingCharacters(in: .whitespaces)
            let executable = (path as NSString).lastPathComponent
            guard !executable.isEmpty else { continue }
            identities[pid] = (uid: uid, path: path, executable: executable)
        }
        return identities
    }

    /// Batch-verifies surviving PIDs in a single `ps` invocation so the 0.8s
    /// SIGKILL fallback never has to spawn one subprocess per PID.
    static func processIdentities(pids: [pid_t]) -> [pid_t: (uid: uid_t, path: String, executable: String)] {
        let unique = Array(Set(pids.filter { $0 > 1 })).sorted()
        guard !unique.isEmpty else { return [:] }
        let ps = Process()
        ps.executableURL = URL(fileURLWithPath: "/bin/ps")
        ps.arguments = ["-p", unique.map(String.init).joined(separator: ","), "-o", "pid=,uid=,comm="]
        let out = Pipe()
        ps.standardOutput = out
        ps.standardError = FileHandle.nullDevice
        do { try ps.run() } catch { return [:] }
        let data = out.fileHandleForReading.readDataToEndOfFile()
        ps.waitUntilExit()
        return parseProcessIdentities(String(decoding: data, as: UTF8.self))
    }

    /// True only when a recycled PID still belongs to our uid, still runs the
    /// exact executable path we originally signaled, and is not protected.
    static func shouldForceKill(target: (pid: pid_t, path: String, executable: String),
                                identity: (uid: uid_t, path: String, executable: String)?,
                                uid: uid_t) -> Bool {
        guard let identity, identity.uid == uid,
              identity.path == target.path,
              identity.executable == target.executable,
              !isProtectedProcess(path: identity.path, executable: identity.executable) else { return false }
        return true
    }

    /// Selects strictly non-core Apple system processes owned by this account
    /// while blacklisting any executable that respawned after a prior signal so
    /// nothing ever enters a respawn loop.
    func selectTargets(from processes: [(pid: pid_t, path: String, executable: String)],
                       selfPID: pid_t = getpid()) -> [(pid: pid_t, path: String, executable: String)] {
        var seenInPass = Set<String>()
        var targets: [(pid: pid_t, path: String, executable: String)] = []
        for proc in processes {
            guard proc.pid != selfPID,
                  !Self.isProtectedProcess(path: proc.path, executable: proc.executable) else { continue }
            if skippedRespawners.contains(proc.executable) { continue }
            if signaledNames.contains(proc.executable) {
                skippedRespawners.insert(proc.executable)
                continue
            }
            targets.append(proc)
            seenInPass.insert(proc.executable)
        }
        signaledNames.formUnion(seenInPass)
        return targets
    }

    func tick(isOffConsole: Bool, now: Date = Date()) {
        guard isOffConsole, !running, now >= nextRunAt else { return }
        guard Self.isEnabled(for: uid, supportDirectory: supportDirectory) else {
            nextRunAt = now.addingTimeInterval(60)
            return
        }
        running = true
        nextRunAt = now.addingTimeInterval(180)
        let shouldConfigurePlugins = !pluginsConfigured
        queue.async { [weak self] in
            guard let self else { return }
            if shouldConfigurePlugins {
                for bid in Self.ignoredPlugins {
                    let task = Process()
                    task.executableURL = URL(fileURLWithPath: "/usr/bin/pluginkit")
                    task.arguments = ["-e", "ignore", "-i", bid]
                    task.standardOutput = FileHandle.nullDevice
                    task.standardError = FileHandle.nullDevice
                    try? task.run()
                    task.waitUntilExit()
                }
            }
            let ps = Process()
            ps.executableURL = URL(fileURLWithPath: "/bin/ps")
            ps.arguments = ["-U", "\(self.uid)", "-o", "pid=,comm="]
            let out = Pipe()
            ps.standardOutput = out
            ps.standardError = FileHandle.nullDevice
            var output = ""
            if (try? ps.run()) != nil {
                output = String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
                ps.waitUntilExit()
            }
            let processes = Self.parseProcessList(output)
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                if shouldConfigurePlugins { self.pluginsConfigured = true }
                let targets = self.selectTargets(from: processes)
                for target in targets {
                    _ = Darwin.kill(target.pid, SIGTERM)
                }
                guard !targets.isEmpty else {
                    self.running = false
                    return
                }
                // One-shot SIGKILL fallback for ka=False EnableTransactions
                // daemons that ignore SIGTERM (e.g. sirittsd, duetexpertd).
                self.queue.asyncAfter(deadline: .now() + 0.8) { [weak self] in
                    guard let self else { return }
                    // Batch-verify all surviving PIDs in one `ps` call: a bare
                    // kill(pid, 0) cannot distinguish a recycled PID.
                    let identities = Self.processIdentities(pids: targets.map(\.pid))
                    for target in targets {
                        guard let identity = identities[target.pid],
                              Self.shouldForceKill(target: target, identity: identity, uid: self.uid) else { continue }
                        _ = Darwin.kill(target.pid, SIGKILL)
                    }
                    DispatchQueue.main.async { [weak self] in
                        self?.running = false
                    }
                }
            }
        }
    }
}
// END lite-desktop-reclaimer

let liteReclaimer = LiteDesktopReclaimer()

agent.onBeforeLogout = { terminateUserAppsBeforeLogout() }
consent.onReadinessPublished = { agent.syncVerifiedReadiness($0) }
if let prewarmed = RemoteLogoutAgent.makeLogoutScript() {
    var compileErr: NSDictionary?
    _ = prewarmed.compileAndReturnError(&compileErr)
    agent.preparedLogoutScript = prewarmed
}
agent.refreshReadiness(force: true)

// Wake immediately (<5 ms) when rmacdp-logout writes a request file, instead
// of waiting up to 2 s for the fallback poll timer.
var requestDirWatcher: DispatchSourceFileSystemObject?
let requestDirFD = open("/Library/Application Support/RmacDP", O_EVTONLY)
if requestDirFD >= 0 {
    let source = DispatchSource.makeFileSystemObjectSource(
        fileDescriptor: requestDirFD,
        eventMask: [.write, .rename, .extend, .attrib],
        queue: .main
    )
    source.setEventHandler {
        agent.poll()
    }
    source.setCancelHandler {
        close(requestDirFD)
    }
    source.resume()
    requestDirWatcher = source
}

// Fallback poll for a virtual login that later becomes a direct login.
// Logout requests wake immediately via requestDirWatcher; the rare
// reclaimer/consent checks self-throttle, so a 2 s fallback is ample.
let timer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { _ in
    agent.poll()
    liteReclaimer.tick(isOffConsole: LiteDesktopReclaimer.currentSessionIsOffConsole())
    consent.offerSetup(readiness: agent.lastReadiness ?? .unknown)
}
timer.tolerance = 0.2
agent.poll()
withExtendedLifetime(requestDirWatcher) {
    app.run()
}
