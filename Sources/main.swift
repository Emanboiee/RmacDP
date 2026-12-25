import AppKit
import Network
import SystemConfiguration
import CryptoKit
import IOKit
import LocalAuthentication
import Security

// BEGIN app-location-guard
/// Detects launches from a disk image or macOS App Translocation folder, where
/// the bundle path changes after eject/reboot and invalidates TCC approvals.
enum AppLocationGuard: Equatable {
    case normal, translocated, diskImage

    static func classify(bundlePath: String) -> Self {
        if bundlePath.contains("/AppTranslocation/") { return .translocated }
        if bundlePath.hasPrefix("/Volumes/") { return .diskImage }
        return .normal
    }
}
// END app-location-guard

// BEGIN upgrade-tcc-guard
/// Ad-hoc re-signing changes the code signature, so macOS invalidates the
/// Accessibility approval for the previous build. Warn only when a previously
/// trusted version no longer matches the running one.
enum UpgradeTCCGuard {
    static let lastTrustedKey = "lastTrustedBundleVersion"

    static func shouldWarn(currentVersion: String?, lastTrustedVersion: String?, isTrusted: Bool) -> Bool {
        guard !isTrusted,
              let current = currentVersion, !current.isEmpty,
              let previous = lastTrustedVersion, !previous.isEmpty,
              previous != current else { return false }
        return true
    }

    static let tccResetAdvice = "RmacDP was updated — in Accessibility, remove (−) the old RmacDP entry and re-add it, then Relaunch."
}
// END upgrade-tcc-guard

// BEGIN screen-sharing-access
/// Reads the local Screen Sharing access list without modifying it.
/// Uses `dseditgroup` read-only queries; the group is absent when macOS is in
/// "All users" mode, so an absent group means unrestricted access.
enum ScreenSharingAccess: Equatable {
    case allowed, notAllowed, unknown

    static func classify(groupExitCode: Int32?, memberExitCode: Int32?, memberOutput: String?) -> Self {
        guard let groupExitCode else { return .unknown }
        if groupExitCode != 0 {
            let lowercase = (memberOutput ?? "").lowercased()
            if lowercase.contains("group not found") || lowercase.contains("not found") {
                return .allowed
            }
            return .unknown
        }
        guard let memberExitCode, let output = memberOutput else { return .unknown }
        let lowercase = output.lowercased()
        if lowercase.contains("is a member") { return .allowed }
        if lowercase.contains("is not a member") { return .notAllowed }
        if memberExitCode != 0 && lowercase.contains("group not found") { return .allowed }
        return .unknown
    }
}
// END screen-sharing-access

// BEGIN input-monitoring-guard
/// Input Monitoring is required for a real HID event tap (Fn/F1–F12 forwarding
/// and full isolation from other users' synthetic HID events). Without it,
/// ForeignInputShield falls back to a session tap.
enum InputMonitoringGuard {
    static let settingsURL = "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent"
    static let warningTitle = "Input Monitoring"
    static let warningTooltip = "Input Monitoring is off. Grant it so Fn+F1–F12 forwarding and full HID isolation work; otherwise RmacDP falls back to a session tap."

    static func needsWarning(listenEventAccess: Bool, usingHIDTap: Bool, shieldActive: Bool) -> Bool {
        if !listenEventAccess { return true }
        return shieldActive && !usingHIDTap
    }
}
// END input-monitoring-guard

// BEGIN display-guard-core
/// What CoreGraphics reports about this Mac's built-in panel on one reading.
///
/// `absent` and `enumerationFailed` are deliberately distinct: `absent` is a
/// successful enumeration that found no built-in panel (a closed lid or a
/// desktop Mac), while `enumerationFailed` means the display list could not be
/// read, so nothing can be concluded about the panel. Only `absent` after an
/// active reading is evidence that the panel went away.
enum BuiltInDisplayState: Equatable {
    case active
    case inactive
    case absent
    case enumerationFailed
}

enum BuiltInDisplayAction: Equatable {
    case none
    case disconnect
}

/// Debounces built-in display readings so a transient reconfiguration does not
/// masquerade as a deactivation.
///
/// The guard only arms after it has observed the panel active; a session that
/// starts in clamshell mode (or on a Mac without a built-in panel) therefore
/// never disconnects because of a panel it never saw.
struct BuiltInDisplayGuard: Equatable {
    let requiredConsecutiveNotActive: Int
    private(set) var hasSeenActive = false
    private(set) var consecutiveNotActive = 0

    init(requiredConsecutiveNotActive: Int = 2) {
        self.requiredConsecutiveNotActive = max(1, requiredConsecutiveNotActive)
    }

    /// Whether a monitor is worth starting for the session's first reading.
    /// No built-in panel online means there is nothing to protect; an
    /// enumeration failure is not proof of absence, so keep watching.
    static func shouldMonitor(initial: BuiltInDisplayState, isOffConsole: Bool) -> Bool {
        !isOffConsole && initial != .absent
    }

    /// Consumes one reading. Off-console ticks are ignored and clear the
    /// debounce, so leaving the console cannot accumulate a disconnect.
    mutating func observe(_ state: BuiltInDisplayState, isOffConsole: Bool) -> BuiltInDisplayAction {
        if isOffConsole {
            consecutiveNotActive = 0
            return .none
        }
        switch state {
        case .active:
            hasSeenActive = true
            consecutiveNotActive = 0
        case .inactive, .absent:
            guard hasSeenActive else {
                consecutiveNotActive = 0
                return .none
            }
            consecutiveNotActive += 1
            guard consecutiveNotActive >= requiredConsecutiveNotActive else { return .none }
            hasSeenActive = false
            consecutiveNotActive = 0
            return .disconnect
        case .enumerationFailed:
            // Unknown is not evidence of deactivation: hold the current
            // streak rather than resetting it or tripping on a transient
            // failure. A genuine disappearance still completes the streak.
            break
        }
        return .none
    }
}
// END display-guard-core

// BEGIN dual-guard-core
/// What the dual-display guard asks for after one built-in panel reading.
enum DualDisplayGuardAction: Equatable {
    case none
    /// Protection cannot be verified; warn once and change nothing.
    case warnUnavailable
    /// The panel was active and then stayed unreadable for too long.
    case disconnect
}

/// Bounds how long a dual-display session trusts an unreadable display list.
///
/// An enumeration failure is unknown, not proof that the panel went away, so
/// this guard never disconnects before it has seen the panel active: it warns
/// once instead that protection is unavailable. After an active reading, a
/// continuous failure streak means the one state the guard exists to watch can
/// no longer be read at all, so at `failureLimit` samples (8 at 250 ms is two
/// seconds) it asks for a disconnect rather than pretending protection works.
/// At most one disconnect is requested per streak.
///
/// A successful reading, leaving the console, losing the last dual viewer, or
/// an explicit reset clears the streak.
struct DualDisplayFailureGuard: Equatable {
    let failureLimit: Int
    private(set) var hasSeenActive = false
    private(set) var consecutiveFailures = 0
    private(set) var warnedUnavailable = false

    init(failureLimit: Int = 8) {
        self.failureLimit = max(1, failureLimit)
    }

    /// Clears every observation. Used on disconnect and when the last dual
    /// viewer closes, so a later session never inherits an earlier streak.
    mutating func reset() {
        hasSeenActive = false
        consecutiveFailures = 0
        warnedUnavailable = false
    }

    mutating func observe(_ state: BuiltInDisplayState, isOffConsole: Bool,
                          hasDualViewer: Bool) -> DualDisplayGuardAction {
        guard hasDualViewer, !isOffConsole else {
            reset()
            return .none
        }
        switch state {
        case .active:
            hasSeenActive = true
            consecutiveFailures = 0
            warnedUnavailable = false
            return .none
        case .inactive, .absent:
            // A successful enumeration: the list is readable again. Whether
            // the panel went away stays the base guard's decision.
            consecutiveFailures = 0
            return .none
        case .enumerationFailed:
            guard hasSeenActive else {
                guard !warnedUnavailable else { return .none }
                warnedUnavailable = true
                return .warnUnavailable
            }
            consecutiveFailures += 1
            guard consecutiveFailures >= failureLimit else { return .none }
            // Bound the handling to one request per streak: stay quiet until
            // a good reading or a reset arms the guard again.
            hasSeenActive = false
            consecutiveFailures = 0
            warnedUnavailable = true
            return .disconnect
        }
    }
}
// END dual-guard-core

// BEGIN fixed-resolution-guard
/// What can be proven about the GUI session on the physical display, and
/// whether the account a fixed-size request targets is signed out. Every
/// "unknown" refuses: a fixed size can re-mode the panel the user is looking
/// at, so only positive evidence may authorize it.
enum ConsoleSessionState: Equatable {
    case onConsole
    case offConsole
    case unknown
}

enum ConsoleOwnerState: Equatable {
    case currentUser
    case anotherUser
    case unknown
}

enum AccountSessionState: Equatable {
    case loggedOut
    case loggedIn
    case unknown
}

enum FixedResolutionDecision: Equatable {
    case proceed
    case refuse(String)
}

/// One entry of SCDynamicStore's State:/Users/ConsoleUser SessionInfo list.
/// Fields the dynamic store omits stay nil and refuse downstream.
struct ConsoleSessionEntry: Equatable {
    let userName: String?
    let userID: uid_t?
    let onConsole: Bool?
}

/// What the console session list proved.
enum ConsoleSessionListState: Equatable {
    case currentUserOnConsole
    case currentUserNotOnConsole
    case targetPresent
    case invalid
}

/// What `launchctl print gui/<uid>` proved about the account's GUI domain.
enum LaunchctlDomainState: Equatable {
    case exists
    case absent
    /// exit 125 "Domain does not support specified action": macOS answers
    /// this after the account logs out, so it proves nothing either way.
    case inconclusive
    /// Permission denied: never readable as logout evidence.
    case denied
    case unknown
}

/// What the loginwindow processes in `ps -axo uid=,comm=` proved.
enum LoginwindowTableState: Equatable {
    case currentUserOnly
    case targetPresent
    case currentUserMissing
    case invalid
}

/// What loginwindow's own unified-log records proved about the target.
enum LoginwindowLogState: Equatable {
    /// The newest target session logged `LogoutComplete` and nothing newer
    /// logged in.
    case loggedOut
    /// A target session has no `LogoutComplete` after it.
    case loggedIn
    /// No target session appears in the bounded log window.
    case absent
    /// The log was unreadable or contradicted itself.
    case invalid
}

struct FixedResolutionGuard: Equatable {
    /// A missing on-console flag is unknown, never "not on console". The
    /// caller folds in the login-done flag before calling this.
    static func consoleSession(onConsole: Bool?) -> ConsoleSessionState {
        guard let onConsole else { return .unknown }
        return onConsole ? .onConsole : .offConsole
    }

    /// Compares the window server's console user with the account running
    /// RmacDP. A missing or empty name is unknown, not a mismatch.
    static func consoleOwner(consoleUserName: String?,
                             currentUserName: String) -> ConsoleOwnerState {
        guard let consoleUserName, !consoleUserName.isEmpty else { return .unknown }
        return consoleUserName.caseInsensitiveCompare(currentUserName) == .orderedSame
            ? .currentUser : .anotherUser
    }

    /// True when `who` lists a session for the account.
    static func whoLists(_ output: String, user: String) -> Bool {
        output.split(separator: "\n").contains { line in
            guard let name = line.split(whereSeparator: { $0 == " " || $0 == "\t" }).first else {
                return false
            }
            return String(name).caseInsensitiveCompare(user) == .orderedSame
        }
    }

    /// True when `who` lists the account on a non-console line (e.g. `ttys002`).
    /// Screen Sharing can leave a stale `user console` utmpx entry after a clean
    /// logout, whereas a real `ttys*` entry still indicates an active shell.
    static func whoListsNonConsole(_ output: String, user: String) -> Bool {
        output.split(separator: "\n").contains { line in
            let cols = line.split(whereSeparator: { $0 == " " || $0 == "\t" })
            guard cols.count >= 2 else { return false }
            let matchesUser = String(cols[0]).caseInsensitiveCompare(user) == .orderedSame
            return matchesUser && cols[1] != "console"
        }
    }

    /// Classifies `launchctl print gui/<uid>`: what does it prove?
    ///
    /// - exit 0: the domain exists, so the account has a session
    /// - "Could not find domain": no domain, which is evidence of logout
    /// - permission denied: the domain may belong to someone else; refuse
    /// - exit 125 / "Domain does not support specified action": macOS answers
    ///   this after logout, so it is inconclusive, never "signed in"
    ///
    /// Anything else is unknown. A permission error must never count as
    /// logout evidence, and 125 must never count as login evidence.
    static func launchctlDomain(status: Int32, output: String) -> LaunchctlDomainState {
        if status == 0 { return .exists }
        let text = output.lowercased()
        if text.contains("operation not permitted") || text.contains("permission denied") {
            return .denied
        }
        if text.contains("could not find domain") { return .absent }
        if status == 125 || text.contains("domain does not support") {
            return .inconclusive
        }
        return .unknown
    }

    /// Compares the owner of /dev/console with the account running RmacDP.
    /// A missing owner is unknown, not a match.
    static func consoleDeviceOwner(_ ownerUID: uid_t?,
                                   currentUID: uid_t) -> ConsoleOwnerState {
        guard let ownerUID else { return .unknown }
        return ownerUID == currentUID ? .currentUser : .anotherUser
    }

    /// True when an entry names the account, by user ID or case-insensitively
    /// by name. An empty name never matches.
    private static func matches(_ entry: ConsoleSessionEntry, name: String,
                                userID: uid_t) -> Bool {
        if let entryID = entry.userID, entryID == userID { return true }
        guard let entryName = entry.userName, !entryName.isEmpty, !name.isEmpty else {
            return false
        }
        return entryName.caseInsensitiveCompare(name) == .orderedSame
    }

    /// Classifies SCDynamicStore's console session list. Positive evidence
    /// needs a well-formed, non-empty list with exactly one on-console
    /// session, and that session must be the current user. A target entry
    /// anywhere means the account still has a session.
    static func consoleSessionList(_ entries: [ConsoleSessionEntry]?,
                                   currentUserName: String, currentUserID: uid_t,
                                   targetUserName: String,
                                   targetUserID: uid_t) -> ConsoleSessionListState {
        guard let entries, !entries.isEmpty else { return .invalid }
        // A malformed entry makes the whole list unclear.
        guard entries.allSatisfy({
            $0.onConsole != nil && (($0.userName?.isEmpty == false) || $0.userID != nil)
        }) else { return .invalid }
        if entries.contains(where: {
            matches($0, name: targetUserName, userID: targetUserID)
        }) { return .targetPresent }
        let consoleEntries = entries.filter { $0.onConsole == true }
        guard consoleEntries.count == 1, let console = consoleEntries.first else {
            return .invalid
        }
        return matches(console, name: currentUserName, userID: currentUserID)
            ? .currentUserOnConsole : .currentUserNotOnConsole
    }

    /// Classifies UID and command name (or full command path). Only a complete, parseable table that
    /// holds exactly the current user's loginwindow and no loginwindow for
    /// the target is positive evidence. Anything malformed is invalid.
    static func loginwindowTable(_ output: String?, currentUserID: uid_t,
                                 targetUserID: uid_t) -> LoginwindowTableState {
        guard let output else { return .invalid }
        var sawCurrent = false
        var sawTarget = false
        var sawLine = false
        for line in output.split(separator: "\n") {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            guard !trimmed.isEmpty else { continue }
            sawLine = true
            let parts = trimmed.split(separator: " ", maxSplits: 1,
                                      omittingEmptySubsequences: true)
            // macOS `ps -o uid=` prints `nobody` (UID 4294967294) as signed `-2`.
            guard parts.count == 2,
                  let uid = uid_t(String(parts[0]))
                    ?? Int32(String(parts[0])).map({ uid_t(bitPattern: $0) }) else {
                return .invalid
            }
            let comm = String(parts[1]).trimmingCharacters(in: .whitespaces)
            guard !comm.isEmpty else { return .invalid }
            guard comm == "loginwindow" || comm.hasSuffix("/loginwindow") else {
                continue
            }
            if uid == targetUserID { sawTarget = true }
            if uid == currentUserID { sawCurrent = true }
        }
        guard sawLine else { return .invalid }
        if sawTarget { return .targetPresent }
        return sawCurrent ? .currentUserOnly : .currentUserMissing
    }

    /// Skip history only when current evidence already forces loggedIn.
    /// Never reuse a logout result across samples or connection attempts.
    static func needsLoginwindowLog(owner: uid_t?, domain: LaunchctlDomainState?,
                                    consoleList: ConsoleSessionListState,
                                    processTable: String?, currentUserID: uid_t,
                                    targetUserID: uid_t) -> Bool {
        guard owner == targetUserID || domain == .inconclusive || consoleList == .targetPresent
        else { return false }
        // A conflicting owner has separate precedence in accountSession.
        if let owner, owner != currentUserID && owner != targetUserID && owner != 0 { return true }
        if domain == .exists { return false }
        return loginwindowTable(processTable, currentUserID: currentUserID,
                                targetUserID: targetUserID) != .targetPresent
    }

    /// Extracts the loginwindow PID that emitted a unified-log line.
    private static func loginwindowPID(in line: String) -> Int32? {
        guard let range = line.range(of: "loginwindow[") else { return nil }
        let digits = line[range.upperBound...].prefix { $0.isNumber }
        return digits.isEmpty ? nil : Int32(digits)
    }

    /// Reads `Name = value;` from a session-dictionary line.
    private static func logField(_ line: String, named name: String) -> String? {
        guard line.hasPrefix(name) else { return nil }
        let rest = line.dropFirst(name.count).trimmingCharacters(in: .whitespaces)
        guard rest.hasPrefix("=") else { return nil }
        var value = rest.dropFirst().trimmingCharacters(in: .whitespaces)
        if value.hasSuffix(";") { value.removeLast() }
        return value.isEmpty ? nil : value
    }

    /// Classifies loginwindow's unified log for the target account.
    ///
    /// Each loginwindow PID is one session: its identity comes from the
    /// `final sessionDictionary` record and its end from `LogoutComplete`.
    /// Correlating both by PID means a bare logout line can never count for an
    /// unrelated account, and a target session without a logout refuses. The
    /// result needs only the log, so it still classifies after RmacDP
    /// relaunches and the original PID is gone.
    static func loginwindowLog(_ output: String?, targetUserName: String,
                               targetUserID: uid_t) -> LoginwindowLogState {
        guard let output else { return .invalid }
        var identities: [Int32: (userID: uid_t?, userName: String?)] = [:]
        var sessions: [(order: Int, pid: Int32)] = []
        var logouts: [(order: Int, pid: Int32)] = []
        var openPID: Int32?
        var openUserID: uid_t?
        var openUserName: String?
        var openAgentPID: Int32?
        var order = 0
        for line in output.split(separator: "\n", omittingEmptySubsequences: false) {
            order += 1
            let text = String(line)
            let pid = loginwindowPID(in: text)
            if text.contains("final sessionDictionary") {
                openPID = pid
                openUserID = nil
                openUserName = nil
                openAgentPID = nil
                continue
            }
            if let open = openPID {
                let trimmed = text.trimmingCharacters(in: .whitespaces)
                if trimmed.hasPrefix("}") {
                    // A dictionary without an identity, or one whose
                    // SessionAgentPID names another process, is not evidence.
                    guard openUserID != nil || openUserName != nil else { return .invalid }
                    if let agent = openAgentPID, agent != open { return .invalid }
                    if let existing = identities[open],
                       existing.userID != openUserID || existing.userName != openUserName {
                        return .invalid
                    }
                    identities[open] = (userID: openUserID, userName: openUserName)
                    sessions.append((order: order, pid: open))
                    openPID = nil
                } else if let value = logField(trimmed, named: "UserID") {
                    openUserID = uid_t(value)
                } else if let value = logField(trimmed, named: "UserName") {
                    openUserName = value
                } else if let value = logField(trimmed, named: "SessionAgentPID") {
                    openAgentPID = Int32(value)
                }
                continue
            }
            if text.contains("LogoutComplete"), let pid {
                logouts.append((order: order, pid: pid))
            }
        }
        // A dictionary that never closed is truncated evidence.
        guard openPID == nil else { return .invalid }
        var targetPIDs = Set<Int32>()
        for (pid, identity) in identities {
            if let id = identity.userID {
                // A recorded user ID is authoritative; a matching name on a
                // different ID is a different account, never the target.
                if id == targetUserID { targetPIDs.insert(pid) }
            } else if let name = identity.userName, !name.isEmpty,
                      !targetUserName.isEmpty,
                      name.caseInsensitiveCompare(targetUserName) == .orderedSame {
                targetPIDs.insert(pid)
            }
        }
        guard !targetPIDs.isEmpty else { return .absent }
        let targetLogouts = logouts.filter { targetPIDs.contains($0.pid) }.map(\.order)
        guard let latestLogout = targetLogouts.max() else { return .loggedIn }
        if sessions.contains(where: {
            targetPIDs.contains($0.pid) && $0.order > latestLogout
        }) { return .loggedIn }
        return .loggedOut
    }

    /// Whether the target account is signed out.
    ///
    /// Any positive evidence of the target's session refuses. A GUI domain
    /// that exists or cannot be read refuses. When launchctl cleanly reports
    /// no domain, the prior rule (a clean `who`) stands. When it is
    /// inconclusive (exit 125 after logout), an allow needs every independent
    /// source to positively show the current user alone on the console:
    /// the dynamic-store session list, /dev/console ownership, the
    /// loginwindow table, and who. A target-owned /dev/console is never
    /// ignored: it needs loginwindow's own correlated logout record, plus CG
    /// agreeing that the current user is the on-console session.
    static func accountSession(whoStatus: Int32?, whoOutput: String?,
                               launchctlStatus: Int32?, launchctlOutput: String?,
                               consoleEntries: [ConsoleSessionEntry]?,
                               consoleDeviceOwnerUID: uid_t?,
                               processTableOutput: String?,
                               currentUserName: String, currentUserID: uid_t,
                               targetUserName: String,
                               targetUserID: uid_t,
                               currentSessionOnConsole: Bool? = nil,
                               currentSessionUserName: String? = nil,
                               loginwindowLogOutput: String? = nil) -> AccountSessionState {
        let domain: LaunchctlDomainState
        if let launchctlStatus, let launchctlOutput {
            domain = launchctlDomain(status: launchctlStatus, output: launchctlOutput)
        } else {
            domain = .unknown
        }
        let whoListed = whoOutput.map { whoLists($0, user: targetUserName) }
        let whoNonConsole = whoOutput.map { whoListsNonConsole($0, user: targetUserName) }
        let whoClean = whoStatus == 0 && whoListed == false
        let whoOnlyStaleConsole = whoStatus == 0 && whoListed == true && whoNonConsole == false
        let consoleList = consoleSessionList(
            consoleEntries, currentUserName: currentUserName, currentUserID: currentUserID,
            targetUserName: targetUserName, targetUserID: targetUserID)
        let soleCurrentOnConsole: Bool = {
            guard let entries = consoleEntries, !entries.isEmpty else { return false }
            var currentOnConsoleCount = 0
            for entry in entries {
                guard let onConsole = entry.onConsole else { return false }
                let hasIdentity = (entry.userName?.isEmpty == false) || entry.userID != nil
                guard hasIdentity else { return false }
                if onConsole {
                    let isCurrent = entry.userID == currentUserID
                        && entry.userName?.caseInsensitiveCompare(currentUserName) == .orderedSame
                    guard isCurrent else { return false }
                    currentOnConsoleCount += 1
                }
            }
            return currentOnConsoleCount == 1
        }()
        let loginwindows = loginwindowTable(
            processTableOutput, currentUserID: currentUserID, targetUserID: targetUserID)
        let targetOnConsole = consoleEntries?.contains {
            matches($0, name: targetUserName, userID: targetUserID) && $0.onConsole == true
        } ?? false
        if targetOnConsole { return .loggedIn }
        let logState = loginwindowLog(
            loginwindowLogOutput, targetUserName: targetUserName, targetUserID: targetUserID)
        if logState == .loggedIn { return .loggedIn }
        // /dev/console owned by a third account contradicts every allow.
        if let owner = consoleDeviceOwnerUID,
           owner != currentUserID, owner != 0, owner != targetUserID {
            return .unknown
        }
        let cgAgrees = currentSessionOnConsole == true
            && currentSessionUserName.map {
                !$0.isEmpty && $0.caseInsensitiveCompare(currentUserName) == .orderedSame
            } == true
        let targetOwnsConsoleDevice = consoleDeviceOwnerUID == targetUserID
        // The target's device ownership is only explained away by loginwindow's
        // own per-session logout record, with no newer login, while CG and the
        // dynamic store agree the current user is the sole on-console session
        // and no live GUI domain or target loginwindow remains.
        let staleTargetProvenGone = targetOwnsConsoleDevice
            && cgAgrees
            && soleCurrentOnConsole
            && loginwindows == .currentUserOnly
            && logState == .loggedOut
            && (domain == .absent || domain == .inconclusive)
            && (whoClean || whoOnlyStaleConsole)
        // macOS 26.5 can leave /dev/console owned by root (0) and keep a stale
        // off-console SessionInfo entry for a Screen Sharing virtual user even
        // after loginwindow and gui/<uid> have cleanly exited. Never allow
        // another non-root user owning /dev/console. A target-owned device
        // needs the correlated logout proof above.
        let consoleDeviceSafe = consoleDeviceOwnerUID == currentUserID
            || consoleDeviceOwnerUID == 0
            || staleTargetProvenGone
        let liveSourcesProveLoggedOut =
            soleCurrentOnConsole
            && consoleDeviceSafe
            && loginwindows == .currentUserOnly

        // Any positive live evidence that the target has a session refuses.
        // Stale `user console` utmpx / off-console SessionInfo records are
        // tolerated only when launchctl shows no live GUI domain AND every live
        // kernel source (sole on-console current user, /dev/console not owned
        // by another user, and loginwindow table) proves target is gone.
        if domain == .exists
            || loginwindows == .targetPresent
            || whoNonConsole == true
            || (consoleList == .targetPresent && !liveSourcesProveLoggedOut)
            || (whoListed == true && !(whoOnlyStaleConsole && liveSourcesProveLoggedOut)) {
            return .loggedIn
        }
        // /dev/console still belongs to the target and the independent logout
        // proof did not hold: refuse instead of ignoring the device.
        if targetOwnsConsoleDevice && !staleTargetProvenGone {
            return .unknown
        }
        switch domain {
        case .denied, .unknown:
            return .unknown
        case .absent:
            return (whoClean || (whoOnlyStaleConsole && liveSourcesProveLoggedOut)) ? .loggedOut : .unknown
        case .inconclusive:
            guard whoStatus == 0,
                  whoClean || whoOnlyStaleConsole,
                  liveSourcesProveLoggedOut else { return .unknown }
            return .loggedOut
        case .exists:
            return .loggedIn
        }
    }

    static func decide(console: ConsoleSessionState, owner: ConsoleOwnerState,
                       targetIsCurrentUser: Bool,
                       target: AccountSessionState) -> FixedResolutionDecision {
        if targetIsCurrentUser {
            return .refuse("Fixed resolution needs a different account from the one on this Mac.")
        }
        switch console {
        case .unknown:
            return .refuse("RmacDP can’t confirm that this is the session on the physical display, so it won’t request a fixed resolution.")
        case .offConsole:
            return .refuse("RmacDP is not running in the session on the physical display. Switch back to that session before using a fixed resolution.")
        case .onConsole:
            break
        }
        switch owner {
        case .unknown:
            return .refuse("RmacDP can’t confirm which account owns the physical display, so it won’t request a fixed resolution.")
        case .anotherUser:
            return .refuse("Another account owns the physical display. Switch back to it before using a fixed resolution.")
        case .currentUser:
            break
        }
        switch target {
        case .unknown:
            return .refuse("RmacDP can’t confirm that the account is logged out. Fixed resolution is refused when that is unknown.")
        case .loggedIn:
            return .refuse("That account is already signed in. Fixed resolution needs an account that is logged out.")
        case .loggedOut:
            return .proceed
        }
    }
}
// END fixed-resolution-guard

// BEGIN logout-setup
enum LogoutSetup {
    // Discover ordinary home folders only. Keep custom home locations usable by typing.
    static func accountChoices(recent: [String], homes: [String], current: uid_t,
                               lookup: (String) -> (uid_t, String)?) -> [String] {
        var seen = Set<String>()
        var choices = [String]()
        for name in recent + homes.sorted(by: { $0.localizedStandardCompare($1) == .orderedAscending }) {
            guard LogoutGuard.isPlainShortName(name), !seen.contains(name.lowercased()),
                  let (uid, home) = lookup(name), uid >= 501, uid != current,
                  recent.contains(name) || home == "/Users/" + name else { continue }
            seen.insert(name.lowercased())
            choices.append(name)
        }
        return choices
    }

    case invalid, install, repair, permission, denied, ready
    static let agent = "/usr/local/libexec/rmacdp-logout-agent/RmacDP Logout Agent.app"
    static let support = "/Library/Application Support/RmacDP"
    var title: String {
        switch self {
        case .invalid: return "Logout Setup"
        case .install: return "Set Up Logout"
        case .repair: return "Repair Logout"
        case .permission: return "Check Logout"
        case .denied: return "Allow Logout"
        case .ready: return "Logout Ready"
        }
    }
    var help: String {
        switch self {
        case .invalid: return "Select a different local user account to set up automatic logout."
        case .install: return "This account hasn’t been set up for automatic logout."
        case .repair: return "The logout helper or agent is missing or outdated compared to this version of RmacDP. Run setup to update it."
        case .permission: return "Sign in directly to the second account. Choose Check Permission when prompted or click Finish Setup in the menu bar. Allow System Events, then save your work and log out from the Apple menu."
        case .denied: return "In the second account, click Finish Setup in the menu bar. Choose Open Automation and enable System Events under RmacDP Logout Agent."
        case .ready: return "Automatic logout is ready for this account. macOS may still ask apps to save changes during logout."
        }
    }
    static func classify(installed: Bool, files: Bool, permission: String?) -> Self {
        guard installed else { return .install }
        guard files else { return .repair }
        switch permission {
        case "ready": return .ready
        case "denied": return .denied
        default: return .permission
        }
    }
    static func regular(_ path: String, owner: uid_t) -> Bool {
        var st = stat()
        return lstat(path, &st) == 0 && st.st_uid == owner && st.st_mode & S_IFMT == S_IFREG
            && st.st_mode & 0o022 == 0
    }
    private static let provenKey = "provenLogoutInstallations"
    static func installationID(for uid: uid_t) -> String? {
        let marker = support + "/installed-\(uid)"
        var st = stat()
        guard lstat(marker, &st) == 0, st.st_uid == 0,
              st.st_mode & S_IFMT == S_IFREG, st.st_mode & 0o022 == 0 else { return nil }
        return "\(st.st_ino)-\(st.st_mtimespec.tv_sec)-\(st.st_mtimespec.tv_nsec)"
    }
    /// A macOS update can invalidate a logout proof collected on the previous
    /// system, so the marker identity is bound to the running OS version.
    static func provenFingerprint(for uid: uid_t) -> String? {
        guard let id = installationID(for: uid) else { return nil }
        return "\(id)|\(ProcessInfo.processInfo.operatingSystemVersionString)"
    }
    static func recordProvenLogout(uid: uid_t) {
        guard let fingerprint = provenFingerprint(for: uid) else { return }
        var map = UserDefaults.standard.dictionary(forKey: provenKey) as? [String: String] ?? [:]
        map["\(uid)"] = fingerprint
        UserDefaults.standard.set(map, forKey: provenKey)
    }
    /// Drops a stale proof after a failed logout request or a reset helper, so
    /// readiness never stays stuck on "Logout Ready".
    static func clearProvenLogout(uid: uid_t) {
        guard var map = UserDefaults.standard.dictionary(forKey: provenKey) as? [String: String] else { return }
        map.removeValue(forKey: "\(uid)")
        UserDefaults.standard.set(map, forKey: provenKey)
    }
    static func hasProvenLogout(uid: uid_t) -> Bool {
        guard let fingerprint = provenFingerprint(for: uid),
              let map = UserDefaults.standard.dictionary(forKey: provenKey) as? [String: String] else {
            return false
        }
        return map["\(uid)"] == fingerprint
    }
    static func installedFilesCurrent(
        installedHelper: String = LogoutGuard.helperPath,
        bundledHelper: String = Bundle.main.bundleURL
            .appendingPathComponent("Contents/Resources/LogoutSetup/Sources/rmacdp-logout").path,
        installedAgent: String = agent + "/Contents/MacOS/RmacDP Logout Agent",
        bundledAgent: String = Bundle.main.bundleURL
            .appendingPathComponent("Contents/Helpers/RmacDP Logout Agent.app/Contents/MacOS/RmacDP Logout Agent").path
    ) -> Bool {
        let fm = FileManager.default
        if fm.fileExists(atPath: bundledHelper),
           !fm.contentsEqual(atPath: installedHelper, andPath: bundledHelper) {
            return false
        }
        if fm.fileExists(atPath: bundledAgent),
           !fm.contentsEqual(atPath: installedAgent, andPath: bundledAgent) {
            return false
        }
        return true
    }

    static func inspect(_ name: String) -> Self {
        guard LogoutGuard.isPlainShortName(name), let uid = getpwnam(name)?.pointee.pw_uid,
              uid >= 501, uid != getuid() else { return .invalid }
        let marker = support + "/installed-\(uid)"
        let record = support + "/acks/readiness-\(uid)"
        let filesPresent = [LogoutGuard.helperPath, agent + "/Contents/MacOS/RmacDP Logout Agent"].allSatisfy {
            regular($0, owner: 0) && FileManager.default.isExecutableFile(atPath: $0)
        }
        let files = filesPresent && installedFilesCurrent()
        var permission: String?
        var st = stat()
        if regular(record, owner: uid), lstat(record, &st) == 0, st.st_size <= 32,
           let installed = try? FileManager.default.attributesOfItem(atPath: marker)[.modificationDate] as? Date,
           Date(timeIntervalSince1970: Double(st.st_mtimespec.tv_sec) + 1) >= installed {
            permission = try? String(contentsOfFile: record, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if (permission == nil || permission == "unknown"), hasProvenLogout(uid: uid) {
            permission = "ready"
        }
        return classify(installed: regular(marker, owner: 0), files: files, permission: permission)
    }

    static func arguments(bundle: URL, target: String, invoker: String) -> [String]? {
        let installer = bundle.appendingPathComponent("Contents/Resources/LogoutSetup/install-logout-helper.sh").path
        let agentPath = bundle.appendingPathComponent("Contents/Helpers/RmacDP Logout Agent.app").path
        guard target != invoker, LogoutGuard.isPlainShortName(target), LogoutGuard.isPlainShortName(invoker),
              FileManager.default.fileExists(atPath: installer),
              FileManager.default.fileExists(atPath: agentPath + "/Contents/MacOS/RmacDP Logout Agent") else { return nil }
        // Pass all user-controlled paths as argv, never as AppleScript source.
        return ["-e", """
            on run argv
                set cmd to "/bin/bash " & quoted form of (item 1 of argv) & " --agent " & quoted form of (item 2 of argv) & " " & quoted form of (item 3 of argv) & " --invoker " & quoted form of (item 4 of argv)
                do shell script cmd with administrator privileges with prompt "Install the RmacDP logout helper and background agent."
            end run
            """, installer, target, agentPath, invoker]
    }
}
// END logout-setup

// BEGIN connect-requirements
/// Essential prerequisites required before opening a remote session.
/// When automatic logout is enabled, the logout helper and agent must be
/// installed, up to date with this bundle, and verified ready before Connect
/// unlocks so a session cannot get stuck unable to sign out.
enum ConnectRequirements: Equatable {
    case ready
    case busy
    case relayStarting
    case shieldRequired
    case accountRequired
    case sharingRequired
    case sharingAccessRequired(String)
    case logoutRequired(LogoutSetup)

    static func evaluate(
        relayReady: Bool,
        busy: Bool,
        shieldActive: Bool,
        differentAccount: Bool,
        accountName: String,
        sharingReady: Bool?,
        sharingAccess: ScreenSharingAccess,
        logsOutOnClose: Bool,
        logoutState: LogoutSetup
    ) -> Self {
        if busy { return .busy }
        if !relayReady { return .relayStarting }
        if !shieldActive { return .shieldRequired }
        if !differentAccount { return .accountRequired }
        if sharingReady != true { return .sharingRequired }
        if sharingAccess == .notAllowed { return .sharingAccessRequired(accountName) }
        if logsOutOnClose && logoutState != .ready { return .logoutRequired(logoutState) }
        return .ready
    }

    var isReady: Bool { self == .ready }
}
// END connect-requirements

// BEGIN lite-desktop-setup
enum LiteDesktopSetup: Equatable {
    case invalid, standard, lite

    static func markerPath(for uid: uid_t) -> String {
        LogoutSetup.support + "/lite-desktop-\(uid)"
    }

    static func inspect(_ name: String) -> Self {
        guard LogoutGuard.isPlainShortName(name),
              let uid = getpwnam(name)?.pointee.pw_uid,
              uid >= 501, uid != getuid() else { return .invalid }
        return LogoutSetup.regular(markerPath(for: uid), owner: 0) ? .lite : .standard
    }

    static func arguments(bundle: URL, target: String, invoker: String, enable: Bool) -> [String]? {
        let script = bundle.appendingPathComponent("Contents/Resources/LiteDesktop/optimize-second-account.sh").path
        guard target != invoker,
              LogoutGuard.isPlainShortName(target),
              LogoutGuard.isPlainShortName(invoker),
              FileManager.default.fileExists(atPath: script) else { return nil }
        let flag = enable ? "--apply" : "--restore"
        let prompt = enable
            ? "Apply Lite Desktop memory optimization for \(target)."
            : "Restore default macOS background services for \(target)."
        // Pass all user-controlled paths and account names as argv, never as AppleScript source.
        return ["-e", """
            on run argv
                set cmd to "/bin/bash " & quoted form of (item 1 of argv) & " " & quoted form of (item 2 of argv) & " " & quoted form of (item 3 of argv) & " --invoker " & quoted form of (item 4 of argv)
                do shell script cmd with administrator privileges with prompt (item 5 of argv)
            end run
            """, script, flag, target, invoker, prompt]
    }
}
// END lite-desktop-setup

// BEGIN quick-setup
/// Builds a single elevated `quick-setup.sh` invocation. Every user-supplied
/// value is passed as `argv` and quoted with AppleScript's `quoted form of`,
/// never interpolated into the AppleScript source itself.
enum QuickSetup {
    struct Options: Equatable {
        var target: String
        var invoker: String
        var createUser: Bool = false
        var fullName: String? = nil
        var passwordFile: String? = nil
        var enableSharing: Bool = false
        var liteDesktop: Bool = false
        var installLogout: Bool = false
        var agentApp: String? = nil
    }

    /// Creates an exclusive 0600 temporary file for the account password.
    /// Swift deletes it in a `defer` once the elevated script finishes so the
    /// plaintext never lingers on disk.
    static func writePasswordFile(_ password: String) -> String? {
        let dir = NSTemporaryDirectory()
        let name = ".rmacdp-quick-setup-\(getpid())-\(UUID().uuidString).pw"
        let path = (dir as NSString).appendingPathComponent(name)
        let descriptor = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        guard descriptor >= 0 else { return nil }
        let data = Data(password.utf8)
        let written = data.withUnsafeBytes { raw -> Int in
            var offset = 0
            while offset < raw.count {
                let n = Darwin.write(descriptor, raw.baseAddress!.advanced(by: offset), raw.count - offset)
                if n <= 0 {
                    if errno == EINTR { continue }
                    return -1
                }
                offset += n
            }
            return offset
        }
        guard written == data.count, fsync(descriptor) == 0, close(descriptor) == 0 else {
            _ = close(descriptor)
            unlink(path)
            return nil
        }
        return path
    }

    /// Returns the exact `osascript` argv for the unified setup script, or nil
    /// when the inputs are invalid or the bundled script is missing.
    static func arguments(bundle: URL, options: Options, invoker: String = NSUserName()) -> [String]? {
        let target = options.target
        let effectiveInvoker = options.invoker.isEmpty ? invoker : options.invoker
        guard LogoutGuard.isPlainShortName(target),
              LogoutGuard.isPlainShortName(effectiveInvoker),
              target != "root", target != effectiveInvoker else { return nil }
        let script = bundle.appendingPathComponent("Contents/Resources/QuickSetup/quick-setup.sh").path
        guard FileManager.default.fileExists(atPath: script) else { return nil }
        if options.createUser {
            guard let fullName = options.fullName, !fullName.isEmpty,
                  let passwordFile = options.passwordFile,
                  FileManager.default.fileExists(atPath: passwordFile) else { return nil }
        }
        if options.installLogout {
            guard let agent = options.agentApp, FileManager.default.fileExists(atPath: agent) else { return nil }
        }
        guard options.createUser || options.enableSharing || options.liteDesktop || options.installLogout else {
            return nil
        }

        var argv: [String] = ["-e", """
            on run argv
                set cmd to "/bin/bash " & quoted form of (item 1 of argv)
                repeat with i from 2 to (count of argv)
                    set cmd to cmd & " " & quoted form of (item i of argv)
                end repeat
                do shell script cmd with administrator privileges with prompt "Set up RmacDP’s second account."
            end run
            """, script, "--target", target, "--invoker", effectiveInvoker]
        if options.createUser {
            argv += ["--create-user", "--full-name", options.fullName ?? "",
                     "--password-file", options.passwordFile ?? ""]
        }
        if options.enableSharing { argv.append("--enable-sharing") }
        if options.liteDesktop { argv.append("--lite-desktop") }
        if options.installLogout { argv += ["--install-logout", "--agent-app", options.agentApp ?? ""] }
        return argv
    }
}
// END quick-setup

// BEGIN logout-guard-core
/// What RmacDP may do about the account behind a closing viewer.
enum LogoutDecision: Equatable {
    case request
    case refuse(String)
}

/// Unprivileged half of the logout guard.
///
/// The installed helper repeats every identity check as root and is the
/// authority; this half only decides whether asking is even safe. Logging an
/// account out is destructive, so only positive evidence may authorize it:
/// a missing or unreadable console record refuses instead of guessing.
struct LogoutGuard {
    static let helperPath = "/usr/local/libexec/rmacdp-logout"
    /// Exit status the helper uses for a refusal it already explained.
    static let refusedStatus: Int32 = 77

    /// Exact argv for the narrow helper via non-interactive sudo.
    static func helperCommand(userName: String, userID: uid_t) -> [String] {
        ["/usr/bin/sudo", "-n", helperPath, "--user", userName, "--uid", "\(userID)"]
    }

    /// Plain macOS short account name check (prevents shell/AppleScript injection).
    static func isPlainShortName(_ name: String) -> Bool {
        guard !name.isEmpty, !name.hasPrefix("-") else { return false }
        return name.unicodeScalars.allSatisfy { scalar in
            (scalar >= "A" && scalar <= "Z")
                || (scalar >= "a" && scalar <= "z")
                || (scalar >= "0" && scalar <= "9")
                || scalar == "." || scalar == "_" || scalar == "-"
        }
    }

    /// Runs the narrow helper through macOS's native administrator password /
    /// Touch ID prompt (`osascript ... with administrator privileges`).
    static func adminPromptCommand(userName: String, userID: uid_t,
                                   invokerUserID: uid_t) -> [String]? {
        guard isPlainShortName(userName) else { return nil }
        let shell = "\(helperPath) --user \(userName) --uid \(userID) --invoker \(invokerUserID)"
        let script = "do shell script \"\(shell)\" with administrator privileges with prompt \"RmacDP wants to log out \(userName).\""
        return ["/usr/bin/osascript", "-e", script]
    }

    /// Returns the sole UID whose SCDynamicStore SessionInfo entry has
    /// `kCGSSessionOnConsoleKey == true`. Returns nil when the list is
    /// missing, malformed, or ambiguous.
    static func consoleOwnerUID(from entries: [ConsoleSessionEntry]?) -> uid_t? {
        guard let entries, !entries.isEmpty else { return nil }
        guard entries.allSatisfy({
            $0.onConsole != nil && (($0.userName?.isEmpty == false) || $0.userID != nil)
        }) else { return nil }
        let onConsole = entries.filter { $0.onConsole == true }
        guard onConsole.count == 1, let owner = onConsole.first, let uid = owner.userID else {
            return nil
        }
        return uid
    }

    /// Refuses root, the account running RmacDP, and the account on the
    /// physical display (identified by `kCGSSessionOnConsoleKey == true` in
    /// SCDynamicStore's SessionInfo, not `/dev/console` which macOS updates
    /// to the most recent Screen Sharing login).
    static func precheck(targetUserID: uid_t, currentUserID: uid_t,
                         consoleEntries: [ConsoleSessionEntry]?) -> LogoutDecision {
        guard targetUserID != 0 else {
            return .refuse("RmacDP never logs out root.")
        }
        guard targetUserID != currentUserID else {
            return .refuse("RmacDP never logs out the account running it.")
        }
        guard let consoleOwner = consoleOwnerUID(from: consoleEntries) else {
            return .refuse("RmacDP can’t confirm who owns the physical display, so it won’t log anyone out.")
        }
        guard consoleOwner != targetUserID else {
            return .refuse("That account owns the physical display. RmacDP never logs out the local account.")
        }
        guard consoleOwner == currentUserID else {
            return .refuse("RmacDP can’t confirm the console session, so it won’t log anyone out.")
        }
        return .request
    }
}
// END logout-guard-core

// BEGIN logout-coordinator-core
/// Why one account’s logout was or was not started.
enum LogoutStartDecision: Equatable {
    /// The user turned the logout-on-close option off.
    case optOut
    /// The account is already signed out; there is nothing to log out.
    case alreadySignedOut
    /// Positive evidence that this is a signed-in, non-console session.
    case request(LogoutSessionFingerprint)
    /// Evidence is missing or contradictory: never guess.
    case refuse(String)
}

/// Everything one probe read about an account. Keeping it in one value makes
/// the decisions pure and lets a fallback compare itself with the session the
/// first request named.
struct LogoutEvidence: Equatable {
    let targetUserID: uid_t
    let targetUserName: String
    let currentUserID: uid_t
    let currentUserName: String
    let consoleEntries: [ConsoleSessionEntry]?
    let launchctlStatus: Int32?
    let launchctlOutput: String?
    let whoStatus: Int32?
    let whoOutput: String?
    let consoleDeviceOwnerUID: uid_t?
    let processTableOutput: String?
    /// Current session facts from CGSessionCopyCurrentDictionary, when read.
    let currentSessionOnConsole: Bool?
    let currentSessionUserName: String?
    /// loginwindow's own unified-log records, when read.
    let loginwindowLogOutput: String?

    init(targetUserID: uid_t, targetUserName: String, currentUserID: uid_t,
         currentUserName: String, consoleEntries: [ConsoleSessionEntry]?,
         launchctlStatus: Int32?, launchctlOutput: String?, whoStatus: Int32?,
         whoOutput: String?, consoleDeviceOwnerUID: uid_t?,
         processTableOutput: String?, currentSessionOnConsole: Bool? = nil,
         currentSessionUserName: String? = nil,
         loginwindowLogOutput: String? = nil) {
        self.targetUserID = targetUserID
        self.targetUserName = targetUserName
        self.currentUserID = currentUserID
        self.currentUserName = currentUserName
        self.consoleEntries = consoleEntries
        self.launchctlStatus = launchctlStatus
        self.launchctlOutput = launchctlOutput
        self.whoStatus = whoStatus
        self.whoOutput = whoOutput
        self.consoleDeviceOwnerUID = consoleDeviceOwnerUID
        self.processTableOutput = processTableOutput
        self.currentSessionOnConsole = currentSessionOnConsole
        self.currentSessionUserName = currentSessionUserName
        self.loginwindowLogOutput = loginwindowLogOutput
    }
}

/// Identity of the session a logout was requested for. A native fallback must
/// match it, so a session that already logged out (or a fresh login) is never
/// targeted by a later request.
struct LogoutSessionFingerprint: Equatable {
    let userID: uid_t
    let guiDomain: LaunchctlDomainState
    let loginwindowPID: Int32?
    let targetOffConsole: Bool
    let targetListedByWho: Bool

    init(evidence: LogoutEvidence) {
        userID = evidence.targetUserID
        if let status = evidence.launchctlStatus, let output = evidence.launchctlOutput {
            guiDomain = FixedResolutionGuard.launchctlDomain(status: status, output: output)
        } else {
            guiDomain = .unknown
        }
        loginwindowPID = LogoutCoordinator.loginwindowPID(evidence.processTableOutput,
                                                          userID: evidence.targetUserID)
        targetOffConsole = evidence.consoleEntries?.contains { entry in
            guard entry.onConsole == false else { return false }
            if let userID = entry.userID, userID == evidence.targetUserID { return true }
            guard let name = entry.userName, !name.isEmpty,
                  !evidence.targetUserName.isEmpty else { return false }
            return name.caseInsensitiveCompare(evidence.targetUserName) == .orderedSame
        } ?? false
        targetListedByWho = evidence.whoOutput.map {
            FixedResolutionGuard.whoLists($0, user: evidence.targetUserName)
        } ?? false
    }

    /// At least one source positively names the target’s session. Absence of
    /// evidence is not a session.
    var hasPositiveTargetSession: Bool {
        guiDomain == .exists || loginwindowPID != nil
            || targetOffConsole || targetListedByWho
    }
}

/// What the bounded completion check has proven so far.
enum LogoutCompletionState: Equatable {
    case confirmed
    case stillSignedIn(String)
    case unknown(String)
}

enum LogoutTrackerOutcome: Equatable {
    case pending
    case confirmed
    case unconfirmed
}

/// Bounds how long a logout is watched. One sample per second.
struct LogoutCompletionTracker: Equatable {
    /// macOS shows a 60-second logout countdown, and the live trial only saw
    /// LogoutComplete at 66.5s. 120 samples keeps watching well past both
    /// while still bounding a session that never finishes logging out.
    static let defaultLimit = 120
    let limit: Int
    private(set) var samples = 0

    init(limit: Int = LogoutCompletionTracker.defaultLimit) {
        self.limit = max(1, limit)
    }

    mutating func observe(_ state: LogoutCompletionState) -> LogoutTrackerOutcome {
        switch state {
        case .confirmed:
            return .confirmed
        case .stillSignedIn, .unknown:
            samples += 1
            return samples >= limit ? .unconfirmed : .pending
        }
    }
}

/// One logout per account: a second disconnect, a close during a disconnect,
/// or a reopen can never start a second request.
struct LogoutAttemptRegistry: Equatable {
    private(set) var userIDs: Set<uid_t> = []

    mutating func begin(_ userID: uid_t) -> Bool {
        userIDs.insert(userID).inserted
    }

    mutating func end(_ userID: uid_t) {
        userIDs.remove(userID)
    }

    func contains(_ userID: uid_t) -> Bool {
        userIDs.contains(userID)
    }
}

/// How the native helper finished, classified for the user.
enum LogoutNativeOutcome: Equatable {
    case requested
    case refused(String)
    case canceled
    case automationDenied(String)
    case timedOut(String)
    case failed(String)
}

struct LogoutCoordinator {
    /// The one guard every logout path runs immediately before sending.
    static func startDecision(optIn: Bool, evidence: LogoutEvidence) -> LogoutStartDecision {
        guard optIn else { return .optOut }
        switch LogoutGuard.precheck(targetUserID: evidence.targetUserID,
                                    currentUserID: evidence.currentUserID,
                                    consoleEntries: evidence.consoleEntries) {
        case .refuse(let message):
            return .refuse(message)
        case .request:
            break
        }
        switch accountState(evidence) {
        case .loggedOut:
            return .alreadySignedOut
        case .unknown:
            return .refuse("RmacDP can’t confirm that \(evidence.targetUserName) is signed in away from the physical display, so it won’t log the account out.")
        case .loggedIn:
            let fingerprint = LogoutSessionFingerprint(evidence: evidence)
            guard fingerprint.hasPositiveTargetSession else {
                return .refuse("RmacDP can’t confirm \(evidence.targetUserName)’s session, so it won’t log the account out.")
            }
            return .request(fingerprint)
        }
    }

    /// Completion needs positive evidence from the independent live sources
    /// behind `accountSession`; the loginwindow table alone never confirms.
    static func completion(evidence: LogoutEvidence) -> LogoutCompletionState {
        switch accountState(evidence) {
        case .loggedOut:
            return .confirmed
        case .loggedIn:
            return .stillSignedIn("\(evidence.targetUserName) is still signed in.")
        case .unknown:
            if let status = evidence.launchctlStatus, let output = evidence.launchctlOutput,
               FixedResolutionGuard.launchctlDomain(status: status, output: output) == .denied {
                return .unknown("RmacDP isn’t allowed to read \(evidence.targetUserName)’s session.")
            }
            if evidence.launchctlStatus == nil || evidence.whoStatus == nil
                || evidence.processTableOutput == nil {
                return .unknown("RmacDP couldn’t read \(evidence.targetUserName)’s session.")
            }
            return .unknown("RmacDP can’t confirm yet whether \(evidence.targetUserName) is signed out.")
        }
    }

    /// A fallback may only target the exact session the first request named.
    /// A different loginwindow PID, a vanished domain, or a signed-out target
    /// all refuse.
    static func fallbackMatches(_ expected: LogoutSessionFingerprint,
                                _ current: LogoutSessionFingerprint) -> Bool {
        guard expected.userID == current.userID,
              let expectedPID = expected.loginwindowPID,
              let currentPID = current.loginwindowPID else { return false }
        guard expectedPID == currentPID, current.guiDomain == expected.guiDomain else { return false }
        switch current.guiDomain {
        case .exists: return true
        case .denied:
            // Cross-user launchctl can deny inspection. Require both independent
            // off-console readings and the unchanged loginwindow PID. The
            // privileged helper still requires a live GUI domain itself.
            return expected.targetOffConsole && current.targetOffConsole
        default: return false
        }
    }

    /// Parses `ps -axo uid=,pid=,comm=` for the target’s loginwindow PID.
    static func loginwindowPID(_ output: String?, userID: uid_t) -> Int32? {
        guard let output else { return nil }
        for line in output.split(separator: "\n") {
            let parts = line.split(separator: " ", omittingEmptySubsequences: true)
            guard parts.count >= 3,
                  let uid = uid_t(String(parts[0])),
                  let pid = Int32(String(parts[1])) else { continue }
            let comm = parts.dropFirst(2).joined(separator: " ")
            guard comm.split(separator: "/").last.map(String.init) == "loginwindow" else {
                continue
            }
            if uid == userID { return pid }
        }
        return nil
    }

    static func nativeOutcome(status: Int32, detail: String) -> LogoutNativeOutcome {
        let text = detail.trimmingCharacters(in: .whitespacesAndNewlines)
        if status == 0 { return .requested }
        if text.contains("-128")
            || text.localizedCaseInsensitiveContains("User canceled")
            || text.localizedCaseInsensitiveContains("User cancelled") {
            return .canceled
        }
        if text.localizedCaseInsensitiveContains("a password is required")
            || text.localizedCaseInsensitiveContains("not allowed to execute") {
            return .failed("Open Logout Setup and repair the helper for this account.")
        }
        if text.contains("-1743")
            || text.localizedCaseInsensitiveContains("not authorized")
            || text.localizedCaseInsensitiveContains("Apple events")
            || text.localizedCaseInsensitiveContains("automation") {
            return .automationDenied(text)
        }
        if text.localizedCaseInsensitiveContains("Timed out waiting") {
            return .timedOut(text)
        }
        if status == LogoutGuard.refusedStatus {
            return .refused(text.isEmpty ? "the logout was refused." : text)
        }
        return .failed(text.isEmpty ? "the helper is not installed." : text)
    }

    static func nativeMessage(_ outcome: LogoutNativeOutcome, username: String) -> String {
        let name = username.isEmpty ? "the account" : username
        switch outcome {
        case .requested:
            return "Asked \(name) to log out. macOS finishes the logout."
        case .refused(let detail):
            return "Kept \(name) signed in: \(detail)"
        case .canceled:
            return "Closed \(name)’s desktop. Kept \(name) signed in."
        case .automationDenied:
            return "Closed \(name)’s desktop. Kept \(name) signed in: macOS denied Automation permission for the logout agent. Allow it in System Settings → Privacy & Security → Automation."
        case .timedOut(let detail):
            return "Closed \(name)’s desktop. Kept \(name) signed in: the logout agent didn’t answer. \(detail)"
        case .failed(let detail):
            return "Closed \(name)’s desktop. Could not request a logout: \(detail)"
        }
    }

    private static func accountState(_ evidence: LogoutEvidence) -> AccountSessionState {
        FixedResolutionGuard.accountSession(
            whoStatus: evidence.whoStatus, whoOutput: evidence.whoOutput,
            launchctlStatus: evidence.launchctlStatus, launchctlOutput: evidence.launchctlOutput,
            consoleEntries: evidence.consoleEntries,
            consoleDeviceOwnerUID: evidence.consoleDeviceOwnerUID,
            processTableOutput: evidence.processTableOutput,
            currentUserName: evidence.currentUserName,
            currentUserID: evidence.currentUserID,
            targetUserName: evidence.targetUserName,
            targetUserID: evidence.targetUserID,
            currentSessionOnConsole: evidence.currentSessionOnConsole,
            currentSessionUserName: evidence.currentSessionUserName,
            loginwindowLogOutput: evidence.loginwindowLogOutput)
    }
}

/// Whether an explicit Log Out & Reconnect may be offered after the fixed
/// resolution guard refused. The offer never weakens a logout protection.
enum LogoutReconnectDecision: Equatable {
    case notNeeded
    case offer(LogoutSessionFingerprint)
    case refuse(String)
    case alreadyInFlight
}

/// What may happen after a logout that was started from an offer.
enum LogoutReconnectOutcome: Equatable {
    case reconnect
    case wait
    case cancel(String)
}

/// Remembers the session an offer was shown for, so the same session is never
/// prompted twice. Identity uses only stable fields: stale who/console readings
/// may change while the session stays the same. A new login has a new PID or
/// GUI domain and may be offered again.
struct LogoutReconnectOfferRegistry: Equatable {
    private var offeredUserID: uid_t?
    private var offeredDomain: LaunchctlDomainState?
    private var offeredPID: Int32?

    func shouldOffer(_ fingerprint: LogoutSessionFingerprint) -> Bool {
        offeredUserID != fingerprint.userID
            || offeredDomain != fingerprint.guiDomain
            || offeredPID != fingerprint.loginwindowPID
    }

    mutating func markOffered(_ fingerprint: LogoutSessionFingerprint) {
        offeredUserID = fingerprint.userID
        offeredDomain = fingerprint.guiDomain
        offeredPID = fingerprint.loginwindowPID
    }

    mutating func clear() {
        offeredUserID = nil
        offeredDomain = nil
        offeredPID = nil
    }
}

extension LogoutSessionFingerprint {
    /// A live GUI session needs a GUI domain or a loginwindow process. Stale
    /// post-logout records (a `who` console line, an off-console SessionInfo
    /// entry) can outlive a clean logout and are never treated as a login.
    var hasLiveTargetSession: Bool {
        guiDomain == .exists || loginwindowPID != nil
    }
}

extension LogoutCoordinator {
    /// Offers Log Out & Reconnect only for a live, readable, non-console
    /// target session that passes every existing logout protection.
    static func reconnectDecision(evidence: LogoutEvidence,
                                  inFlight: Bool) -> LogoutReconnectDecision {
        guard !inFlight else { return .alreadyInFlight }
        switch LogoutGuard.precheck(targetUserID: evidence.targetUserID,
                                    currentUserID: evidence.currentUserID,
                                    consoleEntries: evidence.consoleEntries) {
        case .refuse(let message):
            return .refuse(message)
        case .request:
            break
        }
        switch accountState(evidence) {
        case .loggedOut:
            return .notNeeded
        case .unknown:
            return .refuse("RmacDP can’t confirm \(evidence.targetUserName)’s session, so it won’t offer to log the account out.")
        case .loggedIn:
            let fingerprint = LogoutSessionFingerprint(evidence: evidence)
            guard fingerprint.hasLiveTargetSession else {
                return .refuse("RmacDP can’t confirm \(evidence.targetUserName)’s live session, so it won’t offer to log the account out.")
            }
            return .offer(fingerprint)
        }
    }

    /// After a verified logout, exactly one reconnect is allowed, and only for
    /// the same target and display configuration. A live target session now is
    /// a new login, never the session that was logged out.
    static func reconnectOutcome(expected: LogoutSessionFingerprint,
                                 current: LogoutSessionFingerprint,
                                 completion: LogoutCompletionState,
                                 sameTarget: Bool,
                                 sameConfiguration: Bool) -> LogoutReconnectOutcome {
        guard sameTarget, sameConfiguration else {
            return .cancel("RmacDP didn’t reconnect: the account or display settings changed while logging out.")
        }
        guard expected.userID == current.userID else {
            return .cancel("RmacDP didn’t reconnect: the account changed while logging out.")
        }
        guard !current.hasLiveTargetSession else {
            return .cancel("RmacDP didn’t reconnect: the account signed in again while logging out.")
        }
        guard completion == .confirmed else { return .wait }
        return .reconnect
    }
}
// END logout-coordinator-core

// BEGIN foreign-input-translator
/// Pure Foundation-only translation for cross-user synthetic input intercepted
/// by `ForeignInputShield`. Compiles standalone for offline Swift unit tests.
enum ForeignInputEvent: Equatable {
    case mouse(x: Int, y: Int, mask: Int)
    case key(keysym: UInt32, down: Bool)
    case scroll(x: Int, y: Int, dx: Int, dy: Int)

    /// Sorted-key JSON equivalents without Foundation dictionary/serialization
    /// allocation on the CGEventTap hot path. All fields are integers or Bool.
    func jsonString() -> String? {
        switch self {
        case .mouse(let x, let y, let mask):
            return "{\"kind\":\"mouse\",\"mask\":\(mask),\"x\":\(x),\"y\":\(y)}"
        case .key(let keysym, let down):
            return "{\"down\":\(down ? "true" : "false"),\"keysym\":\(keysym),\"kind\":\"key\"}"
        case .scroll(let x, let y, let dx, let dy):
            return "{\"dx\":\(dx),\"dy\":\(dy),\"kind\":\"scroll\",\"x\":\(x),\"y\":\(y)}"
        }
    }
}

struct ForeignInputTranslator {
    enum MouseAction {
        case leftDown, leftUp, leftDragged
        case rightDown, rightUp, rightDragged
        case otherDown, otherUp, otherDragged
        case moved
    }

    // CGEventFlags raw masks (copied as UInt64 so this block stays Foundation-only).
    static let flagAlphaShift: UInt64 = 0x00010000
    static let flagShift: UInt64      = 0x00020000
    static let flagControl: UInt64    = 0x00040000
    static let flagAlternate: UInt64  = 0x00080000
    static let flagCommand: UInt64    = 0x00100000

    private var buttonMasks: [uid_t: Int] = [:]
    private var lastMousePosition: [uid_t: (x: Int, y: Int)] = [:]
    private var activeKeysyms: [uid_t: [Int64: UInt32]] = [:]
    private var modifierDown: [uid_t: Set<Int64>] = [:]

    static func shouldDrop(sourcePID: Int64, sourceUID: Int64, currentUID: uid_t) -> Bool {
        sourcePID > 0 && sourceUID > 0 && sourceUID != Int64(currentUID)
    }

    mutating func reset(uid: uid_t) {
        buttonMasks.removeValue(forKey: uid)
        lastMousePosition.removeValue(forKey: uid)
        activeKeysyms.removeValue(forKey: uid)
        modifierDown.removeValue(forKey: uid)
    }

    mutating func resetAll() {
        buttonMasks.removeAll()
        lastMousePosition.removeAll()
        activeKeysyms.removeAll()
        modifierDown.removeAll()
    }

    /// Returns release events for every currently held key, modifier, and mouse
    /// button for `uid`, then clears that `uid`'s tracked state.
    mutating func drainReleaseEvents(for uid: uid_t) -> [ForeignInputEvent] {
        var releases: [ForeignInputEvent] = []
        if let keys = activeKeysyms.removeValue(forKey: uid) {
            for keysym in keys.values.sorted() {
                releases.append(.key(keysym: keysym, down: false))
            }
        }
        if let mods = modifierDown.removeValue(forKey: uid) {
            for keyCode in mods.sorted() {
                if let keysym = Self.keysym(forKeyCode: keyCode, shift: false) {
                    releases.append(.key(keysym: keysym, down: false))
                }
            }
        }
        if let mask = buttonMasks.removeValue(forKey: uid), mask != 0 {
            let pos = lastMousePosition[uid] ?? (x: 0, y: 0)
            releases.append(.mouse(x: pos.x, y: pos.y, mask: 0))
        }
        lastMousePosition.removeValue(forKey: uid)
        return releases
    }

    /// Returns release events grouped by UID for all tracked accounts and clears state.
    mutating func drainAllReleaseEvents() -> [uid_t: [ForeignInputEvent]] {
        let uids = Set(activeKeysyms.keys)
            .union(modifierDown.keys)
            .union(buttonMasks.keys)
        var result: [uid_t: [ForeignInputEvent]] = [:]
        for uid in uids {
            let events = drainReleaseEvents(for: uid)
            if !events.isEmpty {
                result[uid] = events
            }
        }
        return result
    }

    /// Tracks per-UID mouse button state in ARD/macOS bit order:
    /// bit 0 = left, bit 1 = right, bit 2 = middle/other.
    mutating func translateMouse(uid: uid_t, action: MouseAction, x: Double, y: Double) -> ForeignInputEvent {
        var mask = buttonMasks[uid] ?? 0
        switch action {
        case .leftDown:     mask |= 0x01
        case .leftUp:       mask &= ~0x01
        case .leftDragged:  mask |= 0x01
        case .rightDown:    mask |= 0x02
        case .rightUp:      mask &= ~0x02
        case .rightDragged: mask |= 0x02
        case .otherDown:    mask |= 0x04
        case .otherUp:      mask &= ~0x04
        case .otherDragged: mask |= 0x04
        case .moved:        break
        }
        buttonMasks[uid] = mask
        let rx = Int(x.rounded())
        let ry = Int(y.rounded())
        lastMousePosition[uid] = (x: rx, y: ry)
        return .mouse(x: rx, y: ry, mask: mask)
    }

    mutating func translateKey(uid: uid_t, keyCode: Int64, down: Bool, flagsRaw: UInt64) -> ForeignInputEvent? {
        let shift = (flagsRaw & Self.flagShift) != 0
        if down {
            guard let keysym = Self.keysym(forKeyCode: keyCode, shift: shift) else {
                return nil
            }
            activeKeysyms[uid, default: [:]][keyCode] = keysym
            return .key(keysym: keysym, down: true)
        }
        if let active = activeKeysyms[uid]?.removeValue(forKey: keyCode) {
            return .key(keysym: active, down: false)
        }
        guard let keysym = Self.keysym(forKeyCode: keyCode, shift: shift) else {
            return nil
        }
        return .key(keysym: keysym, down: false)
    }

    mutating func translateFlagsChanged(uid: uid_t, keyCode: Int64, flagsRaw: UInt64) -> [ForeignInputEvent] {
        // Caps Lock toggles on press in X11/ARD; emit press + release pair.
        if keyCode == 0x39 {
            return [
                .key(keysym: 0xFFE5, down: true),
                .key(keysym: 0xFFE5, down: false),
            ]
        }
        let mapping: (keysym: UInt32, flag: UInt64)?
        switch keyCode {
        case 0x38: mapping = (0xFFE1, Self.flagShift)      // Left Shift
        case 0x3C: mapping = (0xFFE2, Self.flagShift)      // Right Shift
        case 0x3B: mapping = (0xFFE3, Self.flagControl)    // Left Control
        case 0x3E: mapping = (0xFFE4, Self.flagControl)    // Right Control
        case 0x3A: mapping = (0xFFE9, Self.flagAlternate)  // Left Option/Alt
        case 0x3D: mapping = (0xFFEA, Self.flagAlternate)  // Right Option/Alt
        case 0x37: mapping = (0xFFEB, Self.flagCommand)    // Left Command/Super
        case 0x36: mapping = (0xFFEC, Self.flagCommand)    // Right Command/Super
        default:   mapping = nil
        }
        guard let mapping else { return [] }
        var held = modifierDown[uid, default: []]
        if held.contains(keyCode) {
            held.remove(keyCode)
            modifierDown[uid] = held
            return [.key(keysym: mapping.keysym, down: false)]
        }
        // Only treat as pressed if the corresponding aggregate flag is set
        // (avoids inverting state if a modifier was already held at startup).
        if (flagsRaw & mapping.flag) != 0 {
            held.insert(keyCode)
            modifierDown[uid] = held
            return [.key(keysym: mapping.keysym, down: true)]
        }
        return [.key(keysym: mapping.keysym, down: false)]
    }

    func translateScroll(x: Double, y: Double, dx: Int64, dy: Int64) -> ForeignInputEvent {
        .scroll(x: Int(x.rounded()), y: Int(y.rounded()), dx: Int(dx), dy: Int(dy))
    }

    /// Maps macOS ANSI virtual keycodes (`kVK_*`) to X11 keysyms for RFB.
    static func keysym(forKeyCode keyCode: Int64, shift: Bool = false) -> UInt32? {
        switch keyCode {
        // Letters (ANSI)
        case 0x00: return shift ? 0x41 : 0x61 // A
        case 0x0B: return shift ? 0x42 : 0x62 // B
        case 0x08: return shift ? 0x43 : 0x63 // C
        case 0x02: return shift ? 0x44 : 0x64 // D
        case 0x0E: return shift ? 0x45 : 0x65 // E
        case 0x03: return shift ? 0x46 : 0x66 // F
        case 0x05: return shift ? 0x47 : 0x67 // G
        case 0x04: return shift ? 0x48 : 0x68 // H
        case 0x22: return shift ? 0x49 : 0x69 // I
        case 0x26: return shift ? 0x4A : 0x6A // J
        case 0x28: return shift ? 0x4B : 0x6B // K
        case 0x25: return shift ? 0x4C : 0x6C // L
        case 0x2E: return shift ? 0x4D : 0x6D // M
        case 0x2D: return shift ? 0x4E : 0x6E // N
        case 0x1F: return shift ? 0x4F : 0x6F // O
        case 0x23: return shift ? 0x50 : 0x70 // P
        case 0x0C: return shift ? 0x51 : 0x71 // Q
        case 0x0F: return shift ? 0x52 : 0x72 // R
        case 0x01: return shift ? 0x53 : 0x73 // S
        case 0x11: return shift ? 0x54 : 0x74 // T
        case 0x20: return shift ? 0x55 : 0x75 // U
        case 0x09: return shift ? 0x56 : 0x76 // V
        case 0x0D: return shift ? 0x57 : 0x77 // W
        case 0x07: return shift ? 0x58 : 0x78 // X
        case 0x10: return shift ? 0x59 : 0x79 // Y
        case 0x06: return shift ? 0x5A : 0x7A // Z
        // Digits (ANSI top row)
        case 0x1D: return shift ? 0x29 : 0x30 // 0 / )
        case 0x12: return shift ? 0x21 : 0x31 // 1 / !
        case 0x13: return shift ? 0x40 : 0x32 // 2 / @
        case 0x14: return shift ? 0x23 : 0x33 // 3 / #
        case 0x15: return shift ? 0x24 : 0x34 // 4 / $
        case 0x17: return shift ? 0x25 : 0x35 // 5 / %
        case 0x16: return shift ? 0x5E : 0x36 // 6 / ^
        case 0x1A: return shift ? 0x26 : 0x37 // 7 / &
        case 0x1C: return shift ? 0x2A : 0x38 // 8 / *
        case 0x19: return shift ? 0x28 : 0x39 // 9 / (
        // Punctuation (ANSI)
        case 0x1B: return shift ? 0x5F : 0x2D // - / _
        case 0x18: return shift ? 0x2B : 0x3D // = / +
        case 0x21: return shift ? 0x7B : 0x5B // [ / {
        case 0x1E: return shift ? 0x7D : 0x5D // ] / }
        case 0x2A: return shift ? 0x7C : 0x5C // \ / |
        case 0x29: return shift ? 0x3A : 0x3B // ; / :
        case 0x27: return shift ? 0x22 : 0x27 // ' / "
        case 0x2B: return shift ? 0x3C : 0x2C // , / <
        case 0x2F: return shift ? 0x3E : 0x2E // . / >
        case 0x2C: return shift ? 0x3F : 0x2F // / / ?
        case 0x32: return shift ? 0x7E : 0x60 // ` / ~
        // Control & navigation
        case 0x24: return 0xFF0D // Return
        case 0x30: return 0xFF09 // Tab
        case 0x31: return 0x0020 // Space
        case 0x33: return 0xFF08 // BackSpace
        case 0x35: return 0xFF1B // Escape
        case 0x75: return 0xFFFF // Forward Delete
        case 0x73: return 0xFF50 // Home
        case 0x77: return 0xFF57 // End
        case 0x74: return 0xFF55 // Page Up
        case 0x79: return 0xFF56 // Page Down
        case 0x7B: return 0xFF51 // Left
        case 0x7C: return 0xFF53 // Right
        case 0x7D: return 0xFF54 // Down
        case 0x7E: return 0xFF52 // Up
        // Function keys
        case 0x7A: return 0xFFBE // F1
        case 0x78: return 0xFFBF // F2
        case 0x63: return 0xFFC0 // F3
        case 0x76: return 0xFFC1 // F4
        case 0x60: return 0xFFC2 // F5
        case 0x61: return 0xFFC3 // F6
        case 0x62: return 0xFFC4 // F7
        case 0x64: return 0xFFC5 // F8
        case 0x65: return 0xFFC6 // F9
        case 0x6D: return 0xFFC7 // F10
        case 0x67: return 0xFFC8 // F11
        case 0x6F: return 0xFFC9 // F12
        // Numpad
        case 0x52: return 0xFFB0 // KP_0
        case 0x53: return 0xFFB1 // KP_1
        case 0x54: return 0xFFB2 // KP_2
        case 0x55: return 0xFFB3 // KP_3
        case 0x56: return 0xFFB4 // KP_4
        case 0x57: return 0xFFB5 // KP_5
        case 0x58: return 0xFFB6 // KP_6
        case 0x59: return 0xFFB7 // KP_7
        case 0x5B: return 0xFFB8 // KP_8
        case 0x5C: return 0xFFB9 // KP_9
        case 0x41: return 0xFFAE // KP_Decimal
        case 0x43: return 0xFFAA // KP_Multiply
        case 0x45: return 0xFFAB // KP_Add
        case 0x4B: return 0xFFAF // KP_Divide
        case 0x4E: return 0xFFAD // KP_Subtract
        case 0x4C: return 0xFF8D // KP_Enter
        case 0x51: return 0xFFBD // KP_Equal
        // Modifiers
        case 0x38: return 0xFFE1 // Shift_L
        case 0x3C: return 0xFFE2 // Shift_R
        case 0x3B: return 0xFFE3 // Control_L
        case 0x3E: return 0xFFE4 // Control_R
        case 0x39: return 0xFFE5 // Caps_Lock
        case 0x3A: return 0xFFE9 // Alt_L
        case 0x3D: return 0xFFEA // Alt_R
        case 0x37: return 0xFFEB // Super_L (Command)
        case 0x36: return 0xFFEC // Super_R (Command)
        default:   return nil
        }
    }
}
// END foreign-input-translator

/// HID-level CGEventTap (with session-tap fallback) running on a dedicated
/// high-priority runloop thread. Drops synthetic keyboard/mouse events
/// originating from another macOS user account (e.g. a macro running in `test`
/// calling `CGEventPost(kCGHIDEventTap, ...)`) BEFORE WindowServer merges them
/// into the shared HID button/key state, and forwards them in batches over
/// RmacDP's RFB connection into that account's remote desktop viewer. Because
/// Apple's ScreensharingAgent injects RFB events with `kCGSessionEventTap`,
/// forwarded events stay inside the remote session and never loop back.
final class ForeignInputShield {
    /// Upper bound on waiting for CGEvent.tapCreate before returning to the UI.
    private static let startTimeout: TimeInterval = 0.5
    private let stateLock = NSLock()
    private var tap: CFMachPort?
    private var runLoopSource: CFRunLoopSource?
    private var tapRunLoop: CFRunLoop?
    private var tapThread: Thread?
    private var cancelled = false
    private var tapStartGeneration = 0
    private let currentUID = getuid()
    private var prompted = false
    private var translator = ForeignInputTranslator()
    private var pendingByUID: [uid_t: [String]] = [:]
    private var drainScheduled = false
    private var focusedViewerUID: uid_t?
    private var interceptedLocalKeyCodes: Set<Int64> = []
    // F1–F12 presses already forwarded to a viewer, so their release goes to the
    // same account even if focus or the forwarding toggle changes first.
    private var forwardedKeyPresses: [Int64: (uid: uid_t, keysym: UInt32)] = [:]

    // Remember the physical modifier separately from the one held over RFB.
    private var switcher: (uid: uid_t, trigger: CGEventFlags, remoteKey: UInt32)?
    private var shortcutsEnabled = true

    var forwardFocusedShortcuts: Bool {
        get {
            stateLock.lock()
            defer { stateLock.unlock() }
            return shortcutsEnabled
        }
        set {
            stateLock.lock()
            shortcutsEnabled = newValue
            if !newValue {
                releaseSwitcherLocked()
                releaseFunctionKeysLocked()
            }
            stateLock.unlock()
        }
    }

    /// Invoked asynchronously on the main queue with `(sourceUID, jsonArrayPayload)`
    /// for each batch of dropped foreign events that have an RFB translation.
    var onForwardBatch: ((uid_t, String) -> Void)?
    /// Invoked on the main queue when ⌘V is pressed inside a focused viewer.
    var onPasteShortcut: ((uid_t) -> Void)?
    /// Invoked on the main queue after the event tap stops (for example when
    /// Accessibility is revoked or the tap is disabled), so the launcher can
    /// stop showing a shield state that is no longer true.
    var onStop: (() -> Void)?

    func setFocusedViewerUID(_ uid: uid_t?) {
        stateLock.lock()
        if uid != focusedViewerUID {
            releaseSwitcherLocked()
            releaseFunctionKeysLocked()
            interceptedLocalKeyCodes.removeAll()
        }
        focusedViewerUID = uid
        stateLock.unlock()
    }

    // Don’t rely on a physical key-up arriving after a focus change or pause.
    private var releasedFunctionKeys = Set<Int64>()
    private func releaseFunctionKeysLocked() {
        for (id, press) in forwardedKeyPresses {
            releasedFunctionKeys.insert(id)
            sendRemoteFunctionKey(uid: press.uid, keysym: press.keysym,
                                  down: false, requireActive: false)
        }
        forwardedKeyPresses.removeAll()
    }

    private func releaseSwitcherLocked() {
        guard let held = switcher else { return }
        switcher = nil
        DispatchQueue.main.async { [weak self] in
            self?.onForwardBatch?(held.uid, "[{\"kind\":\"key\",\"keysym\":\(held.remoteKey),\"down\":false}]")
        }
    }

    var isActive: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return tap != nil
    }

    /// True when the active tap is `.cghidEventTap` (requires Input Monitoring)
    /// and false when it fell back to `.cgSessionEventTap`. Backed by an
    /// associated object so start()/stop() slices compile in offline test stubs.
    private static let hidTapKey = UnsafeRawPointer(bitPattern: 0x524D4143)!
    private(set) var usingHIDTap: Bool {
        get { (objc_getAssociatedObject(self, Self.hidTapKey) as? NSNumber)?.boolValue ?? false }
        set { objc_setAssociatedObject(self, Self.hidTapKey, NSNumber(value: newValue), .OBJC_ASSOCIATION_RETAIN) }
    }

    static func shouldDrop(sourcePID: Int64, sourceUID: Int64, currentUID: uid_t) -> Bool {
        ForeignInputTranslator.shouldDrop(sourcePID: sourcePID, sourceUID: sourceUID, currentUID: currentUID)
    }

    /// CGEventSourceUserID is an Int64, but uid_t is UInt32. WindowServer can
    /// report out-of-band values (such as -2 for external events), so reject
    /// anything outside UInt32 before converting instead of trapping.
    static func validSourceUID(_ sourceUID: Int64) -> uid_t? {
        guard sourceUID >= 0, sourceUID <= Int64(UInt32.max) else { return nil }
        return uid_t(sourceUID)
    }

    func reset(uid: uid_t) {
        stateLock.lock()
        let releases = translator.drainReleaseEvents(for: uid)
        pendingByUID.removeValue(forKey: uid)
        stateLock.unlock()
        flushReleaseEvents([uid: releases])
    }

    func resetAll() {
        stateLock.lock()
        let releases = translator.drainAllReleaseEvents()
        pendingByUID.removeAll()
        stateLock.unlock()
        flushReleaseEvents(releases)
    }

    private func flushReleaseEvents(_ releases: [uid_t: [ForeignInputEvent]]) {
        let nonEmpty = releases.compactMap { uid, events -> (uid_t, String)? in
            let encoded = events.compactMap { $0.jsonString() }
            guard !encoded.isEmpty else { return nil }
            return (uid, "[" + encoded.joined(separator: ",") + "]")
        }
        guard !nonEmpty.isEmpty else { return }
        DispatchQueue.main.async { [weak self] in
            guard let forward = self?.onForwardBatch else { return }
            for (uid, jsonArray) in nonEmpty {
                forward(uid, jsonArray)
            }
        }
    }

    @discardableResult
    func start(promptForAccessibility: Bool) -> Bool {
        if isActive { return true }
        stateLock.lock()
        // A previous failed attempt or stop() must not poison a retry. Give
        // this attempt its own generation so an older worker can never install
        // its tap after a newer start()/stop().
        cancelled = false
        tapStartGeneration += 1
        let attemptGeneration = tapStartGeneration
        stateLock.unlock()
        let mask: CGEventMask =
            (1 << CGEventType.keyDown.rawValue) |
            (1 << CGEventType.keyUp.rawValue) |
            (1 << CGEventType.flagsChanged.rawValue) |
            (1 << CGEventType.mouseMoved.rawValue) |
            (1 << CGEventType.leftMouseDown.rawValue) |
            (1 << CGEventType.leftMouseUp.rawValue) |
            (1 << CGEventType.leftMouseDragged.rawValue) |
            (1 << CGEventType.rightMouseDown.rawValue) |
            (1 << CGEventType.rightMouseUp.rawValue) |
            (1 << CGEventType.rightMouseDragged.rawValue) |
            (1 << CGEventType.otherMouseDown.rawValue) |
            (1 << CGEventType.otherMouseUp.rawValue) |
            (1 << CGEventType.otherMouseDragged.rawValue) |
            (1 << CGEventType.scrollWheel.rawValue)

        let callback: CGEventTapCallBack = { _, type, event, userInfo in
            guard let userInfo else { return Unmanaged.passUnretained(event) }
            let shield = Unmanaged<ForeignInputShield>.fromOpaque(userInfo).takeUnretainedValue()
            if type == .tapDisabledByUserInput {
                // System Settings or the user revoked/disabled the tap — never
                // fight WindowServer by re-enabling it. Tear down cleanly.
                DispatchQueue.main.async { [weak shield] in
                    shield?.stop()
                }
                return Unmanaged.passUnretained(event)
            }
            if type == .tapDisabledByTimeout {
                if AXIsProcessTrusted() {
                    shield.reenableTap()
                } else {
                    DispatchQueue.main.async { [weak shield] in
                        shield?.stop()
                    }
                }
                return Unmanaged.passUnretained(event)
            }
            let srcPID = event.getIntegerValueField(.eventSourceUnixProcessID)
            let srcUID = event.getIntegerValueField(.eventSourceUserID)
            if ForeignInputShield.shouldDrop(sourcePID: srcPID, sourceUID: srcUID,
                                             currentUID: shield.currentUID) {
                guard let uid = ForeignInputShield.validSourceUID(srcUID) else {
                    return nil
                }
                shield.enqueueForeignEvent(type: type, event: event, uid: uid)
                return nil
            }
            if shield.handleFocusedViewerShortcut(type: type, event: event) {
                return nil
            }
            return Unmanaged.passUnretained(event)
        }

        let ready = DispatchSemaphore(value: 0)

        let thread = Thread { [weak self] in
            guard let self else {
                ready.signal()
                return
            }
            let userInfo = Unmanaged.passUnretained(self).toOpaque()
            // Prefer .cghidEventTap so leaked kCGHIDEventTap clicks/keys are
            // dropped before mutating WindowServer's shared HID button state.
            var hidTapFailed = false
            let created = CGEvent.tapCreate(
                tap: .cghidEventTap,
                place: .headInsertEventTap,
                options: .defaultTap,
                eventsOfInterest: mask,
                callback: callback,
                userInfo: userInfo
            ) ?? {
                hidTapFailed = true
                return CGEvent.tapCreate(
                    tap: .cgSessionEventTap,
                    place: .headInsertEventTap,
                    options: .defaultTap,
                    eventsOfInterest: mask,
                    callback: callback,
                    userInfo: userInfo
                )
            }()

            guard let created else {
                ready.signal()
                return
            }

            let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, created, 0)
            let runLoop = CFRunLoopGetCurrent()

            // Install atomically only if this attempt is still current. A
            // timeout or stop() racing tap creation invalidates `created`
            // instead of leaving an unmanaged live tap behind.
            stateLock.lock()
            let canInstall = !self.cancelled && self.tapStartGeneration == attemptGeneration
            if canInstall {
                self.tap = created
                self.runLoopSource = source
                self.tapRunLoop = runLoop
                objc_setAssociatedObject(self, UnsafeRawPointer(bitPattern: 0x524D4143)!, NSNumber(value: !hidTapFailed), .OBJC_ASSOCIATION_RETAIN)
            }
            stateLock.unlock()
            if !canInstall {
                CFMachPortInvalidate(created)
                ready.signal()
                return
            }

            CFRunLoopAddSource(runLoop, source, .commonModes)
            CGEvent.tapEnable(tap: created, enable: true)

            ready.signal()
            CFRunLoopRun()
        }
        thread.name = "rmacdp.foreign-input-shield"
        thread.qualityOfService = .userInteractive
        stateLock.lock()
        tapThread = thread
        stateLock.unlock()
        thread.start()
        // Bound the main-thread wait: a stalled CGEvent.tapCreate must never
        // freeze the launcher. If the tap appears later, the thread still
        // installs its run loop source; isActive below reports the result.
        _ = ready.wait(timeout: .now() + Self.startTimeout)

        let started = isActive
        if !started {
            stateLock.lock()
            if self.tapStartGeneration == attemptGeneration {
                self.cancelled = true
            }
            tapThread = nil
            stateLock.unlock()
            if promptForAccessibility && !prompted {
                prompted = true
                let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
                _ = AXIsProcessTrustedWithOptions(opts)
            }
            return false
        }
        return true
    }

    private func reenableTap() {
        stateLock.lock()
        let activeTap = tap
        stateLock.unlock()
        if let activeTap {
            CGEvent.tapEnable(tap: activeTap, enable: true)
        }
    }

    func handleFocusedViewerShortcut(type: CGEventType, event: CGEvent) -> Bool {
        if type == .flagsChanged {
            let flags = event.flags
            stateLock.lock()
            if let held = switcher, !flags.contains(held.trigger) { releaseSwitcherLocked() }
            stateLock.unlock()
            return false
        }

        guard type == .keyDown || type == .keyUp else { return false }
        let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
        stateLock.lock()
        let enabled = shortcutsEnabled
        let targetUID = focusedViewerUID
        let wasIntercepted = interceptedLocalKeyCodes.contains(keyCode)
        stateLock.unlock()

        // Only real F1–F12 key events. Media controls stay local, and the
        // viewer's normal keyboard path retains the physical modifier state.
        if let keysym = ForeignInputTranslator.keysym(forKeyCode: keyCode),
           (0xFFBE...0xFFC9).contains(keysym) {
            return forwardFunctionKey(id: keyCode, keysym: keysym, down: type == .keyDown,
                                      repeating: event.getIntegerValueField(.keyboardEventAutorepeat) != 0)
        }

        if type == .keyUp {
            guard wasIntercepted else { return false }
            stateLock.lock()
            interceptedLocalKeyCodes.remove(keyCode)
            stateLock.unlock()
            return true
        }

        guard enabled, let uid = targetUID else { return false }
        let flags = event.flags
        let hasCmd = flags.contains(.maskCommand)
        let hasOpt = flags.contains(.maskAlternate)
        let hasCtrl = flags.contains(.maskControl)
        let hasShift = flags.contains(.maskShift)

        // Never intercept RmacDP's own Quit (⌘Q) or Disconnect All (⌘⇧D).
        if hasCmd && keyCode == 0x0C { return false }
        if hasCmd && hasShift && keyCode == 0x02 { return false }

        // ⌘V -> sync Mac clipboard then paste on remote desktop.
        if hasCmd && !hasOpt && !hasCtrl && !hasShift && keyCode == 0x09 {
            stateLock.lock()
            interceptedLocalKeyCodes.insert(keyCode)
            stateLock.unlock()
            DispatchQueue.main.async { [weak self] in
                self?.onPasteShortcut?(uid)
            }
            return true
        }

        // Keep the remote switcher open between Tab presses, including reverse steps.
        // Control-Tab cycles tabs inside apps that support it.
        if keyCode == 0x30 && [hasOpt, hasCmd, hasCtrl].filter({ $0 }).count == 1 {
            let trigger: CGEventFlags = hasCtrl ? .maskControl : (hasCmd ? .maskCommand : .maskAlternate)
            let remoteKey: UInt32 = hasCtrl ? 0xFFE3 : 0xFFEB
            stateLock.lock()
            defer { stateLock.unlock() }
            guard shortcutsEnabled, focusedViewerUID == uid else { return false }
            interceptedLocalKeyCodes.insert(keyCode)
            if switcher?.trigger != trigger { releaseSwitcherLocked() }
            let firstTap = switcher == nil
            switcher = (uid, trigger, remoteKey)
            // Queue before unlocking so a fast release cannot overtake the press.
            sendRemoteAppSwitcherStep(uid: uid, firstTap: firstTap, remoteKey: remoteKey,
                                      releaseAltFirst: hasOpt || hasCmd, shift: hasShift)
            return true
        }

        // Translate the physical key once. Shift belongs in the modifier
        // sequence, so e.g. Shift+/ sends Shift and slash rather than '?'.
        guard hasCmd || hasOpt || hasCtrl,
              let keysym = ForeignInputTranslator.keysym(forKeyCode: keyCode) else { return false }
        stateLock.lock()
        defer { stateLock.unlock() }
        guard shortcutsEnabled, focusedViewerUID == uid else { return false }
        releaseSwitcherLocked()
        interceptedLocalKeyCodes.insert(keyCode)
        sendRemoteShortcut(uid: uid, keysym: keysym, flags: flags)
        return true
    }

    private func forwardFunctionKey(id: Int64, keysym: UInt32, down: Bool,
                                    repeating: Bool) -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        if !down {
            if releasedFunctionKeys.remove(id) != nil { return true }
            guard let press = forwardedKeyPresses.removeValue(forKey: id) else { return false }
            sendRemoteFunctionKey(uid: press.uid, keysym: press.keysym,
                                  down: false, requireActive: false)
            return true
        }
        // Holding a macro toggle must not fire it repeatedly or start a second
        // macro after switching windows.
        if forwardedKeyPresses[id] != nil { return true }
        if repeating { return releasedFunctionKeys.contains(id) }
        releasedFunctionKeys.remove(id)
        guard shortcutsEnabled, let uid = focusedViewerUID else { return false }
        forwardedKeyPresses[id] = (uid, keysym)
        sendRemoteFunctionKey(uid: uid, keysym: keysym, down: true, requireActive: true)
        return true
    }

    /// Sends one plain key event. Releases skip the active check so a press
    /// that was forwarded can always be balanced even after focus changes.
    private func sendRemoteFunctionKey(uid: uid_t, keysym: UInt32, down: Bool, requireActive: Bool) {
        let payload = "[{\"kind\":\"key\",\"keysym\":\(keysym),\"down\":\(down)}]"
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if requireActive && !self.shortcutTargetIsActive(uid) { return }
            self.onForwardBatch?(uid, payload)
        }
    }

    private func shortcutTargetIsActive(_ uid: uid_t) -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return shortcutsEnabled && focusedViewerUID == uid
    }

    private func sendRemoteAppSwitcherStep(uid: uid_t, firstTap: Bool, remoteKey: UInt32, releaseAltFirst: Bool, shift: Bool) {
        var downEvents: [String] = []
        if firstTap {
            // noVNC on macOS maps physical Command/Option to Alt or Mode_switch.
            // Clear those before sending the native remote Command chord.
            if releaseAltFirst {
                for key in [0xFFE9, 0xFFEA, 0xFF7E, 0xFE03] {
                    downEvents.append("{\"kind\":\"key\",\"keysym\":\(key),\"down\":false}")
                }
            }
            downEvents.append("{\"kind\":\"key\",\"keysym\":\(remoteKey),\"down\":true}")
        }
        if shift { downEvents.append("{\"kind\":\"key\",\"keysym\":65505,\"down\":true}") }
        downEvents.append("{\"kind\":\"key\",\"keysym\":65289,\"down\":true}")
        var upEvents: [String] = []
        upEvents.append("{\"kind\":\"key\",\"keysym\":65289,\"down\":false}")
        if shift { upEvents.append("{\"kind\":\"key\",\"keysym\":65505,\"down\":false}") }
        let payload = "[" + (downEvents + upEvents).joined(separator: ",") + "]"
        DispatchQueue.main.async { [weak self] in
            guard let self, self.shortcutTargetIsActive(uid) else { return }
            self.onForwardBatch?(uid, payload)
        }
    }

    private func sendRemoteShortcut(uid: uid_t, keysym: UInt32, flags: CGEventFlags) {
        var keys: [UInt32] = []
        if flags.contains(.maskCommand) { keys.append(0xFFEB) }
        if flags.contains(.maskControl) { keys.append(0xFFE3) }
        if flags.contains(.maskAlternate) { keys.append(0xFFE9) }
        if flags.contains(.maskShift) { keys.append(0xFFE1) }
        keys.append(keysym)

        // WebKit can miss key-up while Command is down. Send one balanced
        // batch, including releases for noVNC's remapped Mac modifiers.
        func event(_ key: UInt32, down: Bool) -> String {
            #"{"kind":"key","keysym":\#(key),"down":\#(down)}"#
        }
        var events: [String] = []
        if flags.contains(.maskCommand) || flags.contains(.maskAlternate) {
            events = [0xFFE9, 0xFFEA, 0xFF7E, 0xFE03].map { event($0, down: false) }
        }
        events += keys.map { event($0, down: true) }
        events += keys.reversed().map { event($0, down: false) }
        let payload = "[" + events.joined(separator: ",") + "]"
        DispatchQueue.main.async { [weak self] in
            guard let self, self.shortcutTargetIsActive(uid) else { return }
            self.onForwardBatch?(uid, payload)
        }
    }

    /// Cap pending JSON events per UID while the main queue is busy. Mouse
    /// motion can arrive faster than WebKit can consume it; keeping the newest
    /// events (and always reaching main for a drain) avoids unbounded heap
    /// growth on the CGEventTap thread.
    private static let maxPendingForeignEventsPerUID = 2048

    private func enqueueForeignEvent(type: CGEventType, event: CGEvent, uid: uid_t) {
        let shouldScheduleDrain: Bool
        stateLock.lock()
        let translated = translateLocked(type: type, event: event, uid: uid)
        let encoded = translated.compactMap { $0.jsonString() }
        if !encoded.isEmpty {
            var pending = pendingByUID[uid] ?? []
            pending.append(contentsOf: encoded)
            if pending.count > Self.maxPendingForeignEventsPerUID {
                // Dropping arbitrary oldest events can split a press/release
                // pair and leave a remote key or button stuck down. Prefer to
                // drop motion-only mouse events; if the queue is still over
                // the cap, drop oldest complete release/press-safe pairs.
                let overflow = pending.count - Self.maxPendingForeignEventsPerUID
                var dropIndices: Set<Int> = []
                for i in 0..<min(overflow, pending.count) {
                    if pending[i].contains("\"kind\":\"mouse\"") && !pending[i].contains("\"mask\":0") {
                        dropIndices.insert(i)
                    }
                }
                if !dropIndices.isEmpty {
                    pending = pending.enumerated().compactMap { dropIndices.contains($0.offset) ? nil : $0.element }
                }
                if pending.count > Self.maxPendingForeignEventsPerUID {
                    // Only drop from the front in releases-first pairs: remove
                    // a key-up together with its preceding key-down when both
                    // are still buffered, otherwise drop the oldest event.
                    var excess = pending.count - Self.maxPendingForeignEventsPerUID
                    var i = 0
                    while i < pending.count && excess > 0 {
                        let isUp = pending[i].contains("\"down\":false")
                        let isMouseUp = pending[i].contains("\"kind\":\"mouse\"") && pending[i].contains("\"mask\":0")
                        if (isUp || isMouseUp) && i > 0 && pending[i - 1].contains("\"down\":true") {
                            pending.removeSubrange((i - 1)...i)
                            excess -= 2
                            i = max(0, i - 1)
                        } else {
                            pending.removeFirst()
                            excess -= 1
                        }
                    }
                }
            }
            pendingByUID[uid] = pending
            if !drainScheduled {
                drainScheduled = true
                shouldScheduleDrain = true
            } else {
                shouldScheduleDrain = false
            }
        } else {
            shouldScheduleDrain = false
        }
        stateLock.unlock()

        if shouldScheduleDrain {
            DispatchQueue.main.async { [weak self] in
                self?.drainPendingBatches()
            }
        }
    }

    private func drainPendingBatches() {
        stateLock.lock()
        let batches = pendingByUID
        pendingByUID.removeAll(keepingCapacity: true)
        drainScheduled = false
        stateLock.unlock()

        guard let forward = onForwardBatch else { return }
        for (uid, items) in batches where !items.isEmpty {
            let jsonArray = "[" + items.joined(separator: ",") + "]"
            forward(uid, jsonArray)
        }
    }

    private func translateLocked(type: CGEventType, event: CGEvent, uid: uid_t) -> [ForeignInputEvent] {
        let loc = event.location
        switch type {
        case .leftMouseDown:
            return [translator.translateMouse(uid: uid, action: .leftDown, x: loc.x, y: loc.y)]
        case .leftMouseUp:
            return [translator.translateMouse(uid: uid, action: .leftUp, x: loc.x, y: loc.y)]
        case .leftMouseDragged:
            return [translator.translateMouse(uid: uid, action: .leftDragged, x: loc.x, y: loc.y)]
        case .rightMouseDown:
            return [translator.translateMouse(uid: uid, action: .rightDown, x: loc.x, y: loc.y)]
        case .rightMouseUp:
            return [translator.translateMouse(uid: uid, action: .rightUp, x: loc.x, y: loc.y)]
        case .rightMouseDragged:
            return [translator.translateMouse(uid: uid, action: .rightDragged, x: loc.x, y: loc.y)]
        case .otherMouseDown:
            return [translator.translateMouse(uid: uid, action: .otherDown, x: loc.x, y: loc.y)]
        case .otherMouseUp:
            return [translator.translateMouse(uid: uid, action: .otherUp, x: loc.x, y: loc.y)]
        case .otherMouseDragged:
            return [translator.translateMouse(uid: uid, action: .otherDragged, x: loc.x, y: loc.y)]
        case .mouseMoved:
            return [translator.translateMouse(uid: uid, action: .moved, x: loc.x, y: loc.y)]
        case .keyDown:
            let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
            return translator.translateKey(uid: uid, keyCode: keyCode, down: true, flagsRaw: event.flags.rawValue).map { [$0] } ?? []
        case .keyUp:
            let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
            return translator.translateKey(uid: uid, keyCode: keyCode, down: false, flagsRaw: event.flags.rawValue).map { [$0] } ?? []
        case .flagsChanged:
            let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
            return translator.translateFlagsChanged(uid: uid, keyCode: keyCode, flagsRaw: event.flags.rawValue)
        case .scrollWheel:
            let dx = event.getIntegerValueField(.scrollWheelEventPointDeltaAxis2)
            let dy = event.getIntegerValueField(.scrollWheelEventPointDeltaAxis1)
            return [translator.translateScroll(x: loc.x, y: loc.y, dx: dx, dy: dy)]
        default:
            return []
        }
    }

    func stop() {
        setFocusedViewerUID(nil)
        stateLock.lock()
        cancelled = true
        tapStartGeneration += 1
        let releases = translator.drainAllReleaseEvents()
        pendingByUID.removeAll()
        drainScheduled = false
        let activeTap = tap
        let source = runLoopSource
        let runLoop = tapRunLoop
        // Only an installed tap counts as having been active. Reading onStop
        // under the lock also avoids racing a concurrent start()/stop().
        let hadActiveTap = activeTap != nil
        let stopHandler = onStop
        tap = nil
        runLoopSource = nil
        tapRunLoop = nil
        tapThread = nil
        objc_setAssociatedObject(self, UnsafeRawPointer(bitPattern: 0x524D4143)!, NSNumber(value: false), .OBJC_ASSOCIATION_RETAIN)
        stateLock.unlock()

        flushReleaseEvents(releases)
        if let activeTap {
            CGEvent.tapEnable(tap: activeTap, enable: false)
            CFMachPortInvalidate(activeTap)
        }
        if let runLoop {
            if let source {
                CFRunLoopRemoveSource(runLoop, source, .commonModes)
            }
            CFRunLoopStop(runLoop)
        }
        if hadActiveTap, let stopHandler {
            DispatchQueue.main.async { stopHandler() }
        }
    }
}

final class Relay {
    private let queue = DispatchQueue(label: "rmacdp.relay")
    private let listener: NWListener
    private var disconnectors: [UUID: () -> Void] = [:]

    init(port: NWEndpoint.Port = .any) throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: port)
        listener = try NWListener(using: parameters)
    }

    func start(onReady: @escaping (NWEndpoint.Port) -> Void,
               onError: @escaping (NWError) -> Void,
               onConnectionsChanged: @escaping (Int) -> Void = { _ in }) {
        listener.newConnectionHandler = { [weak self] viewer in
            guard let self else {
                viewer.cancel()
                return
            }
            let host = NWConnection(host: "127.0.0.1", port: 5900, using: .tcp)
            let id = UUID()
            let close: () -> Void = { [weak self] in
                guard let self, self.disconnectors.removeValue(forKey: id) != nil else { return }
                viewer.cancel()
                host.cancel()
                onConnectionsChanged(self.disconnectors.count)
            }
            disconnectors[id] = close
            onConnectionsChanged(disconnectors.count)
            viewer.start(queue: queue)
            host.start(queue: queue)
            Self.forward(viewer, to: host, onClose: close)
            Self.forward(host, to: viewer, onClose: close)
        }
        listener.stateUpdateHandler = { [weak listener] state in
            switch state {
            case .ready:
                if let port = listener?.port { onReady(port) }
            case .failed(let error):
                onError(error)
            default:
                break
            }
        }
        listener.start(queue: queue)
    }

    func disconnectViewers() {
        queue.async {
            let closeAll = Array(self.disconnectors.values)
            for close in closeAll { close() }
        }
    }

    private static func forward(_ source: NWConnection, to destination: NWConnection,
                                onClose: @escaping () -> Void) {
        source.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { data, _, ended, error in
            if error != nil {
                onClose()
                return
            }

            destination.send(content: data, isComplete: ended, completion: .contentProcessed { error in
                if error != nil || ended {
                    onClose()
                } else {
                    forward(source, to: destination, onClose: onClose)
                }
            })
        }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSComboBoxDelegate {
    private let window = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 520, height: 330),
        styleMask: [.titled, .closable, .miniaturizable],
        backing: .buffered,
        defer: false
    )
    private var desktopViewers: [uid_t: DesktopViewer] = [:]
    private var launchAccount: String? = {
        let arguments = Array(CommandLine.arguments.dropFirst())
        guard arguments.count == 2, arguments[0] == "--connect" else { return nil }
        return arguments[1]
    }()
    private let account = NSComboBox()
    private let passwordField: NSSecureTextField = {
        let field = NSSecureTextField()
        field.placeholderString = "Account password (auto-saved)"
        field.setAccessibilityLabel("Account password")
        return field
    }()
    private let visiblePasswordField: NSTextField = {
        let field = NSTextField()
        field.placeholderString = "Account password (auto-saved)"
        field.setAccessibilityLabel("Account password")
        field.isHidden = true
        return field
    }()
    private lazy var togglePasswordViewButton: NSButton = {
        let btn = NSButton(title: "", target: self, action: #selector(togglePasswordVisibility))
        btn.bezelStyle = .rounded
        btn.controlSize = .small
        btn.image = NSImage(systemSymbolName: "eye", accessibilityDescription: "Show password")
        btn.toolTip = "Show or hide password"
        return btn
    }()
    private lazy var togglePasswordLockButton: NSButton = {
        let btn = NSButton(title: "", target: self, action: #selector(togglePasswordLock))
        btn.bezelStyle = .rounded
        btn.controlSize = .small
        btn.image = NSImage(systemSymbolName: "lock.open", accessibilityDescription: "Lock password")
        btn.toolTip = "Lock or unlock password field"
        return btn
    }()
    private var passwordVisible = false
    private var passwordLocked = false
    private lazy var launcherTabs: NSSegmentedControl = {
        let seg = NSSegmentedControl(labels: ["Connect", "Settings"], trackingMode: .selectOne, target: self, action: #selector(launcherTabChanged))
        seg.selectedSegment = 0
        seg.segmentStyle = .rounded
        seg.setWidth(120, forSegment: 0)
        seg.setWidth(120, forSegment: 1)
        return seg
    }()
    private var connectTabStack: NSStackView?
    private var settingsTabStack: NSStackView?
    private lazy var forwardShortcutsBox = NSButton(
        checkboxWithTitle: "Forward system shortcuts in viewer (F1–F12, ⌘Tab, ⌥Tab, ⌃Tab…)",
        target: self, action: #selector(updateLaunchOptions)
    )
    private lazy var autoSyncClipboardBox = NSButton(
        checkboxWithTitle: "Auto-sync Mac clipboard when focusing viewer",
        target: self, action: #selector(updateLaunchOptions)
    )
    private lazy var idleHibernateBox = NSButton(
        checkboxWithTitle: "Auto-pause idle viewer video to save RAM (15 min, wakes on focus)",
        target: self, action: #selector(updateLaunchOptions)
    )
    private lazy var liteDesktopBox = NSButton(
        checkboxWithTitle: "Lite Desktop Mode for second account (saves ~700 MB–1 GB RAM)",
        target: self, action: #selector(toggleLiteDesktopMode)
    )
    private lazy var liteDesktopHint: NSTextField = {
        let field = NSTextField(wrappingLabelWithString: "")
        field.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        field.textColor = .secondaryLabelColor
        return field
    }()
    private var updatingLiteDesktopFor: String?
    private let connectionStatus = NSTextField(labelWithString: "Starting local relay…")
    private lazy var reconnect = NSButton(title: "Reconnect", target: self, action: #selector(reconnectViewer))
    private lazy var disconnect = NSButton(title: "Disconnect Viewers", target: self, action: #selector(disconnectViewer))
    private var activeConnections = 0
    private var openingViewer = false
    private var preparingViewer: DesktopViewer?
    private let sessionProgress = SessionProgressView()
    private var connectionTicket = UUID()
    private var connectingUID: uid_t?
    private func connecting(_ userID: uid_t, _ name: String, _ detail: String) {
        connectingUID = userID
        window.makeFirstResponder(nil)
        guard let parent = window.contentView else { return }
        sessionProgress.show(in: parent, title: "Connecting · \(name)", message: detail,
                             buttonTitle: "Cancel") { [weak self] in
            guard let self, self.connectingUID == userID else { return }
            self.connectionTicket = UUID()
            let pending = self.probe
            self.probe = nil
            pending?.cancel()
            self.stopViewer(for: userID)
            self.endConnecting()
            self.status.stringValue = "Connection cancelled."
        }
    }

    private func endConnecting() {
        preparingViewer?.stop()
        preparingViewer = nil
        connectingUID = nil
        openingViewer = false
        sessionProgress.hide()
        updateConnectButton()
        refreshSignOut()
    }

    private var showingSignOut = false
    private var hiddenSignOut = false
    private func refreshSignOut() {
        guard connectingUID == nil, let parent = window.contentView else { return }
        guard let attempt = logoutAttempts.values.first else {
            if showingSignOut { sessionProgress.hide() }
            showingSignOut = false
            hiddenSignOut = false
            return
        }
        guard !hiddenSignOut else { return }
        if !showingSignOut && !isTerminating {
            window.deminiaturize(nil)
            window.makeKeyAndOrderFront(nil)
        }
        showingSignOut = true
        let detail: String
        if attempt.watching {
            detail = "Waiting for macOS to finish. This can take a minute if apps need to close."
        } else if attempt.fingerprint == nil {
            detail = "Checking which account is using the remote desktop…"
        } else {
            detail = "Requesting a normal macOS logout…"
        }
        sessionProgress.show(in: parent, title: "Signing out · \(attempt.username)", message: detail,
                             signingOut: true, buttonTitle: "Hide") { [weak self] in
            self?.hiddenSignOut = true
            self?.sessionProgress.hide()
        }
    }
    private var lastAccount: String?
    private let connect = NSButton()
    private final class StatusBannerLabel: NSTextField {
        override var stringValue: String {
            didSet { applySeverityColor() }
        }

        private func applySeverityColor() {
            let lower = stringValue.lowercased()
            if lower.contains("couldn’t") || lower.contains("couldn't") || lower.contains("could not")
                || lower.contains("failed") || lower.contains("refused") || lower.contains("already signed in")
                || lower.contains("unavailable") || lower.contains("critical") || lower.contains("did not answer")
                || lower.contains("not allow") || lower.contains("denied") {
                textColor = .systemRed
            } else if lower.contains("grant ") || lower.contains("enable ") || lower.contains("approve ")
                || lower.contains("still signing out") || lower.contains("run:") || lower.contains("missing") {
                textColor = .systemOrange
            } else if lower.contains("ready to connect") || lower.contains("is active")
                || lower.contains("logged out.") || lower.contains("is installed") {
                textColor = .systemGreen
            } else {
                textColor = .secondaryLabelColor
            }
        }
    }

    private let status = StatusBannerLabel(wrappingLabelWithString: "Keep RmacDP open while viewing the second desktop.")
    private lazy var keepAwake = NSButton(checkboxWithTitle: "Prevent idle sleep while RmacDP is open",
                                          target: self, action: #selector(updateLaunchOptions))
    private lazy var minimizeLauncher = NSButton(checkboxWithTitle: "Minimize RmacDP after opening the viewer",
                                                 target: self, action: #selector(updateLaunchOptions))
    private lazy var logOutOnClose = NSButton(checkboxWithTitle: "Log the account out when the viewer closes",
                                              target: self, action: #selector(updateLaunchOptions))
    // Declared outside the experimental block so the color-mode lock in
    // updateConnectButton applies in both builds, even though the Settings tab
    // that displays it is experimental-only.
    private lazy var preferThousandsBox = NSButton(
        checkboxWithTitle: "Prefer 16-bit color at all resolutions",
        target: self, action: #selector(updateLaunchOptions)
    )
    private let inputShield = ForeignInputShield()
    private var viewerKeyMonitor: Any?
    private var sleepActivity: NSObjectProtocol?
    private var relay: Relay?
    private var port: NWEndpoint.Port?
    private var probe: NWConnection?
    private var consoleDisplayMonitor: DispatchSourceTimer?
    private var memoryPressureMonitor: DispatchSourceMemoryPressure?
    private var builtInDisplayGuard = BuiltInDisplayGuard()

    /// Resolution menu choices for one virtual display. DesktopViewer receives
    /// them as "WIDTHxHEIGHT@N", where N is the 1-based display number.
    private static let experimentalResolutionChoices = ["1280x720", "1366x768", "1600x900", "1920x1080"]
    private static let automaticResolutionTitle = "Automatic"
    private static let defaultExperimentalResolution = "1366x768"
    private static let dualWarningText = "Warning: two virtual displays is experimental. macOS can black out your physical display while they are active, leaving you with no visible screen. Make sure you can recover another way (another Mac, SSH, or a forced restart) before you connect."
    private static let fixedWarningText = "Warning: a fixed remote resolution is experimental. macOS can black out your physical display while the viewer is active, leaving you with no visible screen. Make sure you can recover another way (another Mac, SSH, or a forced restart) before you connect."

    // Experimental virtual-display controls. Their state is deliberately not
    // persisted, so every launch starts with one Automatic display.
    private lazy var experimentalCountPicker: NSPopUpButton = {
        let picker = NSPopUpButton(frame: .zero, pullsDown: false)
        picker.addItems(withTitles: ["1 virtual display", "2 virtual displays"])
        picker.target = self
        picker.action = #selector(experimentalDisplayOptionsChanged)
        picker.setAccessibilityLabel("Number of virtual displays")
        return picker
    }()
    private lazy var experimentalFirstPicker: NSPopUpButton = {
        let picker = NSPopUpButton(frame: .zero, pullsDown: false)
        picker.addItems(withTitles: Self.experimentalResolutionChoices)
        picker.selectItem(withTitle: Self.defaultExperimentalResolution)
        picker.target = self
        picker.action = #selector(experimentalDisplayOptionsChanged)
        picker.setAccessibilityLabel("First virtual display resolution")
        return picker
    }()
    private lazy var experimentalSecondPicker: NSPopUpButton = {
        let picker = NSPopUpButton(frame: .zero, pullsDown: false)
        picker.addItems(withTitles: Self.experimentalResolutionChoices)
        picker.target = self
        picker.action = #selector(experimentalDisplayOptionsChanged)
        picker.setAccessibilityLabel("Second virtual display resolution")
        return picker
    }()
    private lazy var experimentalWarning: NSTextField = {
        let warning = NSTextField(wrappingLabelWithString: Self.dualWarningText)
        warning.textColor = .systemOrange
        warning.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        return warning
    }()
    private var experimentalSecondRow: NSStackView!
    private var launcherContent: NSStackView?
    private var sharingReady: Bool?
    private lazy var setupAction = NSButton(title: "Set Up", target: self, action: #selector(continueSetup))
    private lazy var quickSetupButton = NSButton(title: "Quick Setup…", target: self, action: #selector(openQuickSetup))
    private let setupHint = NSTextField(wrappingLabelWithString: "")
    private var nextSetupStep: SetupStep = .checking
    private var screenSharingAccess: ScreenSharingAccess = .unknown
    private var screenSharingAccessTarget: String?
    private var upgradeTCCWarning = false
    private var userRequestedInputMonitoring = false
    private var quickSetupInFlight = false

    // BEGIN guided-setup
    enum SetupStep: Equatable {
        case runtime, accessibility, restart, checking, sharing, account, logout, ready
        static func next(runtime: Bool, trusted: Bool, shield: Bool, sharing: Bool?,
                         validAccount: Bool, needsLogout: Bool) -> Self {
            if !runtime { return .runtime }
            if !trusted { return .accessibility }
            if !shield { return .restart }
            guard let sharing else { return .checking }
            if !sharing { return .sharing }
            if !validAccount { return .account }
            return needsLogout ? .logout : .ready
        }
    }
    // END guided-setup

    private func updateSetupGuide(_ logout: LogoutSetup) {
        let step = SetupStep.next(runtime: runtimePill.isHidden, trusted: AXIsProcessTrusted(),
            shield: inputShield.isActive, sharing: sharingReady, validAccount: logout != .invalid,
            needsLogout: logsOutOnClose && logout != .ready)
        nextSetupStep = step
        let copy: (String, String)
        switch step {
        case .runtime: copy = ("Check Files", "The viewer needs its bundled runtime and display files.")
        case .accessibility: copy = ("Grant Access", upgradeTCCWarning
            ? UpgradeTCCGuard.tccResetAdvice
            : "Allow RmacDP in Accessibility to keep remote input separate.")
        case .restart: copy = ("Relaunch", "Restart RmacDP to activate the input shield.")
        case .checking: copy = ("", "Checking Screen Sharing…")
        case .sharing: copy = ("Open Sharing", "Turn on Screen Sharing and allow the second account.")
        case .account: copy = ("Select Account", "Choose a different standard macOS account for the second desktop.")
        case .logout: copy = (logout.title, "Automatic logout is optional. You can turn it off in Settings.")
        case .ready: copy = ("", "Open a second macOS desktop in the background.")
        }
        setupHint.stringValue = copy.1
        setupAction.title = copy.0
        setupAction.toolTip = copy.1
        setupAction.isHidden = copy.0.isEmpty
        setupAction.isEnabled = installingLogoutFor == nil && desktopViewers.isEmpty &&
            probe == nil && !openingViewer && logoutAttempts.isEmpty
    }

    @objc private func continueSetup() {
        let selected = nextSetupStep
        refreshLogoutSetup()
        guard selected == nextSetupStep, setupAction.isEnabled else { return }
        switch selected {
        case .accessibility: requestAccessibilityPermission()
        case .restart: relaunchApp()
        case .sharing: openScreenSharingSettings()
        case .account:
            launcherTabs.selectedSegment = 0
            launcherTabChanged()
            window.makeFirstResponder(account)
            account.selectText(nil)
        case .logout: showLogoutHelperHint()
        case .runtime: showRuntimeHint()
        case .checking, .ready: break
        }
    }

    private lazy var screenSharingPill = makeSetupPill(title: "Screen Sharing", action: #selector(openScreenSharingSettings))
    private lazy var accessibilityPill = makeSetupPill(title: "Accessibility", action: #selector(requestAccessibilityPermission))
    private lazy var inputMonitoringPill = makeSetupPill(title: InputMonitoringGuard.warningTitle,
                                                        action: #selector(requestInputMonitoringPermission))
    private lazy var logoutHelperPill = makeSetupPill(title: "Logout Helper", action: #selector(showLogoutHelperHint))
    private lazy var runtimePill = makeSetupPill(title: "Node.js", action: #selector(showRuntimeHint))
    private lazy var relaunchPill: NSButton = {
        let button = makeSetupPill(title: "Relaunch", action: #selector(relaunchApp))
        button.image = NSImage(systemSymbolName: "arrow.clockwise", accessibilityDescription: "Relaunch")
        button.contentTintColor = .systemBlue
        button.layer?.backgroundColor = NSColor.systemBlue.withAlphaComponent(0.14).cgColor
        button.toolTip = "Relaunch RmacDP to pick up new Accessibility permissions."
        return button
    }()
    private var screenSharingProbe: NWConnection?
    private var screenSharingAccessTask: Task<Void, Never>?
    /// One explicit Log Out & Reconnect, captured so a later reconnect can
    /// never target a different account, display configuration, or session.
    private struct LogoutReconnectPlan: Equatable {
        let userID: uid_t
        let username: String
        let configuration: [String]
        let fingerprint: LogoutSessionFingerprint
    }
    /// One logout per account, with the session identity captured before the
    /// first request. Keyed by UID so two viewers can never share an attempt.
    private struct LogoutAttemptState {
        let id = UUID()
        var watching = false
        var checking = false
        let username: String
        var fingerprint: LogoutSessionFingerprint?
        var tracker = LogoutCompletionTracker()
        var nativeStarted = false
        /// True once the installed helper actually accepted the logout, so a
        /// confirmed completion can prove readiness.
        var usedHelper = false
        var reconnect: LogoutReconnectPlan? = nil
    }
    private enum LogoutStartResult {
        case started
        case alreadyInFlight
        case skipped
        case refused
    }
    private var logoutAttempts: [uid_t: LogoutAttemptState] = [:]
    private var logoutRequests = LogoutAttemptRegistry()
    /// One offer per session: a declined Log Out & Reconnect is never shown
    /// again for the same session, but a new login may offer again.
    private var logoutReconnectOffers = LogoutReconnectOfferRegistry()
    /// The single automatic reconnect never offers another logout, even if a
    /// new login appears in the race.
    private var suppressLogoutReconnectOffer = false
    private var connectWithoutFixedResolution = false
    /// One bounded completion poll per account. A logout keeps being watched
    /// after its viewer closes, and a reopened viewer cancels the old watch.
    private var logoutCompletionTimers: [uid_t: Timer] = [:]
    /// Bounds how long quitting waits for the per-account logout attempts.
    private var terminationTimer: Timer?
    private var isTerminating = false
    private var terminationReplied = false
    private lazy var shieldBadge: NSButton = {
        let badge = NSButton(title: "Shield Off", target: nil, action: nil)
        badge.isBordered = false
        badge.isEnabled = false
        badge.controlSize = .small
        badge.font = .systemFont(ofSize: NSFont.smallSystemFontSize, weight: .medium)
        badge.imagePosition = .imageLeading
        return badge
    }()
    private lazy var busySpinner: NSProgressIndicator = {
        let spinner = NSProgressIndicator()
        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.isDisplayedWhenStopped = false
        return spinner
    }()
    /// The display configuration each open viewer started with. A changed
    /// configuration must never silently reuse an older viewer.
    private var viewerDisplayConfigurations: [uid_t: [String]] = [:]
    /// Display request captured when a probe starts, so the guard that
    /// authorized it and the viewer that loads use the same configuration even
    /// if the pickers change while the probe is in flight.
    private var pendingDisplayConfiguration: [String] = []
    /// Bounded failure handling for the built-in panel monitor while at least
    /// one dual-display viewer is open. Kept separate from
    /// builtInDisplayGuard so single-display behavior is unchanged.
    private var dualDisplayFailureGuard = DualDisplayFailureGuard()
    /// Running helper requests, kept alive until they exit so their
    /// termination handlers are not lost.
    private var pendingLogoutRequests: [Process] = []

    private var appearanceObservation: NSKeyValueObservation?
    private let launcherIcon = NSImageView()

    private func updateAppIcon(for appearance: NSAppearance) {
        let dark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let name = dark ? "RmacDPDark" : "RmacDPLight"
        guard let url = Bundle.main.url(forResource: name, withExtension: "icns"),
              let image = NSImage(contentsOf: url) else { return }
        NSApp.applicationIconImage = image
        launcherIcon.image = image
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        appearanceObservation = NSApp.observe(\.effectiveAppearance, options: [.initial, .new]) {
            [weak self] app, _ in
            self?.updateAppIcon(for: app.effectiveAppearance)
        }
        window.title = "RmacDP"
        window.isReleasedWhenClosed = false
        if !isOffConsole {
            window.setContentSize(NSSize(width: 540, height: 520))
        }

        let title = NSTextField(labelWithString: "RmacDP")
        title.font = .systemFont(ofSize: 20, weight: .bold)
        setupHint.stringValue = "Checking this Mac…"
        let instructions = setupHint
        instructions.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        instructions.textColor = .secondaryLabelColor

        let label = NSTextField(labelWithString: "Account")
        label.alignment = .right
        label.widthAnchor.constraint(equalToConstant: 76).isActive = true
        account.placeholderString = "Choose an account or type its short name"
        lastAccount = UserDefaults.standard.string(forKey: "account")
        updateRecentAccounts()
        account.stringValue = launchAccount ?? lastAccount ?? ""
        account.completes = true
        account.delegate = self
        account.setAccessibilityLabel(label.stringValue)

        connect.title = "Connect"
        connect.bezelStyle = .rounded
        connect.keyEquivalent = "\r"
        connect.target = self
        connect.action = #selector(connectViewer)
        connect.isEnabled = false
        connect.bezelColor = .systemBlue
        disconnect.bezelColor = .systemRed

        status.textColor = .secondaryLabelColor
        reconnect.isEnabled = false
        connectionStatus.textColor = .secondaryLabelColor
        connectionStatus.font = .monospacedDigitSystemFont(ofSize: NSFont.smallSystemFontSize, weight: .regular)
        disconnect.isEnabled = false
        let viewerSpacer = NSView()
        viewerSpacer.setContentHuggingPriority(.defaultLow, for: .horizontal)
        let viewerRow = NSStackView(views: [connectionStatus, viewerSpacer, disconnect])
        viewerRow.spacing = 10
        viewerRow.alignment = .centerY
        quickSetupButton.bezelStyle = .rounded
        quickSetupButton.controlSize = .small
        quickSetupButton.toolTip = "Create or configure a second macOS account in one administrator prompt."
        let form = NSStackView(views: [label, account, quickSetupButton])
        form.spacing = 8
        form.alignment = .centerY
        account.setContentHuggingPriority(.defaultLow, for: .horizontal)

        let defaults = UserDefaults.standard
        keepAwake.state = (defaults.object(forKey: "keepAwake") as? Bool ?? true) ? .on : .off
        minimizeLauncher.state = defaults.bool(forKey: "minimizeLauncher") ? .on : .off
        logOutOnClose.state = logsOutOnClose ? .on : .off
        forwardShortcutsBox.state = (defaults.object(forKey: "forwardSystemShortcuts") as? Bool ?? true) ? .on : .off
        preferThousandsBox.state = defaults.bool(forKey: "preferThousands") ? .on : .off
        autoSyncClipboardBox.state = (defaults.object(forKey: "autoSyncClipboard") as? Bool ?? false) ? .on : .off
        idleHibernateBox.state = (defaults.object(forKey: "idleAutoHibernate") as? Bool ?? true) ? .on : .off
        inputShield.onForwardBatch = { [weak self] userID, jsonArrayPayload in
            self?.desktopViewers[userID]?.forwardForeignInputBatch(jsonArrayPayload)
        }
        inputShield.onPasteShortcut = { [weak self] userID in
            guard let viewer = self?.desktopViewers[userID], viewer.acceptsViewerShortcuts else { return }
            viewer.pasteClipboardToRemote()
        }
        inputShield.onStop = { [weak self] in self?.handleInputShieldStopped() }
        // The event tap consumes system shortcuts before AppKit. Events sent
        // directly to our window can bypass that tap, so handle those here.
        viewerKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp, .flagsChanged]) { [weak self] event in
            guard let self, let keyWindow = NSApp.keyWindow,
                  event.window == nil || event.window === keyWindow,
                  let uid = self.desktopViewers.first(where: { $0.value.acceptsViewerShortcuts })?.key,
                  let cg = event.cgEvent else { return event }
            self.inputShield.setFocusedViewerUID(uid)
            return self.inputShield.handleFocusedViewerShortcut(type: cg.type, event: cg) ? nil : event
        }
        updateLaunchOptions()

        var launcherViews: [NSView] = [title, instructions, form, viewerRow, keepAwake, minimizeLauncher,
                                       logOutOnClose]
        let heroHeader = makeExperimentalHeroHeader(title: title, instructions: instructions)
        let setupSpacer = NSView()
        setupSpacer.setContentHuggingPriority(.defaultLow, for: .horizontal)
        let setupRow = NSStackView(views: [screenSharingPill, accessibilityPill, inputMonitoringPill,
                                           logoutHelperPill, runtimePill, setupSpacer, relaunchPill])
        setupRow.orientation = .horizontal
        setupRow.alignment = .centerY
        setupRow.spacing = 6

        let tabContainer = NSView()
        launcherTabs.translatesAutoresizingMaskIntoConstraints = false
        tabContainer.addSubview(launcherTabs)
        NSLayoutConstraint.activate([
            launcherTabs.centerXAnchor.constraint(equalTo: tabContainer.centerXAnchor),
            launcherTabs.topAnchor.constraint(equalTo: tabContainer.topAnchor),
            launcherTabs.bottomAnchor.constraint(equalTo: tabContainer.bottomAnchor),
        ])

        let passLabel = NSTextField(labelWithString: "Password")
        passLabel.alignment = .right
        passLabel.widthAnchor.constraint(equalToConstant: 76).isActive = true
        passwordField.setContentHuggingPriority(.defaultLow, for: .horizontal)
        visiblePasswordField.setContentHuggingPriority(.defaultLow, for: .horizontal)
        passwordField.delegate = self
        visiblePasswordField.delegate = self
        let passwordContainer = NSView()
        passwordContainer.setContentHuggingPriority(.init(1), for: .horizontal)
        passwordField.translatesAutoresizingMaskIntoConstraints = false
        visiblePasswordField.translatesAutoresizingMaskIntoConstraints = false
        passwordContainer.addSubview(passwordField)
        passwordContainer.addSubview(visiblePasswordField)
        NSLayoutConstraint.activate([
            passwordContainer.widthAnchor.constraint(greaterThanOrEqualToConstant: 240),
            passwordField.topAnchor.constraint(equalTo: passwordContainer.topAnchor),
            passwordField.bottomAnchor.constraint(equalTo: passwordContainer.bottomAnchor),
            passwordField.leadingAnchor.constraint(equalTo: passwordContainer.leadingAnchor),
            passwordField.trailingAnchor.constraint(equalTo: passwordContainer.trailingAnchor),
            visiblePasswordField.topAnchor.constraint(equalTo: passwordContainer.topAnchor),
            visiblePasswordField.bottomAnchor.constraint(equalTo: passwordContainer.bottomAnchor),
            visiblePasswordField.leadingAnchor.constraint(equalTo: passwordContainer.leadingAnchor),
            visiblePasswordField.trailingAnchor.constraint(equalTo: passwordContainer.trailingAnchor),
        ])
        let passwordRow = NSStackView(views: [passLabel, passwordContainer, togglePasswordViewButton, togglePasswordLockButton])
        passwordRow.orientation = .horizontal
        passwordRow.alignment = .centerY
        passwordRow.spacing = 6
        passwordLocked = defaults.bool(forKey: "passwordLocked")
        loadSavedPassword(for: account.stringValue)
        updatePasswordControls()

        let actionSpacer = NSView()
        actionSpacer.setContentHuggingPriority(.defaultLow, for: .horizontal)
        let actionRow = NSStackView(views: [shieldBadge, busySpinner, actionSpacer, reconnect, connect])
        actionRow.orientation = .horizontal
        actionRow.alignment = .centerY
        actionRow.spacing = 8

        let accountCard = makeTintedCard(views: [form, passwordRow, actionRow], tint: .systemBlue)

        let displayCard = makeTintedCard(
            views: makeExperimentalDisplayViews(),
            tint: .systemIndigo
        )

        let connectStack = NSStackView(views: [accountCard, displayCard, viewerRow])
        connectStack.orientation = .vertical
        connectStack.alignment = .leading
        connectStack.spacing = 12
        connectTabStack = connectStack

        let kbHeading = NSTextField(labelWithString: "Keyboard & Clipboard")
        kbHeading.font = .systemFont(ofSize: NSFont.systemFontSize, weight: .semibold)
        kbHeading.textColor = .systemBlue
        let kbHint = NSTextField(wrappingLabelWithString: "Quit (⌘Q) and Disconnect All (⌘⇧D) always stay local to RmacDP.")
        kbHint.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        kbHint.textColor = .secondaryLabelColor
        let kbCard = makeTintedCard(views: [kbHeading, forwardShortcutsBox, autoSyncClipboardBox, kbHint], tint: .systemBlue)

        let sessionHeading = NSTextField(labelWithString: "Session & Power")
        sessionHeading.font = .systemFont(ofSize: NSFont.systemFontSize, weight: .semibold)
        sessionHeading.textColor = .systemTeal
        let sessionHint = NSTextField(wrappingLabelWithString: "Changes save automatically. Keep awake and logout apply immediately; minimize launcher applies to the next viewer.")
        sessionHint.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        sessionHint.textColor = .secondaryLabelColor
        let sessionCard = makeTintedCard(views: [sessionHeading, keepAwake, minimizeLauncher, logOutOnClose, sessionHint], tint: .systemTeal)

        let memoryHeading = NSTextField(labelWithString: "Memory & Lite Desktop")
        memoryHeading.font = .systemFont(ofSize: NSFont.systemFontSize, weight: .semibold)
        memoryHeading.textColor = .systemGreen
        let memoryCard = makeTintedCard(views: [memoryHeading, liteDesktopBox, liteDesktopHint, idleHibernateBox], tint: .systemGreen)

        let colorHint = NSTextField(wrappingLabelWithString:
            "Requests compressed pixels for native decoding. Applies on the next connection; disconnect the viewer to change it. Gradients may show banding.")
        colorHint.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
        colorHint.textColor = .secondaryLabelColor
        let colorCard = makeTintedCard(views: [preferThousandsBox, colorHint], tint: .systemIndigo)
        let settingsStack = NSStackView(views: [kbCard, sessionCard, memoryCard, colorCard])
        settingsStack.orientation = .vertical
        settingsStack.alignment = .leading
        settingsStack.spacing = 12
        settingsStack.isHidden = true
        settingsTabStack = settingsStack

        let statusDivider = NSBox()
        statusDivider.boxType = .separator
        status.font = .systemFont(ofSize: NSFont.smallSystemFontSize)

        launcherViews = [heroHeader, setupRow, tabContainer, connectStack, settingsStack, statusDivider]
        let content = NSStackView(views: launcherViews)
        content.addArrangedSubview(status)
        content.orientation = .vertical
        content.alignment = .leading
        content.spacing = 14
        content.translatesAutoresizingMaskIntoConstraints = false
        launcherContent = content
        let view = NSView()
        view.addSubview(content)
        NSLayoutConstraint.activate([
            content.topAnchor.constraint(equalTo: view.topAnchor, constant: 18),
            content.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 18),
            content.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -18),
            status.widthAnchor.constraint(equalTo: content.widthAnchor),
            content.bottomAnchor.constraint(lessThanOrEqualTo: view.bottomAnchor, constant: -16),
        ])
        heroHeader.widthAnchor.constraint(equalTo: content.widthAnchor).isActive = true
        setupRow.widthAnchor.constraint(equalTo: content.widthAnchor).isActive = true
        tabContainer.widthAnchor.constraint(equalTo: content.widthAnchor).isActive = true
        connectStack.widthAnchor.constraint(equalTo: content.widthAnchor).isActive = true
        settingsStack.widthAnchor.constraint(equalTo: content.widthAnchor).isActive = true
        statusDivider.widthAnchor.constraint(equalTo: content.widthAnchor).isActive = true
        accountCard.widthAnchor.constraint(equalTo: connectStack.widthAnchor).isActive = true
        form.widthAnchor.constraint(equalTo: accountCard.widthAnchor, constant: -24).isActive = true
        passwordRow.widthAnchor.constraint(equalTo: accountCard.widthAnchor, constant: -24).isActive = true
        actionRow.widthAnchor.constraint(equalTo: accountCard.widthAnchor, constant: -24).isActive = true
        colorCard.widthAnchor.constraint(equalTo: settingsStack.widthAnchor).isActive = true
        memoryCard.widthAnchor.constraint(equalTo: settingsStack.widthAnchor).isActive = true
        kbCard.widthAnchor.constraint(equalTo: settingsStack.widthAnchor).isActive = true
        sessionCard.widthAnchor.constraint(equalTo: settingsStack.widthAnchor).isActive = true
        viewerRow.widthAnchor.constraint(equalTo: connectStack.widthAnchor).isActive = true
        displayCard.widthAnchor.constraint(equalTo: connectStack.widthAnchor).isActive = true
        experimentalWarning.widthAnchor.constraint(lessThanOrEqualTo: displayCard.widthAnchor, constant: -24).isActive = true
        window.contentView = view
        window.isMovableByWindowBackground = true
        window.layoutIfNeeded()
        fitExperimentalWindowHeight()
        refreshSetupStatus()
        prewarmAccountCheckIfNeeded()
        if let visible = (window.screen ?? NSScreen.main ?? NSScreen.screens.first)?.visibleFrame {
            let size = window.frame.size
            let x = visible.midX - size.width / 2
            let y = visible.midY - size.height / 2
            window.setFrameOrigin(NSPoint(
                x: max(visible.minX, min(x, visible.maxX - size.width)),
                y: max(visible.minY, min(y, visible.maxY - size.height))
            ))
        } else {
            window.center()
        }
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(account)
        updateConnectButton()
        NSApp.activate(ignoringOtherApps: true)
        // Non-blocking: a DMG or translocated launch breaks TCC approvals
        // after eject/reboot, so nudge the user toward /Applications.
        if AppLocationGuard.classify(bundlePath: Bundle.main.bundlePath) != .normal {
            showAppLocationWarning()
        }
        monitorMemoryPressure()
        startRelay(preferredPort: 15900)
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        window.makeKeyAndOrderFront(nil)
        return true
    }

    private func updateShieldBadge() {
        let active = inputShield.isActive
        shieldBadge.title = active ? "Shield On" : "Shield Required"
        let symbol = active ? "shield.fill" : "shield.slash.fill"
        shieldBadge.image = NSImage(systemSymbolName: symbol, accessibilityDescription: shieldBadge.title)
        shieldBadge.contentTintColor = active ? .systemGreen : .systemRed
    }

    /// The tap stopped after it had been active (Accessibility revoked, or
    /// WindowServer disabled it). Refresh every control that depends on the
    /// shield instead of leaving a stale "Shield On" badge and a live Connect
    /// button.
    private func handleInputShieldStopped() {
        updateShieldBadge()
        updateConnectButton()
        refreshSetupStatus()
        // Never clobber a logout, connect, or install message that is already
        // in progress; only an idle launcher gets the shield notice.
        guard desktopViewers.isEmpty, logoutAttempts.isEmpty, probe == nil,
              !openingViewer, installingLogoutFor == nil else { return }
        status.stringValue = "Input shield stopped. Grant Accessibility and relaunch RmacDP before connecting."
    }

    private func makeExperimentalHeroHeader(title: NSTextField, instructions: NSTextField) -> NSStackView {
        launcherIcon.imageScaling = .scaleProportionallyUpOrDown
        launcherIcon.translatesAutoresizingMaskIntoConstraints = false
        launcherIcon.setAccessibilityElement(false)
        NSLayoutConstraint.activate([
            launcherIcon.widthAnchor.constraint(equalToConstant: 48),
            launcherIcon.heightAnchor.constraint(equalToConstant: 48),
        ])

        title.textColor = .labelColor
        let textCol = NSStackView(views: [title, instructions])
        textCol.orientation = .vertical
        textCol.alignment = .leading
        textCol.spacing = 4
        textCol.setContentHuggingPriority(.defaultLow, for: .horizontal)
        instructions.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        setupAction.setContentCompressionResistancePriority(.required, for: .horizontal)
        let header = NSStackView(views: [launcherIcon, textCol, setupAction])
        header.orientation = .horizontal
        header.alignment = .centerY
        header.spacing = 12
        instructions.widthAnchor.constraint(equalTo: textCol.widthAnchor).isActive = true
        return header
    }

    private func makeTintedCard(views: [NSView], tint: NSColor) -> NSView {
        let card = NSView()
        card.wantsLayer = true
        card.layer?.cornerRadius = 10
        card.layer?.backgroundColor = tint.withAlphaComponent(0.07).cgColor
        card.layer?.borderColor = tint.withAlphaComponent(0.24).cgColor
        card.layer?.borderWidth = 1

        let stack = NSStackView(views: views)
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 8
        stack.translatesAutoresizingMaskIntoConstraints = false
        card.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: card.topAnchor, constant: 12),
            stack.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 12),
            stack.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -12),
            stack.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -12),
        ])
        return card
    }

    @objc func centerLauncherWindow() {
        window.layoutIfNeeded()
        if let visible = (window.screen ?? NSScreen.main ?? NSScreen.screens.first)?.visibleFrame {
            let size = window.frame.size
            let x = visible.midX - size.width / 2
            let y = visible.midY - size.height / 2
            window.setFrameOrigin(NSPoint(
                x: max(visible.minX, min(x, visible.maxX - size.width)),
                y: max(visible.minY, min(y, visible.maxY - size.height))
            ))
        } else {
            window.center()
        }
        window.makeKeyAndOrderFront(nil)
    }

    func applicationDidResignActive(_ notification: Notification) {
        inputShield.setFocusedViewerUID(nil)
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        inputShield.setFocusedViewerUID(desktopViewers.first(where: { $0.value.acceptsViewerShortcuts })?.key)
        if !inputShield.isActive {
            if inputShield.start(promptForAccessibility: false) {
                status.stringValue = "Macro input shield is active. Ready to connect."
            }
        }
        let currentAccount = account.stringValue
        updateRecentAccounts()
        account.stringValue = currentAccount
        updateAccountHint()
        updateShieldBadge()
        refreshSetupStatus()
        updateConnectButton()
        prewarmAccountCheckIfNeeded()
    }

    private func makeSetupPill(title: String, action: Selector) -> NSButton {
        let button = NSButton(title: title, target: self, action: action)
        button.bezelStyle = .inline
        button.controlSize = .small
        button.font = .systemFont(ofSize: NSFont.smallSystemFontSize, weight: .medium)
        button.imagePosition = .imageLeading
        button.wantsLayer = true
        button.layer?.cornerRadius = 6
        return button
    }

    private func styleSetupPill(_ pill: NSButton, title: String, ok: Bool, hint: String) {
        pill.title = title
        let symbol = ok ? "checkmark.circle.fill" : "exclamationmark.circle.fill"
        pill.image = NSImage(systemSymbolName: symbol, accessibilityDescription: title)
        let color: NSColor = ok ? .systemGreen : .systemOrange
        pill.contentTintColor = color
        pill.layer?.backgroundColor = color.withAlphaComponent(0.14).cgColor
        pill.toolTip = hint
    }

    private func refreshSetupStatus() {
        let axTrusted = AXIsProcessTrusted()
        let currentVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String
        if axTrusted {
            if let currentVersion, !currentVersion.isEmpty {
                UserDefaults.standard.set(currentVersion, forKey: UpgradeTCCGuard.lastTrustedKey)
            }
            upgradeTCCWarning = false
        } else {
            let lastTrusted = UserDefaults.standard.string(forKey: UpgradeTCCGuard.lastTrustedKey)
            upgradeTCCWarning = UpgradeTCCGuard.shouldWarn(
                currentVersion: currentVersion, lastTrustedVersion: lastTrusted, isTrusted: axTrusted)
        }
        let axHint: String
        if axTrusted {
            axHint = "Accessibility is enabled for RmacDP."
        } else if upgradeTCCWarning {
            axHint = "Click to open Accessibility. " + UpgradeTCCGuard.tccResetAdvice
        } else {
            axHint = "Click to open the Accessibility permission prompt."
        }
        styleSetupPill(
            accessibilityPill,
            title: axTrusted ? "Accessibility" : "Grant Accessibility",
            ok: axTrusted,
            hint: axHint
        )
        updateInputMonitoringPill()
        updateAccountHint()

        let hasNode = DesktopViewer.findNodeExecutable() != nil
        let hasNoVNC = Bundle.main.url(forResource: "ard", withExtension: "html", subdirectory: "noVNC-ARD") != nil
        let runtimeOK = hasNode && hasNoVNC
        runtimePill.isHidden = runtimeOK
        if !runtimeOK {
            let missing = !hasNode ? "Install Node.js" : "Rebuild App (noVNC)"
            styleSetupPill(
                runtimePill,
                title: missing,
                ok: false,
                hint: !hasNode
                    ? "Reinstall RmacDP to restore the bundled runtime."
                    : "Bundled noVNC-ARD resources are missing; rebuild the app."
            )
        }

        refreshLogoutSetup()
        screenSharingProbe?.cancel()
        let probe = NWConnection(host: "127.0.0.1", port: 5900, using: .tcp)
        screenSharingProbe = probe
        probe.stateUpdateHandler = { [weak self, weak probe] state in
            switch state {
            case .ready:
                probe?.cancel()
                DispatchQueue.main.async {
                    guard let self, self.screenSharingProbe === probe else { return }
                    self.screenSharingProbe = nil
                    self.sharingReady = true
                    self.refreshLogoutSetup()
                    self.styleSetupPill(
                        self.screenSharingPill,
                        title: "Screen Sharing",
                        ok: true,
                        hint: "macOS Screen Sharing is listening on port 5900."
                    )
                    self.checkScreenSharingAccess(for: self.username)
                }
            case .failed, .waiting:
                probe?.cancel()
                DispatchQueue.main.async {
                    guard let self, self.screenSharingProbe === probe else { return }
                    self.screenSharingProbe = nil
                    self.sharingReady = false
                    self.screenSharingAccess = .unknown
                    self.screenSharingAccessTask?.cancel()
                    self.refreshLogoutSetup()
                    self.styleSetupPill(
                        self.screenSharingPill,
                        title: "Enable Screen Sharing",
                        ok: false,
                        hint: "Click to open System Settings → Sharing → Screen Sharing."
                    )
                }
            default:
                break
            }
        }
        probe.start(queue: DispatchQueue.global(qos: .utility))
    }

    @objc private func openScreenSharingSettings() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.Sharing-Settings.extension") {
            NSWorkspace.shared.open(url)
        }
    }

    private func openUsersAndGroupsSettings() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.Users-Groups-Settings.extension") {
            NSWorkspace.shared.open(url)
        }
    }

    private func updateInputMonitoringPill() {
        let needsAccess = InputMonitoringGuard.needsWarning(
            listenEventAccess: CGPreflightListenEventAccess(),
            usingHIDTap: inputShield.usingHIDTap,
            shieldActive: inputShield.isActive
        )
        inputMonitoringPill.isHidden = !needsAccess
        if needsAccess {
            styleSetupPill(inputMonitoringPill,
                           title: InputMonitoringGuard.warningTitle,
                           ok: false,
                           hint: InputMonitoringGuard.warningTooltip)
        }
    }

    @objc private func requestInputMonitoringPermission() {
        userRequestedInputMonitoring = true
        _ = CGRequestListenEventAccess()
        if let url = URL(string: InputMonitoringGuard.settingsURL) {
            NSWorkspace.shared.open(url)
        }
        updateInputMonitoringPill()
    }

    /// Check whether `target` is on the Screen Sharing allow list once Sharing
    /// is listening. Read-only: `dseditgroup` is never used to modify the group.
    private func checkScreenSharingAccess(for target: String) {
        guard LogoutGuard.isPlainShortName(target), target != NSUserName() else {
            screenSharingAccess = .unknown
            screenSharingAccessTarget = nil
            return
        }
        screenSharingAccessTarget = target
        screenSharingAccessTask?.cancel()
        screenSharingAccessTask = Task.detached(priority: .utility) { [weak self] in
            guard let self else { return }
            let group = self.readOnlyCommand("/usr/bin/dseditgroup", ["-o", "read", "com.apple.access_screensharing"])
            let member = self.readOnlyCommand("/usr/bin/dseditgroup",
                                              ["-o", "checkmember", "-m", target, "com.apple.access_screensharing"])
            let combinedOutput = [group?.output, member?.output]
                .compactMap { $0 }
                .joined(separator: "\n")
            let result = ScreenSharingAccess.classify(
                groupExitCode: group?.status,
                memberExitCode: member?.status,
                memberOutput: combinedOutput.isEmpty ? nil : combinedOutput
            )
            DispatchQueue.main.async { [weak self] in
                guard let self, self.sharingReady == true,
                      self.screenSharingAccessTarget == target, self.username == target else { return }
                self.screenSharingAccess = result
                self.updateScreenSharingPill()
            }
        }
    }

    private func updateScreenSharingPill() {
        guard let ready = sharingReady else { return }
        let target = screenSharingAccessTarget ?? ""
        let unauthorized = ready && screenSharingAccess == .notAllowed && !target.isEmpty
        styleSetupPill(
            screenSharingPill,
            title: unauthorized ? "Allow \(target)" : (ready ? "Screen Sharing" : "Enable Screen Sharing"),
            ok: ready && !unauthorized,
            hint: unauthorized
                ? "Screen Sharing is on, but \(target) is not allowed to connect. Click Quick Setup or Sharing Settings to allow \(target)."
                : (ready ? "macOS Screen Sharing is listening on port 5900."
                         : "Click to open System Settings → Sharing → Screen Sharing.")
        )
        if unauthorized {
            screenSharingPill.contentTintColor = .systemOrange
            screenSharingPill.layer?.backgroundColor = NSColor.systemOrange.withAlphaComponent(0.14).cgColor
        }
        updateConnectButton()
    }

    private func updateAccountHint() {
        let empty = account.numberOfItems == 0 && username.isEmpty
        account.placeholderString = empty
            ? "No second account yet — click Quick Setup… or Create Account"
            : "Choose an account or type its short name"
        quickSetupButton.title = empty ? "Create Account…" : "Quick Setup…"
        quickSetupButton.toolTip = empty
            ? "Create a second standard account and configure RmacDP in one administrator prompt."
            : "Create or configure a second macOS account in one administrator prompt."
        if empty {
            setupHint.stringValue = "No second macOS account yet. Use Quick Setup… to create one and enable Screen Sharing in one administrator prompt."
        }
    }

    @objc private func openUsersAndGroupsSettingsAction() {
        openUsersAndGroupsSettings()
    }

    @objc private func requestAccessibilityPermission() {
        let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        let trusted = AXIsProcessTrustedWithOptions(opts)
        if !trusted {
            if upgradeTCCWarning {
                status.stringValue = UpgradeTCCGuard.tccResetAdvice
            }
            if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
                NSWorkspace.shared.open(url)
            }
        }
        refreshSetupStatus()
    }

    private func showAppLocationWarning() {
        let alert = NSAlert()
        alert.messageText = "Move RmacDP to the Applications folder"
        alert.informativeText = "RmacDP was launched from a disk image or an App Translocation folder. Accessibility and Input Monitoring permissions can break after ejecting the DMG or rebooting, and upgrades may prompt repeatedly. Copy RmacDP to /Applications and open it from there."
        alert.addButton(withTitle: "Open Applications Folder")
        alert.addButton(withTitle: "Continue Anyway")
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        NSWorkspace.shared.open(URL(fileURLWithPath: "/Applications"))
        NSWorkspace.shared.activateFileViewerSelecting([Bundle.main.bundleURL])
    }

    // MARK: Unified Quick Setup sheet (one administrator prompt)

    private static let quickSetupStateKey = UnsafeRawPointer(bitPattern: 0x524D4151)!

    private struct QuickSetupSelection {
        let target: String
        let createUser: Bool
        let fullName: String
        let password: String
        let enableSharing: Bool
        let liteDesktop: Bool
        let installLogout: Bool
    }

    private func makeQuickSetupAccessory(_ selection: QuickSetupSelection, alert: NSAlert) -> NSView {
        let targetSummary = NSTextField(labelWithString: selection.target.isEmpty
            ? "Account: (create a new Standard account below)"
            : "Target account: \(selection.target)")
        targetSummary.font = .systemFont(ofSize: NSFont.smallSystemFontSize, weight: .medium)
        targetSummary.textColor = .secondaryLabelColor
        targetSummary.isHidden = selection.createUser

        let createBox = NSButton(checkboxWithTitle: "Create new Standard account", target: nil, action: nil)
        createBox.state = selection.createUser ? .on : .off
        let shortName = NSTextField()
        shortName.placeholderString = "Short name (e.g. second)"
        shortName.stringValue = selection.target
        shortName.setAccessibilityLabel("New account short name")
        let fullName = NSTextField()
        fullName.placeholderString = "Full name (optional)"
        fullName.stringValue = selection.fullName
        fullName.setAccessibilityLabel("New account full name")
        let password = NSSecureTextField()
        password.placeholderString = "Account password"
        password.stringValue = selection.password
        password.setAccessibilityLabel("New account password")
        for field in [shortName, fullName, password] {
            field.translatesAutoresizingMaskIntoConstraints = false
            field.widthAnchor.constraint(equalToConstant: 360).isActive = true
        }
        let accountFields = NSStackView(views: [shortName, fullName, password])
        accountFields.orientation = .vertical
        accountFields.alignment = .leading
        accountFields.spacing = 6
        accountFields.isHidden = !selection.createUser

        let sharingBox = NSButton(
            checkboxWithTitle: "Enable Screen Sharing & allow this account", target: nil, action: nil)
        sharingBox.state = selection.enableSharing ? .on : .off
        let liteBox = NSButton(
            checkboxWithTitle: "Enable Lite Desktop Mode (saves ~700 MB–1 GB RAM)", target: nil, action: nil)
        liteBox.state = selection.liteDesktop ? .on : .off
        let logoutBox = NSButton(
            checkboxWithTitle: "Install Automatic Logout Helper", target: nil, action: nil)
        logoutBox.state = selection.installLogout ? .on : .off

        let stack = NSStackView(views: [targetSummary, createBox, accountFields, sharingBox, liteBox, logoutBox])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 8
        stack.detachesHiddenViews = true

        // Keep the checkbox states and compact accessory height synchronized as
        // the user toggles "Create new Standard account".
        let state = QuickSetupState()
        state.refresh = { [weak state, weak alert] in
            guard let state else { return }
            let creating = createBox.state == .on
            accountFields.isHidden = !creating
            targetSummary.isHidden = creating
            let height: CGFloat = creating ? 204 : 118
            stack.frame = NSRect(x: 0, y: 0, width: 380, height: height)
            alert?.layout()
            state.target = shortName.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            state.fullName = fullName.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            state.password = password.stringValue
            state.createUser = creating
            state.sharing = sharingBox.state == .on
            state.lite = liteBox.state == .on
            state.logout = logoutBox.state == .on
        }
        for field in [shortName, fullName, password] {
            field.target = state
            field.action = #selector(QuickSetupState.refresh(_:))
        }
        for box in [createBox, sharingBox, liteBox, logoutBox] {
            box.target = state
            box.action = #selector(QuickSetupState.refresh(_:))
        }
        state.refresh?()
        objc_setAssociatedObject(stack, Self.quickSetupStateKey, state, .OBJC_ASSOCIATION_RETAIN)
        return stack
    }

    private final class QuickSetupState: NSObject {
        var refresh: (() -> Void)?
        var target = ""
        var fullName = ""
        var password = ""
        var createUser = false
        var sharing = false
        var lite = false
        var logout = false
        @objc func refresh(_ sender: Any?) { refresh?() }
    }

    @objc private func openQuickSetup() {
        guard !quickSetupInFlight else { return }
        let current = username
        let hasSecondary = LogoutSetup.accountChoices(
            recent: UserDefaults.standard.stringArray(forKey: "recentAccounts") ?? [],
            homes: (try? FileManager.default.contentsOfDirectory(atPath: "/Users")) ?? [],
            current: getuid()) { name in
                guard let entry = getpwnam(name)?.pointee, let directory = entry.pw_dir else { return nil }
                return (entry.pw_uid, String(cString: directory))
            }.contains(current)
        let createByDefault = !hasSecondary
        let selection = QuickSetupSelection(
            target: hasSecondary ? current : "",
            createUser: createByDefault,
            fullName: "",
            password: "",
            enableSharing: sharingReady != true || screenSharingAccess == .notAllowed,
            liteDesktop: LiteDesktopSetup.inspect(current) == .standard,
            installLogout: false
        )
        let alert = NSAlert()
        alert.messageText = "Quick Setup…"
        alert.informativeText = "Create or configure a second macOS account and its permissions with one administrator prompt."
        alert.addButton(withTitle: "Run Quick Setup")
        alert.addButton(withTitle: "Cancel")
        let accessory = makeQuickSetupAccessory(selection, alert: alert)
        alert.accessoryView = accessory
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        guard let state = objc_getAssociatedObject(accessory, Self.quickSetupStateKey) as? QuickSetupState else {
            return
        }
        state.refresh?()
        let target = state.target
        if state.createUser {
            guard LogoutGuard.isPlainShortName(target), target != "root", target != NSUserName() else {
                status.stringValue = "Enter a valid short name for the new account (letters, digits, . _ -)."
                return
            }
            guard !state.password.isEmpty else {
                status.stringValue = "Enter a password for the new account."
                return
            }
        } else {
            guard LogoutGuard.isPlainShortName(target), target != NSUserName(),
                  let entry = getpwnam(target)?.pointee, entry.pw_uid >= 501,
                  entry.pw_uid != getuid() else {
                status.stringValue = "Select or enter a valid secondary macOS account."
                return
            }
        }
        runQuickSetup(QuickSetupSelection(
            target: target,
            createUser: state.createUser,
            fullName: state.fullName.isEmpty ? target : state.fullName,
            password: state.password,
            enableSharing: state.sharing,
            liteDesktop: state.lite,
            installLogout: state.logout
        ))
    }

    private func runQuickSetup(_ selection: QuickSetupSelection) {
        let invoker = NSUserName()
        var passwordFile: String?
        if selection.createUser {
            guard let path = QuickSetup.writePasswordFile(selection.password) else {
                status.stringValue = "Couldn’t create the private password file for Quick Setup."
                return
            }
            passwordFile = path
        }
        let bundledAgent = Bundle.main.bundleURL
            .appendingPathComponent("Contents/Helpers/RmacDP Logout Agent.app").path
        let options = QuickSetup.Options(
            target: selection.target,
            invoker: invoker,
            createUser: selection.createUser,
            fullName: selection.createUser ? (selection.fullName.isEmpty ? selection.target : selection.fullName) : nil,
            passwordFile: passwordFile,
            enableSharing: selection.enableSharing,
            liteDesktop: selection.liteDesktop,
            installLogout: selection.installLogout,
            agentApp: selection.installLogout ? bundledAgent : nil
        )
        guard let command = QuickSetup.arguments(bundle: Bundle.main.bundleURL, options: options, invoker: invoker) else {
            if let passwordFile { unlink(passwordFile) }
            status.stringValue = "Quick Setup script is missing. Open a complete RmacDP build."
            return
        }
        quickSetupInFlight = true
        updateConnectButton()
        status.stringValue = "Waiting for administrator approval to set up \(selection.target)…"
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            defer {
                if let passwordFile { unlink(passwordFile) }
            }
            let task = Process()
            task.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
            task.arguments = command
            task.standardOutput = FileHandle.nullDevice
            let errors = Pipe()
            task.standardError = errors
            let message: String
            let completed: Bool
            do {
                try task.run()
                let data = errors.fileHandleForReading.readDataToEndOfFile()
                task.waitUntilExit()
                let detail = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
                completed = task.terminationStatus == 0
                if completed {
                    message = "Quick Setup completed for \(selection.target)."
                } else if detail.contains("(-128)") {
                    message = "Quick Setup cancelled."
                } else {
                    message = "Quick Setup failed. " + String(detail.prefix(220))
                }
            } catch {
                completed = false
                message = "Couldn’t start Quick Setup. " + error.localizedDescription
            }
            DispatchQueue.main.async {
                guard let self else { return }
                self.quickSetupInFlight = false
                self.updateRecentAccounts()
                self.account.stringValue = selection.target
                if completed && selection.createUser {
                    self.savePassword(selection.password, for: selection.target)
                }
                self.refreshSetupStatus()
                self.refreshLogoutSetup()
                if completed && selection.enableSharing {
                    self.checkScreenSharingAccess(for: selection.target)
                }
                self.updateConnectButton()
                self.status.stringValue = message
            }
        }
    }

    private var installingLogoutFor: String?

    private func refreshLogoutSetup() {
        let state = LogoutSetup.inspect(username)
        updateSetupGuide(state)
        let disabled = !logsOutOnClose && state != .invalid
        let hint = disabled ? "Automatic logout is off. Click to turn it on." : state.help
        styleSetupPill(logoutHelperPill, title: installingLogoutFor != nil ? "Installing…" :
                       (disabled ? "Logout Off" : state.title),
                       ok: state == .ready && !disabled, hint: hint)
        logoutHelperPill.isEnabled = installingLogoutFor == nil
        refreshLiteDesktopSetup()
        updateConnectButton()
    }

    private func refreshLiteDesktopSetup() {
        let target = username
        let state = LiteDesktopSetup.inspect(target)
        if let busy = updatingLiteDesktopFor {
            liteDesktopBox.isEnabled = false
            liteDesktopBox.title = "Lite Desktop Mode for \(busy) (saves ~700 MB–1 GB RAM)"
            liteDesktopHint.stringValue = "Waiting for administrator approval to update \(busy)…"
            return
        }
        switch state {
        case .invalid:
            liteDesktopBox.state = .off
            liteDesktopBox.isEnabled = false
            liteDesktopBox.title = "Lite Desktop Mode for second account (saves ~700 MB–1 GB RAM)"
            liteDesktopHint.stringValue = "Select a secondary account on the Connect tab to configure Lite Desktop Mode."
        case .standard:
            liteDesktopBox.state = .off
            liteDesktopBox.isEnabled = true
            liteDesktopBox.title = "Lite Desktop Mode for \(target) (saves ~700 MB–1 GB RAM)"
            liteDesktopHint.stringValue = "Disables ~95 unused macOS background services (Widgets, Siri, Spotlight, iCloud, Wallpaper) for \(target) only. Reversible; takes effect on next sign-in. Your main account is never touched."
        case .lite:
            liteDesktopBox.state = .on
            liteDesktopBox.isEnabled = true
            liteDesktopBox.title = "Lite Desktop Mode for \(target) (active · saves ~700 MB–1 GB RAM)"
            liteDesktopHint.stringValue = "Active for \(target). Non-essential background services are disabled for this account (takes full effect after sign-out & sign-in). Uncheck anytime to restore defaults."
        }
    }

    @objc private func toggleLiteDesktopMode() {
        let target = username
        let current = LiteDesktopSetup.inspect(target)
        guard current != .invalid, updatingLiteDesktopFor == nil else {
            refreshLiteDesktopSetup()
            return
        }
        let enable = liteDesktopBox.state == .on
        if (enable && current == .lite) || (!enable && current == .standard) {
            refreshLiteDesktopSetup()
            return
        }
        let prompt = NSAlert()
        if enable {
            prompt.messageText = "Enable Lite Desktop Mode for \(target)?"
            prompt.informativeText = "This disables ~95 unused macOS consumer background services (Widgets, Siri, Spotlight indexers, iCloud, Wallpaper Aerials) and enables low-VRAM UI defaults strictly for \(target) with SIP enabled.\n\nYour main account (\(NSUserName())) is never modified. Full RAM savings take effect after \(target) signs out and back in."
            prompt.addButton(withTitle: "Enable Lite Desktop")
        } else {
            prompt.messageText = "Restore Standard Desktop for \(target)?"
            prompt.informativeText = "This re-enables all default macOS background services and UI settings for \(target). Changes take full effect after \(target) signs out and back in."
            prompt.addButton(withTitle: "Restore Defaults")
        }
        prompt.addButton(withTitle: "Cancel")
        guard prompt.runModal() == .alertFirstButtonReturn else {
            refreshLiteDesktopSetup()
            return
        }
        guard let command = LiteDesktopSetup.arguments(bundle: Bundle.main.bundleURL,
                                                       target: target,
                                                       invoker: NSUserName(),
                                                       enable: enable) else {
            refreshLiteDesktopSetup()
            status.stringValue = "Lite Desktop script is missing. Open a complete RmacDP build."
            return
        }
        updatingLiteDesktopFor = target
        refreshLiteDesktopSetup()
        status.stringValue = enable
            ? "Waiting for administrator approval to enable Lite Desktop for \(target)…"
            : "Waiting for administrator approval to restore defaults for \(target)…"
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let task = Process()
            task.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
            task.arguments = command
            task.standardOutput = FileHandle.nullDevice
            let errors = Pipe()
            task.standardError = errors
            let message: String
            do {
                try task.run()
                let data = errors.fileHandleForReading.readDataToEndOfFile()
                task.waitUntilExit()
                let detail = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
                if task.terminationStatus == 0 {
                    message = enable
                        ? "Lite Desktop enabled for \(target). Sign \(target) out and back in for full RAM savings."
                        : "Standard desktop restored for \(target). Sign \(target) out and back in to restore all services."
                } else if detail.contains("(-128)") {
                    message = "Lite Desktop change cancelled."
                } else {
                    message = "Lite Desktop update failed. " + String(detail.prefix(220))
                }
            } catch {
                message = "Couldn’t run Lite Desktop optimizer. " + error.localizedDescription
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.updatingLiteDesktopFor = nil
                self.refreshLiteDesktopSetup()
                self.status.stringValue = message
            }
        }
    }

    @objc private func showLogoutHelperHint() {
        let target = username
        let state = LogoutSetup.inspect(target)
        refreshLogoutSetup()
        guard state != .invalid, installingLogoutFor == nil else {
            status.stringValue = state.help
            if state == .invalid {
                window.makeFirstResponder(account)
                account.selectText(nil)
            }
            return
        }
        if !logsOutOnClose {
            let prompt = NSAlert()
            prompt.messageText = "Turn on automatic logout?"
            prompt.informativeText = "Closing a viewer or disconnecting will request a normal logout for its remote account. This applies to all viewers and may close apps with unsaved work."
            prompt.addButton(withTitle: "Turn On")
            prompt.addButton(withTitle: "Cancel")
            guard prompt.runModal() == .alertFirstButtonReturn else { return }
            logOutOnClose.state = .on
            UserDefaults.standard.set(true, forKey: "logOutOnClose")
            refreshLogoutSetup()
            if state == .ready { return }
        }
        let alert = NSAlert()
        alert.messageText = "Automatic logout for \(target)"
        alert.informativeText = state.help + "\n\nSetup installs a helper that lets \(NSUserName()) request a normal logout without another administrator prompt. It adds a background agent to \(target)’s login items. Setup won’t log anyone out."
        let install = state == .install || state == .repair
        if state == .ready { alert.informativeText = state.help }
        if install { alert.informativeText += "\n\nAt the next direct sign-in, the agent offers a one-time permission check." }
        if state == .permission || state == .denied {
            alert.informativeText = state.help + "\n\nIf Finish Setup is missing, use Copy Agent Path and open it with ⇧⌘G in Finder in that account."
        }
        alert.addButton(withTitle: install ? "Set Up Logout" : "Done")
        let offersPath = state == .permission || state == .denied
        if offersPath { alert.addButton(withTitle: "Copy Agent Path") }
        alert.addButton(withTitle: install ? "Cancel" : "Repair Setup")
        let action = alert.runModal()
        if offersPath && action == .alertSecondButtonReturn {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(LogoutSetup.agent, forType: .string)
            return
        }
        let installResponse: NSApplication.ModalResponse = install ? .alertFirstButtonReturn :
            (offersPath ? .alertThirdButtonReturn : .alertSecondButtonReturn)
        guard action == installResponse,
              username == target, LogoutSetup.inspect(target) != .invalid else { return }
        if !install {
            let repair = NSAlert()
            repair.messageText = "Repair logout for \(target)?"
            repair.informativeText = "This reinstalls the system helper and the login agent for \(target). It authorizes \(NSUserName()) to request a normal logout without an administrator prompt."
            repair.addButton(withTitle: "Repair Setup")
            repair.addButton(withTitle: "Cancel")
            guard repair.runModal() == .alertFirstButtonReturn else { return }
        }
        guard let command = LogoutSetup.arguments(bundle: Bundle.main.bundleURL, target: target,
                                                   invoker: NSUserName()) else {
            status.stringValue = "Setup files are missing. Open a complete RmacDP build."
            return
        }
        installingLogoutFor = target
        refreshLogoutSetup()
        status.stringValue = "Waiting for administrator approval to set up logout for \(target)…"
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let task = Process()
            task.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
            task.arguments = command
            task.standardOutput = FileHandle.nullDevice
            let errors = Pipe()
            task.standardError = errors
            let message: String
            let completed: Bool
            do {
                try task.run()
                let data = errors.fileHandleForReading.readDataToEndOfFile()
                task.waitUntilExit()
                let detail = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
                completed = task.terminationStatus == 0
                if completed {
                    message = "Installed for \(target). Sign in directly and choose Check Permission."
                } else if detail.contains("(-128)") {
                    message = "Logout setup cancelled."
                } else {
                    message = "Logout setup failed. " + String(detail.prefix(220))
                }
            } catch {
                completed = false
                message = "Couldn’t start logout setup. " + error.localizedDescription
            }
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.installingLogoutFor = nil
                self.refreshLogoutSetup()
                self.status.stringValue = message
                if completed, LogoutSetup.inspect(target) == .permission {
                    self.showAgentInstructions(target)
                }
            }
        }
    }

    private func showAgentInstructions(_ target: String) {
        let alert = NSAlert()
        alert.messageText = "Finish setup in \(target)"
        alert.informativeText = LogoutSetup.permission.help
        alert.addButton(withTitle: "Done")
        alert.runModal()
    }

    @objc private func showRuntimeHint() {
        let hasNode = DesktopViewer.findNodeExecutable() != nil
        if !hasNode {
            status.stringValue = "The viewer runtime is missing. Reinstall the complete RmacDP app."
        } else {
            status.stringValue = "Bundled noVNC-ARD viewer files are missing. Rebuild RmacDP."
        }
    }

    @objc private func relaunchApp() {
        let bundlePath = Bundle.main.bundlePath
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/sh")
        task.arguments = ["-c", "sleep 0.35 && /usr/bin/open -n \"$1\"", "_", bundlePath]
        try? task.run()
        NSApp.terminate(nil)
    }

    private static var savedPasswordsURL: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support")
        // Preserve the existing on-disk location across the rename.
        return base.appendingPathComponent("RmacDP Experimental", isDirectory: true)
            .appendingPathComponent("passwords.json")
    }

    // BEGIN password-vault
    /// Encrypts saved account passwords at rest with AES-256-GCM using a
    /// 32-byte master secret held in the macOS Keychain (not derivable from
    /// hardware UUID alone), plus a random salt in the file header. V1
    /// envelopes (hardware UUID + UID) are accepted for legacy reads only
    /// and are migrated to V2 on the next successful write; writes never
    /// downgrade to V1 when the Keychain is unavailable.
    enum PasswordVault {
        private static let magicV1 = Data("RMACDP-ENC-V1\n".utf8)
        private static let magicV2 = Data("RMACDP-ENC-V2\n".utf8)
        private static let saltLength = 32
        private static let infoV1 = Data("local.rmacdp.password-store.v1".utf8)
        private static let infoV2 = Data("local.rmacdp.password-store.v2".utf8)

        static func machineUUID() -> String {
            let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPlatformExpertDevice"))
            guard service != 0 else { return "" }
            defer { IOObjectRelease(service) }
            guard let prop = IORegistryEntryCreateCFProperty(
                service, kIOPlatformUUIDKey as CFString, kCFAllocatorDefault, 0
            )?.takeRetainedValue() as? String else {
                return ""
            }
            return prop
        }

        static func deriveKey(machineID: String, uid: uid_t, salt: Data) -> SymmetricKey {
            let ikm = SymmetricKey(data: Data("\(machineID):\(uid):rmacdp".utf8))
            return HKDF<SHA256>.deriveKey(
                inputKeyMaterial: ikm,
                salt: salt,
                info: infoV1,
                outputByteCount: 32
            )
        }

        static func deriveKey(masterKey: Data, salt: Data) -> SymmetricKey {
            HKDF<SHA256>.deriveKey(
                inputKeyMaterial: SymmetricKey(data: masterKey),
                salt: salt,
                info: infoV2,
                outputByteCount: 32
            )
        }

        private static func randomSalt() -> Data? {
            var saltBytes = [UInt8](repeating: 0, count: saltLength)
            guard SecRandomCopyBytes(kSecRandomDefault, saltBytes.count, &saltBytes) == errSecSuccess else {
                return nil
            }
            return Data(saltBytes)
        }

        static func seal(_ dict: [String: String], machineID: String = machineUUID(),
                         uid: uid_t = getuid(), masterKey: Data?) -> Data? {
            guard let masterKey, masterKey.count == 32,
                  let plaintext = try? JSONEncoder().encode(dict),
                  let salt = randomSalt() else { return nil }
            let key = deriveKey(masterKey: masterKey, salt: salt)
            guard let box = try? AES.GCM.seal(plaintext, using: key),
                  let combined = box.combined else { return nil }
            var out = Data()
            out.append(magicV2)
            out.append(salt)
            out.append(combined)
            return out
        }

        /// Decrypts a V2 (Keychain master key) or V1 (hardware UUID) vault, or
        /// falls back to legacy plaintext JSON. Returns `migrated = true` whenever
        /// the file should be re-sealed in V2 (legacy plaintext, or V1 ciphertext
        /// opened while a Keychain master key is available).
        static func open(_ data: Data, machineID: String = machineUUID(), uid: uid_t = getuid(),
                         masterKey: Data? = nil) -> (passwords: [String: String], migrated: Bool)? {
            let validMaster = masterKey?.count == 32 ? masterKey : nil
            let body: Data
            let isV2: Bool
            let needsMigration: Bool
            if data.starts(with: magicV2) {
                guard validMaster != nil else { return nil }
                body = Data(data.dropFirst(magicV2.count))
                isV2 = true
                needsMigration = false
            } else if data.starts(with: magicV1) {
                guard !machineID.isEmpty else { return nil }
                body = Data(data.dropFirst(magicV1.count))
                isV2 = false
                needsMigration = validMaster != nil
            } else if let legacy = try? JSONDecoder().decode([String: String].self, from: data) {
                return (legacy, true)
            } else {
                return nil
            }
            guard body.count > saltLength else { return nil }
            let salt = Data(body.prefix(saltLength))
            let contentKey: SymmetricKey
            if isV2, let validMaster {
                contentKey = deriveKey(masterKey: validMaster, salt: salt)
            } else {
                contentKey = deriveKey(machineID: machineID, uid: uid, salt: salt)
            }
            let combined = Data(body.dropFirst(saltLength))
            guard let box = try? AES.GCM.SealedBox(combined: combined),
                  let plaintext = try? AES.GCM.open(box, using: contentKey),
                  let dict = try? JSONDecoder().decode([String: String].self, from: plaintext) else {
                return nil
            }
            return (dict, needsMigration)
        }

        /// Account names are compared case-insensitively everywhere else, so
        /// the vault keeps one canonical key per account regardless of how the
        /// short name was typed.
        static func accountKey(_ name: String) -> String {
            name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        }
    }

    /// Stores the 32-byte password-vault master secret in the user's login
    /// keychain (never in `passwords.json` or UserDefaults). Reads without user
    /// presence so background prewarm and auto-fill stay non-interactive.
    enum PasswordKeychain {
        private static let service = "local.rmacdp.password-store.key"
        private static let account = "master-v1"
        private static let lock = NSLock()
        private static var cached: Data?

        static func masterKey() -> Data? {
            lock.lock()
            defer { lock.unlock() }
            if let cached { return cached }
            if let existing = readItem(), existing.count == 32 {
                cached = existing
                return existing
            }
            var bytes = [UInt8](repeating: 0, count: 32)
            guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
                return nil
            }
            let candidate = Data(bytes)
            let status = addItem(candidate)
            if status == errSecSuccess {
                cached = candidate
                return candidate
            }
            // Another process (or a concurrent launch) won the create race:
            // adopt the stored value rather than overwriting it.
            if status == errSecDuplicateItem, let existing = readItem(), existing.count == 32 {
                cached = existing
                return existing
            }
            return nil
        }

        private static func baseQuery() -> [CFString: Any] {
            [
                kSecClass: kSecClassGenericPassword,
                kSecAttrService: service,
                kSecAttrAccount: account,
            ]
        }

        private static func readItem() -> Data? {
            var query = baseQuery()
            query[kSecReturnData] = true
            query[kSecMatchLimit] = kSecMatchLimitOne
            var result: AnyObject?
            let status = SecItemCopyMatching(query as CFDictionary, &result)
            guard status == errSecSuccess else { return nil }
            return result as? Data
        }

        private static func addItem(_ key: Data) -> OSStatus {
            var item = baseQuery()
            item[kSecValueData] = key
            item[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlock
            return SecItemAdd(item as CFDictionary, nil)
        }
    }
    // END password-vault

    private var currentPassword: String {
        passwordVisible ? visiblePasswordField.stringValue : passwordField.stringValue
    }

    private func setCurrentPassword(_ value: String) {
        passwordField.stringValue = value
        visiblePasswordField.stringValue = value
    }

    private func updatePasswordControls() {
        if passwordLocked { passwordVisible = false }
        passwordField.isHidden = passwordVisible
        visiblePasswordField.isHidden = !passwordVisible
        passwordField.isEditable = !passwordLocked
        passwordField.isEnabled = !passwordLocked
        visiblePasswordField.isEditable = !passwordLocked
        visiblePasswordField.isEnabled = !passwordLocked
        togglePasswordViewButton.isEnabled = !passwordLocked
        togglePasswordViewButton.image = NSImage(
            systemSymbolName: passwordVisible ? "eye.slash" : "eye",
            accessibilityDescription: passwordVisible ? "Hide password" : "Show password"
        )
        togglePasswordLockButton.image = NSImage(
            systemSymbolName: passwordLocked ? "lock.fill" : "lock.open",
            accessibilityDescription: passwordLocked ? "Unlock password" : "Lock password"
        )
        togglePasswordLockButton.contentTintColor = passwordLocked ? .systemOrange : nil
    }

    private func authenticateOwner(reason: String, completion: @escaping (Bool) -> Void) {
        let ctx = LAContext()
        var error: NSError?
        guard ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            DispatchQueue.main.async { completion(false) }
            return
        }
        ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { success, _ in
            DispatchQueue.main.async { completion(success) }
        }
    }

    @objc private func togglePasswordVisibility() {
        guard !passwordLocked else { return }
        if passwordVisible {
            let val = currentPassword
            passwordVisible = false
            setCurrentPassword(val)
            updatePasswordControls()
            return
        }
        authenticateOwner(reason: "view the saved account password") { [weak self] ok in
            guard let self, ok, !self.passwordLocked else { return }
            let val = self.currentPassword
            self.passwordVisible = true
            self.setCurrentPassword(val)
            self.updatePasswordControls()
        }
    }

    @objc private func togglePasswordLock() {
        if !passwordLocked {
            let val = currentPassword
            passwordLocked = true
            UserDefaults.standard.set(true, forKey: "passwordLocked")
            setCurrentPassword(val)
            if !username.isEmpty && !val.isEmpty {
                savePassword(val, for: username)
            }
            updatePasswordControls()
            return
        }
        authenticateOwner(reason: "unlock the saved account password") { [weak self] ok in
            guard let self, ok else { return }
            let val = self.currentPassword
            self.passwordLocked = false
            UserDefaults.standard.set(false, forKey: "passwordLocked")
            self.setCurrentPassword(val)
            self.updatePasswordControls()
        }
    }

    private enum VaultReadResult {
        case empty
        case loaded([String: String])
        case unreadable
        /// Vault is V2 (or a V2 key existed) but Keychain access failed, so
        /// writing a V1 or empty dict would destroy recoverable secrets.
        case keyUnavailable
    }

    private func readSavedPasswordsResult() -> VaultReadResult {
        let url = Self.savedPasswordsURL
        guard FileManager.default.fileExists(atPath: url.path) else {
            return .empty
        }
        guard let data = try? Data(contentsOf: url) else { return .unreadable }
        let masterKey = PasswordKeychain.masterKey()
        if masterKey == nil, data.starts(with: Data("RMACDP-ENC-V2\n".utf8)) {
            return .keyUnavailable
        }
        guard let result = PasswordVault.open(data, masterKey: masterKey) else {
            return .unreadable
        }
        if result.migrated {
            writeSavedPasswords(result.passwords)
        }
        return .loaded(result.passwords)
    }

    private func readSavedPasswords() -> [String: String] {
        switch readSavedPasswordsResult() {
        case .loaded(let dict): return dict
        case .empty, .unreadable, .keyUnavailable: return [:]
        }
    }

    private func backupUnreadableVaultIfNeeded() {
        let url = Self.savedPasswordsURL
        guard FileManager.default.fileExists(atPath: url.path) else { return }
        let stamp = Int(Date().timeIntervalSince1970)
        let backup = url.deletingLastPathComponent()
            .appendingPathComponent("passwords.unreadable-\(stamp).bak")
        if (try? FileManager.default.copyItem(at: url, to: backup)) != nil {
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: backup.path)
        }
    }

    private func writeSavedPasswords(_ dict: [String: String]) {
        // Never silently downgrade to V1 (hardware UUID + UID) when the
        // Keychain master key is unavailable. A Keychain denial would
        // otherwise write every saved password under the old weak key.
        guard let masterKey = PasswordKeychain.masterKey(), masterKey.count == 32 else {
            status.stringValue = "Saved passwords were not written because the Keychain is unavailable."
            return
        }
        let url = Self.savedPasswordsURL
        let dir = url.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        guard let data = PasswordVault.seal(dict, masterKey: masterKey) else { return }
        // Create the temporary file with 0600 from the start. Data.write(.atomic)
        // uses the process umask (usually 0644), briefly exposing ciphertext to
        // other users before a separate chmod could run.
        let temporary = dir.appendingPathComponent(".passwords.\(getpid()).\(UInt32.random(in: 0...UInt32.max)).tmp")
        let descriptor = open(temporary.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        guard descriptor >= 0 else { return }
        defer { unlink(temporary.path) }
        let written = data.withUnsafeBytes { raw -> Int in
            var offset = 0
            while offset < raw.count {
                let n = Darwin.write(descriptor, raw.baseAddress!.advanced(by: offset), raw.count - offset)
                if n <= 0 {
                    if errno == EINTR { continue }
                    return -1
                }
                offset += n
            }
            return offset
        }
        guard written == data.count, fsync(descriptor) == 0 else {
            close(descriptor)
            return
        }
        guard close(descriptor) == 0, rename(temporary.path, url.path) == 0 else { return }
    }

    private func loadSavedPassword(for accountName: String) {
        let key = PasswordVault.accountKey(accountName)
        guard !key.isEmpty else {
            setCurrentPassword("")
            return
        }
        let saved = readSavedPasswords()
        let password = saved[key] ?? saved.first { $0.key.lowercased() == key }?.value ?? ""
        setCurrentPassword(password)
    }

    private func savePassword(_ password: String, for accountName: String) {
        let key = PasswordVault.accountKey(accountName)
        guard !key.isEmpty, !password.isEmpty else { return }
        var dict: [String: String]
        switch readSavedPasswordsResult() {
        case .loaded(let existing):
            dict = existing
        case .empty:
            dict = [:]
        case .unreadable:
            backupUnreadableVaultIfNeeded()
            dict = [:]
        case .keyUnavailable:
            // Never overwrite a Keychain-protected vault with a degraded one.
            return
        }
        // Drop any legacy mixed-case entry for the same account so one account
        // never has two saved passwords that disagree only by case.
        for existing in Array(dict.keys) where existing.lowercased() == key {
            dict.removeValue(forKey: existing)
        }
        dict[key] = password
        writeSavedPasswords(dict)
    }

    private func deletePassword(for accountName: String) {
        let key = PasswordVault.accountKey(accountName)
        guard !key.isEmpty else { return }
        // Refuse to re-seal a V1 vault without a Keychain key: saving would
        // otherwise silently keep the weak hardware-UUID encryption.
        guard PasswordKeychain.masterKey() != nil else {
            status.stringValue = "Saved passwords were not updated because the Keychain is unavailable."
            return
        }
        guard case .loaded(var dict) = readSavedPasswordsResult() else { return }
        var changed = false
        for existing in Array(dict.keys) where existing.lowercased() == key {
            dict.removeValue(forKey: existing)
            changed = true
        }
        if changed { writeSavedPasswords(dict) }
    }

    @objc private func launcherTabChanged() {
        let showSettings = launcherTabs.selectedSegment == 1
        connectTabStack?.isHidden = showSettings
        settingsTabStack?.isHidden = !showSettings
        if showSettings { refreshLiteDesktopSetup() }
        fitExperimentalWindowHeight()
    }

    /// Debounces password-vault writes while the user types. Each write derives
    /// a fresh HKDF key and performs an atomic rename, so doing it per keystroke
    /// blocks the main thread and stores partial passwords.
    private var passwordSaveTimer: Timer?
    private var pendingPasswordSave: (account: String, password: String)?
    private static let passwordSaveDelay: TimeInterval = 0.6

    private func schedulePasswordSave(_ password: String, for account: String) {
        pendingPasswordSave = (account, password)
        passwordSaveTimer?.invalidate()
        passwordSaveTimer = Timer.scheduledTimer(withTimeInterval: Self.passwordSaveDelay, repeats: false) { [weak self] _ in
            self?.flushPendingPasswordSave()
        }
    }

    private func flushPendingPasswordSave() {
        passwordSaveTimer?.invalidate()
        passwordSaveTimer = nil
        guard let pending = pendingPasswordSave else { return }
        pendingPasswordSave = nil
        savePassword(pending.password, for: pending.account)
    }

    private var prewarmAccountTask: Task<Void, Never>?
    private var lastPrewarmAt = Date.distantPast
    private let prewarmCooldown: TimeInterval = 30

    private func prewarmAccountCheckIfNeeded(force: Bool = false) {
        guard desktopViewers.isEmpty, !openingViewer, probe == nil else { return }
        let now = Date()
        guard force || now.timeIntervalSince(lastPrewarmAt) >= prewarmCooldown else { return }
        let name = username
        guard !name.isEmpty,
              name.caseInsensitiveCompare(NSUserName()) != .orderedSame,
              let user = getpwnam(name),
              user.pointee.pw_uid != getuid() else { return }
        lastPrewarmAt = now
        prewarmAccountTask?.cancel()
        let userID = user.pointee.pw_uid
        prewarmAccountTask = Task.detached(priority: .utility) { [weak self] in
            guard let self, !Task.isCancelled else { return }
            _ = await self.fixedResolutionProblem(username: name, userID: userID)
        }
    }

    private func fitExperimentalWindowHeight() {
        guard !isOffConsole, let content = launcherContent else { return }
        content.layoutSubtreeIfNeeded()
        let fittedHeight = ceil(content.fittingSize.height) + 48
        let targetHeight = max(380, min(fittedHeight, 800))
        let current = window.contentLayoutRect.size
        if abs(current.height - targetHeight) > 1 {
            window.setContentSize(NSSize(width: max(520, current.width), height: targetHeight))
        }
    }

    func controlTextDidChange(_ notification: Notification) {
        if let field = notification.object as? NSTextField,
           field === passwordField || field === visiblePasswordField {
            let val = field.stringValue
            if field === passwordField {
                visiblePasswordField.stringValue = val
            } else {
                passwordField.stringValue = val
            }
            if !username.isEmpty {
                if val.isEmpty {
                    passwordSaveTimer?.invalidate()
                    passwordSaveTimer = nil
                    pendingPasswordSave = nil
                    deletePassword(for: username)
                } else {
                    schedulePasswordSave(val, for: username)
                }
            }
            return
        }
        updateConnectButton()
        if let pending = pendingPasswordSave, username != pending.account {
            flushPendingPasswordSave()
        }
        loadSavedPassword(for: username)
        refreshLogoutSetup()
        screenSharingAccess = .unknown
        screenSharingAccessTarget = nil
        screenSharingAccessTask?.cancel()
        if sharingReady == true { checkScreenSharingAccess(for: username) }
    }

    func comboBoxSelectionDidChange(_ notification: Notification) {
        DispatchQueue.main.async {
            self.updateConnectButton()
            self.flushPendingPasswordSave()
            self.loadSavedPassword(for: self.username)
            self.refreshLogoutSetup()
            self.prewarmAccountCheckIfNeeded(force: true)
        }
    }

    @objc private func updateLaunchOptions() {
        let enabled = keepAwake.state == .on
        UserDefaults.standard.set(enabled, forKey: "keepAwake")
        UserDefaults.standard.set(minimizeLauncher.state == .on, forKey: "minimizeLauncher")
        UserDefaults.standard.set(logOutOnClose.state == .on, forKey: "logOutOnClose")
        refreshLogoutSetup()
        UserDefaults.standard.set(preferThousandsBox.state == .on, forKey: "preferThousands")
        let forwardShortcuts = forwardShortcutsBox.state == .on
        let autoClipboard = autoSyncClipboardBox.state == .on
        UserDefaults.standard.set(forwardShortcuts, forKey: "forwardSystemShortcuts")
        UserDefaults.standard.set(autoClipboard, forKey: "autoSyncClipboard")
        let idleAutoHibernate = idleHibernateBox.state == .on
        UserDefaults.standard.set(idleAutoHibernate, forKey: "idleAutoHibernate")
        inputShield.forwardFocusedShortcuts = forwardShortcuts
        for viewer in desktopViewers.values {
            viewer.autoSyncClipboard = autoClipboard
            viewer.idleHibernateMinutes = idleAutoHibernate ? IdleHibernationPolicy.defaultIdleMinutes : 0
        }
        if !inputShield.isActive && !inputShield.start(promptForAccessibility: true) {
            status.stringValue = "Grant Accessibility to activate the input shield before connecting."
        }
        updateShieldBadge()
        updateConnectButton()
        if enabled, sleepActivity == nil {
            sleepActivity = ProcessInfo.processInfo.beginActivity(
                options: .idleSystemSleepDisabled, reason: "Keep the remote desktop available"
            )
        } else if !enabled, let sleepActivity {
            ProcessInfo.processInfo.endActivity(sleepActivity)
            self.sleepActivity = nil
        }
    }

    /// What to hand DesktopViewer: [] lets it choose, otherwise one
    /// "WIDTHxHEIGHT@1" entry per virtual display. The @1 is the 1x scale the
    /// viewer accepts; display identity comes from the entry order.
    private var experimentalViewerResolutions: [String] {
        let first = experimentalFirstPicker.titleOfSelectedItem ?? Self.defaultExperimentalResolution
        guard experimentalCountPicker.indexOfSelectedItem == 1 else {
            return ["\(first)@1"]
        }
        let second = experimentalSecondPicker.titleOfSelectedItem ?? Self.defaultExperimentalResolution
        return ["\(first)@1", "\(second)@1"]
    }

    private func makeExperimentalDisplayViews() -> [NSView] {
        let heading = NSTextField(labelWithString: "Virtual displays (experimental)")
        heading.font = .systemFont(ofSize: NSFont.systemFontSize, weight: .semibold)
        heading.textColor = .systemIndigo

        func row(_ title: String, _ control: NSView) -> NSStackView {
            let label = NSTextField(labelWithString: title)
            label.alignment = .right
            label.widthAnchor.constraint(equalToConstant: 76).isActive = true
            let stack = NSStackView(views: [label, control])
            stack.orientation = .horizontal
            stack.alignment = .centerY
            stack.spacing = 8
            return stack
        }

        let secondRow = row("Display 2", experimentalSecondPicker)
        secondRow.isHidden = true
        experimentalSecondRow = secondRow
        experimentalWarning.isHidden = true
        experimentalDisplayOptionsChanged()
        return [
            heading,
            row("Displays", experimentalCountPicker),
            row("Display 1", experimentalFirstPicker),
            secondRow,
            experimentalWarning,
        ]
    }

    @objc private func experimentalDisplayOptionsChanged() {
        let dual = experimentalCountPicker.indexOfSelectedItem == 1
        experimentalSecondRow?.isHidden = !dual
        experimentalWarning.isHidden = false
        experimentalWarning.stringValue = dual ? Self.dualWarningText : Self.fixedWarningText
        fitExperimentalWindowHeight()
    }

    private var isOffConsole: Bool {
        let session = CGSessionCopyCurrentDictionary() as? [String: Any]
        return (session?[kCGSessionOnConsoleKey as String] as? Bool) == false
    }

    private func updateRecentAccounts() {
        let defaults = UserDefaults.standard
        var recent = defaults.stringArray(forKey: "recentAccounts") ?? []
        if let lastAccount {
            recent.removeAll { $0.caseInsensitiveCompare(lastAccount) == .orderedSame }
            recent.insert(lastAccount, at: 0)
        }
        recent = Array(recent.prefix(8))
        defaults.set(recent, forKey: "recentAccounts")
        account.removeAllItems()
        let homes = (try? FileManager.default.contentsOfDirectory(atPath: "/Users")) ?? []
        let choices = LogoutSetup.accountChoices(recent: recent, homes: homes, current: getuid()) { name in
            guard let entry = getpwnam(name)?.pointee, let directory = entry.pw_dir else { return nil }
            return (entry.pw_uid, String(cString: directory))
        }
        account.addItems(withObjectValues: choices)
    }

    private func updateConnectionStatus() {
        guard let port else { return }
        let viewerCount = max(desktopViewers.count, activeConnections)
        let label = viewerCount == 1 ? "1 viewer" : "\(viewerCount) viewers"
        connectionStatus.stringValue = "Relay \(port.rawValue)  ·  \(label)"
        disconnect.title = desktopViewers.count > 1 ? "Disconnect All" : "Disconnect"
        disconnect.isEnabled = activeConnections > 0 || !desktopViewers.isEmpty
    }

    private var username: String {
        account.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func updateConnectButton() {
        let ready = port != nil && probe == nil && !openingViewer
        let name = username
        let differentAccount = !name.isEmpty && name.caseInsensitiveCompare(NSUserName()) != .orderedSame
        let busy = probe != nil || openingViewer
        let pickersEnabled = !busy && desktopViewers.isEmpty
        connect.title = differentAccount && name.count <= 18 ? "Connect to \(name)" : "Connect"
        let shieldReady = inputShield.isActive
        let logoutState = differentAccount ? LogoutSetup.inspect(name) : .invalid
        let targetSharingAccess: ScreenSharingAccess =
            (screenSharingAccessTarget == name) ? screenSharingAccess : .unknown
        let requirement = ConnectRequirements.evaluate(
            relayReady: port != nil,
            busy: busy,
            shieldActive: shieldReady,
            differentAccount: differentAccount,
            accountName: name,
            sharingReady: sharingReady,
            sharingAccess: targetSharingAccess,
            logsOutOnClose: logsOutOnClose,
            logoutState: logoutState
        )
        connect.isEnabled = ready && requirement.isReady
        switch requirement {
        case .ready:
            connect.toolTip = nil
        case .busy:
            connect.toolTip = "Wait for the current connection to finish."
        case .relayStarting:
            connect.toolTip = "Starting the local relay…"
        case .shieldRequired:
            connect.toolTip = "Grant Accessibility and activate the input shield first."
        case .accountRequired:
            connect.toolTip = "Select or create a second macOS account first."
        case .sharingRequired:
            connect.toolTip = "Enable Screen Sharing first."
        case .sharingAccessRequired(let accountName):
            connect.toolTip = "Allow \(accountName) in Screen Sharing first (use Quick Setup or Sharing Settings)."
        case .logoutRequired(let state):
            switch state {
            case .repair:
                connect.toolTip = "Update or repair the logout helper before connecting (or turn off automatic logout in Settings)."
            case .permission, .denied:
                connect.toolTip = "Finish logout permission in the second account before connecting (or turn off automatic logout in Settings)."
            default:
                connect.toolTip = "Set up automatic logout before connecting (or turn off automatic logout in Settings)."
            }
        }
        let reconnectReady: Bool
        if let last = lastAccount, !last.isEmpty,
           last.caseInsensitiveCompare(NSUserName()) != .orderedSame {
            let lastSharingAccess: ScreenSharingAccess =
                (screenSharingAccessTarget == last) ? screenSharingAccess : .unknown
            reconnectReady = ConnectRequirements.evaluate(
                relayReady: port != nil,
                busy: busy,
                shieldActive: shieldReady,
                differentAccount: true,
                accountName: last,
                sharingReady: sharingReady,
                sharingAccess: lastSharingAccess,
                logsOutOnClose: logsOutOnClose,
                logoutState: LogoutSetup.inspect(last)
            ).isReady
        } else {
            reconnectReady = false
        }
        reconnect.isEnabled = ready && reconnectReady
        if busy {
            busySpinner.startAnimation(nil)
        } else {
            busySpinner.stopAnimation(nil)
        }
        experimentalCountPicker.isEnabled = pickersEnabled
        experimentalFirstPicker.isEnabled = pickersEnabled
        experimentalSecondPicker.isEnabled = pickersEnabled
        setupAction.isEnabled = pickersEnabled && logoutAttempts.isEmpty && installingLogoutFor == nil
        let relaunchNeeded = (AXIsProcessTrusted() && !inputShield.isActive)
            || upgradeTCCWarning
            || (!CGPreflightListenEventAccess() && userRequestedInputMonitoring)
        relaunchPill.isHidden = !relaunchNeeded
        relaunchPill.isEnabled = pickersEnabled && logoutCompletionTimers.isEmpty
        // The color mode is negotiated when a viewer loads, so a live viewer
        // keeps the mode it was created with. Lock the checkbox while one is
        // open or connecting so its state always matches what is running.
        preferThousandsBox.isEnabled = pickersEnabled
        if pickersEnabled {
            preferThousandsBox.toolTip = nil
        } else {
            preferThousandsBox.toolTip = "Disconnect the viewer before changing the color mode."
        }
    }

    private func startRelay(preferredPort: NWEndpoint.Port) {
        do {
            let relay = try Relay(port: preferredPort)
            self.relay = relay
            relay.start(onReady: { port in
                DispatchQueue.main.async {
                    self.port = port
                    self.updateConnectButton()
                    self.updateConnectionStatus()
                    if let name = self.launchAccount {
                        self.launchAccount = nil
                        self.openViewer(username: name)
                    }
                }
            }, onError: { error in
                DispatchQueue.main.async {
                    if preferredPort != .any, error == .posix(.EADDRINUSE) {
                        self.startRelay(preferredPort: .any)
                    } else {
                        self.connectionStatus.stringValue = "Local relay unavailable"
                        self.status.stringValue = "Couldn’t start the local connection. \(error.localizedDescription)"
                    }
                }
            }, onConnectionsChanged: { count in
                DispatchQueue.main.async {
                    self.activeConnections = count
                    self.updateConnectionStatus()
                }
            })
        } catch {
            connectionStatus.stringValue = "Local relay unavailable"
            status.stringValue = "Couldn’t start the local connection. \(error.localizedDescription)"
        }
    }

    @objc private func disconnectViewer() {
        disconnectViewers(loggingOut: true)
    }

    /// Disconnects every viewer. A user disconnect may log each account out
    /// first when that option is on. A safety disconnect never does: the
    /// session was not verified for logout, and logging out could compound the
    /// problem that forced the disconnect.
    private func disconnectViewers(loggingOut: Bool) {
        // A probe that is still in flight must not outlive the disconnect:
        // finishProbe() only checks `probe === connection`, so leaving it set
        // let a late probe reopen a viewer and overwrite the status text.
        // Clear the property before cancelling so the state handler cannot
        // reach finishProbe() through the same reference.
        let pendingProbe = probe
        probe = nil
        pendingProbe?.cancel()
        consoleDisplayMonitor?.cancel()
        consoleDisplayMonitor = nil
        builtInDisplayGuard = BuiltInDisplayGuard()
        openingViewer = false
        connectionTicket = UUID()
        if connectingUID != nil { endConnecting() }
        let closing = Array(desktopViewers.keys)
        if !loggingOut || !logsOutOnClose {
            // Opt-out and safety paths close the viewers and keep every login.
            // Allow the user to reconnect to that still-running session afterwards.
            logoutReconnectOffers = LogoutReconnectOfferRegistry()
            // Include attempts whose viewer already closed while their delayed
            // helper request is still pending.
            let cancelTracking = Set(desktopViewers.keys).union(logoutAttempts.keys)
            for userID in cancelTracking { cancelLogoutTracking(for: userID) }
            for userID in closing { stopViewer(for: userID) }
            inputShield.resetAll()
            relay?.disconnectViewers()
            status.stringValue = "Viewers disconnected. Use Reconnect to open the last account."
        } else {
            var waitingForShortcut = false
            var explained = false
            for (userID, viewer) in desktopViewers {
                switch beginLogout(for: viewer, userID: userID,
                                   username: viewer.targetAccount) {
                case .started, .alreadyInFlight:
                    waitingForShortcut = true
                case .refused:
                    // Keep the account signed in, but still honor the
                    // disconnect: the viewer closes either way.
                    explained = true
                    stopViewer(for: userID)
                case .skipped:
                    stopViewer(for: userID)
                }
            }
            if waitingForShortcut {
                // Keep the relay alive for the RFB flush window; each attempt
                // stops its own viewer when the shortcut has been sent. A
                // viewer reopened in that window keeps the relay up.
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
                    guard let self, self.desktopViewers.isEmpty else { return }
                    self.relay?.disconnectViewers()
                }
                if !explained {
                    status.stringValue = "Logging the remote accounts out and disconnecting…"
                }
            } else {
                inputShield.resetAll()
                relay?.disconnectViewers()
                if !explained {
                    status.stringValue = "Viewers disconnected. Use Reconnect to open the last account."
                }
            }
        }
        viewerDisplayConfigurations.removeAll()
        pendingDisplayConfiguration = []
        dualDisplayFailureGuard.reset()
        updateConnectButton()
        updateConnectionStatus()
    }

    /// Emergency path for the menu bar. The regular disconnect is idempotent, so
    /// invoking this while nothing is open is a harmless no-op.
    @objc func disconnectAllViewers() {
        disconnectViewer()
    }

    private func stopViewer(for userID: uid_t) {
        // A logout watch belongs to the account, not this viewer: it keeps
        // running after the viewer closes and is cancelled only by a reopen,
        // a safety disconnect, or its own bounded completion.
        inputShield.reset(uid: userID)
        desktopViewers.removeValue(forKey: userID)?.stop()
        viewerDisplayConfigurations.removeValue(forKey: userID)
        // Only the last dual viewer ending clears the streak; a remaining
        // single viewer keeps the base guard, not this one.
        if !hasDualViewer {
            dualDisplayFailureGuard.reset()
        }
        if desktopViewers.isEmpty {
            consoleDisplayMonitor?.cancel()
            consoleDisplayMonitor = nil
            builtInDisplayGuard = BuiltInDisplayGuard()
        }
        // Closing the last viewer unlocks controls that only apply to a new
        // connection, such as the color mode checkbox.
        updateConnectButton()
        updateConnectionStatus()
    }

    /// True when closing a viewer should also end the account's login, the way
    /// an RDP client logs the remote user out when its window closes.
    private var logsOutOnClose: Bool {
        UserDefaults.standard.object(forKey: "logOutOnClose") as? Bool ?? true
    }


    /// Caches a verified LogoutComplete log snapshot for a stale /dev/console
    /// state so the second pre-load guard check and subsequent connects skip
    /// redundant 6-hour `log show` CLI scans. Invalidated immediately whenever
    /// any live source changes (launchctl, who, console owner, or target login).
    private final class VerifiedLogoutLogCache: @unchecked Sendable {
        struct Key: Equatable {
            let targetUserID: uid_t
            let targetUserName: String
            let consoleOwnerUID: uid_t?
            let whoOutput: String
        }
        private struct Entry {
            let key: Key
            let logOutput: String
            let recordedAt: Date
        }
        private let lock = NSLock()
        private var entries: [uid_t: Entry] = [:]
        private static let ttl: TimeInterval = 6 * 3600

        func cachedLog(for key: Key, now: Date = Date()) -> String? {
            lock.lock()
            defer { lock.unlock() }
            guard let entry = entries[key.targetUserID],
                  entry.key == key,
                  now.timeIntervalSince(entry.recordedAt) <= Self.ttl else {
                return nil
            }
            return entry.logOutput
        }

        func store(logOutput: String, for key: Key, now: Date = Date()) {
            lock.lock()
            entries[key.targetUserID] = Entry(key: key, logOutput: logOutput, recordedAt: now)
            lock.unlock()
        }

        func invalidate(userID: uid_t) {
            lock.lock()
            entries.removeValue(forKey: userID)
            lock.unlock()
        }
    }

    nonisolated private let verifiedLogoutLogCache = VerifiedLogoutLogCache()

    private typealias ReadOnlyCommandResult = (status: Int32, output: String)

    /// Short-lived memo of the live session commands used by both the fixed
    /// resolution guard and the logout completion watch. A connect runs the
    /// guard twice and the watch polls every second; without this cache each
    /// pass spawns `who`, `launchctl print`, and `ps` again.
    private final class LiveSessionCommandCache: @unchecked Sendable {
        private struct Entry {
            let userID: uid_t
            let includePID: Bool
            let recordedAt: Date
            let result: (who: ReadOnlyCommandResult?, domain: ReadOnlyCommandResult?, processTable: ReadOnlyCommandResult?)
        }
        private let lock = NSLock()
        private var entry: Entry?
        private static let ttl: TimeInterval = 1.5

        func get(userID: uid_t, includePID: Bool, now: Date = Date()) -> (who: ReadOnlyCommandResult?, domain: ReadOnlyCommandResult?, processTable: ReadOnlyCommandResult?)? {
            lock.lock()
            defer { lock.unlock() }
            guard let entry, entry.userID == userID, entry.includePID == includePID,
                  now.timeIntervalSince(entry.recordedAt) <= Self.ttl else { return nil }
            return entry.result
        }

        func set(userID: uid_t, includePID: Bool,
                 result: (who: ReadOnlyCommandResult?, domain: ReadOnlyCommandResult?, processTable: ReadOnlyCommandResult?),
                 now: Date = Date()) {
            lock.lock()
            entry = Entry(userID: userID, includePID: includePID, recordedAt: now, result: result)
            lock.unlock()
        }
    }

    nonisolated private let liveSessionCommandCache = LiveSessionCommandCache()

    /// Runs `who`, `launchctl print gui/<uid>`, and `ps` concurrently.
    nonisolated private func collectLiveSessionCommands(
        userID: uid_t, includePID: Bool
    ) async -> (who: ReadOnlyCommandResult?, domain: ReadOnlyCommandResult?, processTable: ReadOnlyCommandResult?) {
        if let cached = liveSessionCommandCache.get(userID: userID, includePID: includePID) {
            return cached
        }
        let fmt = includePID ? "uid=,pid=,comm=" : "uid=,comm="
        async let who = Task.detached(priority: .userInitiated) {
            Self.runReadOnlyCommand("/usr/bin/who", [])
        }.value
        async let domain = Task.detached(priority: .userInitiated) {
            Self.runReadOnlyCommand("/bin/launchctl", ["print", "gui/\(userID)"])
        }.value
        async let processTable = Task.detached(priority: .userInitiated) {
            Self.runReadOnlyCommand("/bin/ps", ["-axo", fmt])
        }.value
        let result = await (who, domain, processTable)
        liveSessionCommandCache.set(userID: userID, includePID: includePID, result: result)
        return result
    }

    /// Reads every live source once. Read-only commands only; a failure stays
    /// nil and refuses downstream.
    nonisolated private func logoutEvidence(for userID: uid_t, username: String) async -> LogoutEvidence {
        let live = await collectLiveSessionCommands(userID: userID, includePID: true)
        let who = live.who
        let domain = live.domain
        let processTable = live.processTable
        let session = CGSessionCopyCurrentDictionary() as? [String: Any]
        let loginDone = (session?[kCGSessionLoginDoneKey as String] as? Bool) ?? false
        let entries = consoleSessionEntries()
        let owner = consoleDeviceOwnerUID()
        let domainState = domain.map {
            FixedResolutionGuard.launchctlDomain(status: $0.status, output: $0.output)
        }
        let consoleList = FixedResolutionGuard.consoleSessionList(
            entries, currentUserName: NSUserName(), currentUserID: getuid(),
            targetUserName: username, targetUserID: userID)
        let needsLoginwindowLog = FixedResolutionGuard.needsLoginwindowLog(
            owner: owner, domain: domainState, consoleList: consoleList,
            processTable: processTable?.output, currentUserID: getuid(), targetUserID: userID)
        if !needsLoginwindowLog && domainState == .exists {
            verifiedLogoutLogCache.invalidate(userID: userID)
        }
        let logOutput = needsLoginwindowLog
            ? loginwindowLogOutput(since: Self.logoutLogWindow,
                username: username, userID: userID, consoleOwner: owner,
                whoOutput: who?.output, fastWindow: "2m")
            : nil
        return LogoutEvidence(
            targetUserID: userID,
            targetUserName: username,
            currentUserID: getuid(),
            currentUserName: NSUserName(),
            consoleEntries: entries,
            launchctlStatus: domain?.status,
            launchctlOutput: domain?.output,
            whoStatus: who?.status,
            whoOutput: who?.output,
            consoleDeviceOwnerUID: owner,
            processTableOutput: processTable?.output,
            currentSessionOnConsole: loginDone
                ? session?[kCGSessionOnConsoleKey as String] as? Bool : nil,
            currentSessionUserName: session?[kCGSessionUserNameKey as String] as? String,
            loginwindowLogOutput: logOutput)
    }

    /// Starts at most one logout per account. Every path that may send a
    /// logout goes through this guard first.
    @discardableResult
    private func beginLogout(for viewer: DesktopViewer, userID: uid_t,
                             username: String) -> LogoutStartResult {
        guard logsOutOnClose else { return .skipped }
        guard logoutRequests.begin(userID) else { return .alreadyInFlight }
        let pending = LogoutAttemptState(username: username, fingerprint: nil)
        logoutAttempts[userID] = pending
        refreshSignOut()
        Task { @MainActor in
            let evidence = await logoutEvidence(for: userID, username: username)
            guard logoutAttempts[userID]?.id == pending.id else { return }
            guard desktopViewers[userID] === viewer else {
                finishLogoutAttempt(userID, message: "The viewer closed before logout could be requested.")
                return
            }
            switch LogoutCoordinator.startDecision(optIn: logsOutOnClose, evidence: evidence) {
            case .optOut:
                stopViewer(for: userID)
                finishLogoutAttempt(userID, message: "Viewer for \(username) closed.")
            case .alreadySignedOut:
                stopViewer(for: userID)
                finishLogoutAttempt(userID, message: "\(username) is already signed out.", confirmed: true)
            case .refuse(let message):
                stopViewer(for: userID)
                finishLogoutAttempt(userID, message: "Kept \(username) signed in. \(message)")
            case .request(let fingerprint):
                logoutAttempts[userID]?.fingerprint = fingerprint
                status.stringValue = "Logging \(username) out…"
                refreshSignOut()
                // Prefer the dedicated logout helper + agent when installed for
                // this account: it triggers kAEReallyLogOut (no 60-second dialog)
                // and parallel graceful app quit (~4-5s vs ~65s for RFB ⌥⇧⌘Q).
                let helperReady = FileManager.default.isExecutableFile(atPath: "/usr/local/libexec/rmacdp-logout")
                    && FileManager.default.fileExists(atPath: "/Library/Application Support/RmacDP/installed-\(userID)")
                if helperReady {
                    // Close the viewer first and let screensharingd + SkyLight
                    // finish tearing down the virtual-display Space before
                    // triggering session logout, avoiding a macOS WindowServer
                    // use-after-free in connWillDestroySpaceProc.
                    stopViewer(for: userID)
                    let attemptID = pending.id
                    DispatchQueue.main.asyncAfter(deadline: .now() + 4.0) { [weak self] in
                        guard let self,
                              let attempt = self.logoutAttempts[userID],
                              attempt.id == attemptID, !attempt.nativeStarted else { return }
                        guard self.logsOutOnClose else {
                            self.finishLogoutAttempt(userID,
                                message: "Viewer for \(username) closed.")
                            return
                        }
                        self.requestNativeLogout(userID, username: username,
                                                 expected: fingerprint,
                                                 optIn: self.logsOutOnClose)
                    }
                    return
                }
                viewer.requestLogoutShortcut { [weak self, weak viewer] delivered in
                    guard let self, let viewer,
                          let attempt = self.logoutAttempts[userID],
                          attempt.id == pending.id, !attempt.nativeStarted else { return }
                    if delivered {
                        self.watchLogoutCompletion(for: userID, username: username,
                                                   fingerprint: fingerprint)
                        self.scheduleViewerStop(viewer, userID: userID)
                    } else {
                        // The shortcut never left the viewer. Verify the same
                        // session again before the native fallback.
                        self.stopViewer(for: userID)
                        self.requestNativeLogout(userID, username: username,
                                                 expected: fingerprint,
                                                 optIn: self.logsOutOnClose)
                    }
                }
                // The viewer promises a completion, but a viewer torn down mid
                // delivery must not strand the attempt. Fall back after 3s only if
                // nothing was delivered or started.
                DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
                    guard let self, let attempt = self.logoutAttempts[userID],
                          attempt.id == pending.id, !attempt.nativeStarted,
                          self.logoutCompletionTimers[userID] == nil else { return }
                    self.stopViewer(for: userID)
                    self.requestNativeLogout(userID, username: username,
                                             expected: fingerprint,
                                             optIn: self.logsOutOnClose)
                }
            }
        }
        return .started
    }

    /// The close button asks main first; main owns the logout decision and
    /// stops the viewer when the attempt is over.
    private func closeViewer(_ viewer: DesktopViewer, userID: uid_t, username: String) {
        guard desktopViewers[userID] === viewer else { return }
        switch beginLogout(for: viewer, userID: userID, username: username) {
        case .started, .alreadyInFlight:
            return
        case .skipped:
            stopViewer(for: userID)
            if !logsOutOnClose {
                status.stringValue = "Viewer for \(username) closed."
            }
        case .refused:
            stopViewer(for: userID)
        }
    }

    /// Gives the RFB shortcut its flush window before tearing the viewer down.
    private func scheduleViewerStop(_ viewer: DesktopViewer, userID: uid_t) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self, weak viewer] in
            guard let self, let viewer, self.desktopViewers[userID] === viewer else { return }
            self.stopViewer(for: userID)
        }
    }

    /// Drops an account’s pending watch. A reopened viewer is a new session,
    /// so the old attempt must never report on it.
    private func cancelLogoutTracking(for userID: uid_t) {
        logoutCompletionTimers.removeValue(forKey: userID)?.invalidate()
        logoutAttempts.removeValue(forKey: userID)
        logoutRequests.end(userID)
        refreshSignOut()
    }

    /// Watches one account after a shortcut or a native request. Bounded by
    /// LogoutCompletionTracker.defaultLimit, then reported as unconfirmed.
    private func watchLogoutCompletion(for userID: uid_t, username: String,
                                       fingerprint: LogoutSessionFingerprint) {
        logoutCompletionTimers.removeValue(forKey: userID)?.invalidate()
        guard var attempt = logoutAttempts[userID] else { return }
        // Re-anchor on the session this request belongs to.
        attempt.fingerprint = fingerprint
        attempt.tracker = LogoutCompletionTracker()
        attempt.watching = true
        logoutAttempts[userID] = attempt
        refreshSignOut()
        let timer = Timer(timeInterval: 2.0, repeats: true) { [weak self] timer in
            guard let self else {
                timer.invalidate()
                return
            }
            self.verifyLogoutCompletion(userID, timer: timer)
        }
        logoutCompletionTimers[userID] = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    private func verifyLogoutCompletion(_ userID: uid_t, timer: Timer) {
        guard var attempt = logoutAttempts[userID] else {
            timer.invalidate()
            logoutCompletionTimers.removeValue(forKey: userID)
            return
        }
        guard !attempt.checking else { return }
        attempt.checking = true
        logoutAttempts[userID] = attempt
        let name = attempt.username
        let id = attempt.id
        Task { @MainActor in
            let evidence = await logoutEvidence(for: userID, username: name)
            guard timer.isValid, logoutCompletionTimers[userID] === timer,
                  var attempt = logoutAttempts[userID], attempt.id == id else { return }
            attempt.checking = false
            let state = LogoutCoordinator.completion(evidence: evidence)
            let outcome = attempt.tracker.observe(state)
            logoutAttempts[userID] = attempt
            switch outcome {
            case .pending:
                // Keep the status honest while the watch runs: the live trial
                // needed 66.5s because macOS counts down 60s before it logs out.
                status.stringValue = "Waiting for \(attempt.username) to finish logging out…"
                // A new loginwindow means a new session. Stop watching instead of
                // ever claiming (or logging out) the wrong one. A process that
                // appears where the attempt could not read one is also a new login.
                let current = LogoutSessionFingerprint(evidence: evidence)
                let expectedPID = attempt.fingerprint?.loginwindowPID
                let currentPID = current.loginwindowPID
                let replaced: Bool
                if let expectedPID, let currentPID {
                    replaced = expectedPID != currentPID
                } else {
                    replaced = expectedPID == nil && currentPID != nil
                }
                if replaced {
                    timer.invalidate()
                    finishLogoutAttempt(userID, message: "\(attempt.username)’s session changed. RmacDP stopped watching it.")
                }
            case .confirmed:
                timer.invalidate()
                finishLogoutAttempt(userID, message: "\(attempt.username) logged out cleanly.",
                                    confirmed: true)
            case .unconfirmed:
                timer.invalidate()
                var reason = ""
                switch state {
                case .stillSignedIn(let text), .unknown(let text):
                    reason = text
                case .confirmed:
                    break
                }
                finishLogoutAttempt(userID, message: "Couldn’t confirm \(attempt.username) signed out. \(reason)")
            }
        }
    }

    private func finishLogoutAttempt(_ userID: uid_t, message: String,
                                     confirmed: Bool = false) {
        let attempt = logoutAttempts[userID]
        let reconnect = attempt?.reconnect
        let usedHelper = attempt?.usedHelper ?? false
        logoutCompletionTimers.removeValue(forKey: userID)?.invalidate()
        logoutAttempts.removeValue(forKey: userID)
        logoutRequests.end(userID)
        // Readiness is proven only by a helper logout that finished with
        // positive evidence, never by the mere request.
        if confirmed, usedHelper {
            LogoutSetup.recordProvenLogout(uid: userID)
            refreshLogoutSetup()
        }
        refreshSignOut()
        status.stringValue = message
        if confirmed, !isTerminating, let reconnect {
            continueLogoutReconnect(reconnect)
        }
        maybeFinishTermination()
    }

    /// Native fallback. It refuses unless the exact session captured before
    /// the shortcut is still the same signed-in, non-console session.
    private func requestNativeLogout(_ userID: uid_t, username: String,
                                     expected: LogoutSessionFingerprint,
                                     optIn: Bool) {
        guard var attempt = logoutAttempts[userID], !attempt.nativeStarted else { return }
        attempt.nativeStarted = true
        logoutAttempts[userID] = attempt
        let id = attempt.id
        Task { @MainActor in
            let evidence = await logoutEvidence(for: userID, username: username)
            guard logoutAttempts[userID]?.id == id else { return }
            if LogoutCoordinator.completion(evidence: evidence) == .confirmed {
                finishLogoutAttempt(userID, message: "\(username) is already signed out.")
                return
            }
            let current = LogoutSessionFingerprint(evidence: evidence)
            guard LogoutCoordinator.fallbackMatches(expected, current) else {
                finishLogoutAttempt(userID, message: "Kept \(username) signed in: the session changed before the fallback.")
                return
            }
            switch LogoutCoordinator.startDecision(optIn: optIn, evidence: evidence) {
            case .request:
                break
            case .optOut:
                finishLogoutAttempt(userID, message: "Viewer for \(username) closed.")
                return
            case .alreadySignedOut:
                finishLogoutAttempt(userID, message: "\(username) is already signed out.")
                return
            case .refuse(let message):
                finishLogoutAttempt(userID, message: "Kept \(username) signed in. \(message)")
                return
            }
            guard !username.isEmpty else {
                finishLogoutAttempt(userID, message: "Kept the account signed in: its name is unknown.")
                return
            }
            guard let promptCommand = LogoutGuard.adminPromptCommand(
                userName: username, userID: userID, invokerUserID: getuid()) else {
                finishLogoutAttempt(userID, message: "Kept \(username) signed in: account name is invalid.")
                return
            }
            // The setup installer authorizes this exact helper. Avoid another
            // admin prompt and never retry a potentially delivered request.
            let installed = LogoutSetup.regular(LogoutSetup.support + "/installed-\(userID)", owner: 0)
            let command = installed ? LogoutGuard.helperCommand(userName: username, userID: userID) : promptCommand
            let process = Process()
            process.executableURL = URL(fileURLWithPath: command[0])
            process.arguments = Array(command.dropFirst())
            process.standardOutput = FileHandle.nullDevice
            let errors = Pipe()
            process.standardError = errors
            process.terminationHandler = { [weak self] process in
                let data = errors.fileHandleForReading.readDataToEndOfFile()
                let detail = String(decoding: data, as: UTF8.self)
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                DispatchQueue.main.async {
                    guard let self else { return }
                    self.pendingLogoutRequests.removeAll { $0 === process }
                    // A reopen or a safety disconnect may have cancelled this
                    // account’s attempt; never report on the newer session.
                    guard self.logoutRequests.contains(userID), self.logoutAttempts[userID]?.id == id else { return }
                    let outcome = LogoutCoordinator.nativeOutcome(
                        status: process.terminationStatus, detail: detail)
                    switch outcome {
                    case .requested:
                        // Only a helper-initiated logout that later completes
                        // with positive evidence proves readiness.
                        self.logoutAttempts[userID]?.usedHelper = true
                        self.status.stringValue = LogoutCoordinator.nativeMessage(
                            outcome, username: username)
                        self.watchLogoutCompletion(for: userID, username: username,
                                                   fingerprint: expected)
                    default:
                        // A refused or broken helper must not leave an old
                        // proof behind: clear it and re-read readiness.
                        LogoutSetup.clearProvenLogout(uid: userID)
                        self.refreshLogoutSetup()
                        self.finishLogoutAttempt(userID, message:
                            LogoutCoordinator.nativeMessage(outcome, username: username))
                    }
                }
            }
            pendingLogoutRequests.append(process)
            // Bound the prompt itself: an unanswered administrator prompt must not
            // pin the attempt forever. Only RmacDP’s own osascript is stopped.
            DispatchQueue.main.asyncAfter(deadline: .now() + 120) { [weak self] in
                guard let self, process.isRunning,
                      self.logoutRequests.contains(userID), self.logoutAttempts[userID]?.id == id else { return }
                process.terminate()
                self.finishLogoutAttempt(userID, message: "Closed \(username)’s desktop. The logout request didn’t finish in time.")
            }
            do {
                try process.run()
            } catch {
                pendingLogoutRequests.removeAll { $0 === process }
                LogoutSetup.clearProvenLogout(uid: userID)
                refreshLogoutSetup()
                finishLogoutAttempt(userID, message: "Closed \(username)’s desktop. Could not request a logout: \(error.localizedDescription)")
            }
        }
    }

    /// Offers the one explicit recovery when a single fixed resolution cannot
    /// connect because the selected account is live. Only the initial guard
    /// offers; the final pre-viewer recheck never does.
    private func offerLogoutAndReconnect(username: String, userID: uid_t,
                                         configuration: [String]) {
        guard !suppressLogoutReconnectOffer else { return }
        let ticket = connectionTicket
        Task { @MainActor in
            let evidence = await logoutEvidence(for: userID, username: username)
            guard connectionTicket == ticket, !isTerminating, desktopViewers[userID] == nil,
                  self.username == username, experimentalViewerResolutions == configuration else { return }
            let decision = LogoutCoordinator.reconnectDecision(
                evidence: evidence, inFlight: logoutRequests.contains(userID))
            guard case .offer(let fingerprint) = decision,
                  logoutReconnectOffers.shouldOffer(fingerprint) else { return }
            logoutReconnectOffers.markOffered(fingerprint)
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = "\(username) is already signed in"
            alert.informativeText = "\(username) is already running a desktop session, so a fixed resolution cannot be requested without logging out first.\n\nChoose Reconnect As-Is to reattach to \(username)’s running desktop without closing apps, or Log Out & Reconnect to close open apps and unsaved work and start fresh at the selected resolution."
            alert.addButton(withTitle: "Reconnect As-Is")
            alert.addButton(withTitle: "Log Out & Reconnect")
            alert.addButton(withTitle: "Cancel")
            alert.beginSheetModal(for: window) { [weak self] response in
                guard let self else { return }
                switch response {
                case .alertFirstButtonReturn:
                    self.connectWithoutFixedResolution = true
                    self.openViewer(username: username)
                case .alertSecondButtonReturn:
                    self.startLogoutAndReconnect(username: username, userID: userID,
                                                 configuration: configuration,
                                                 fingerprint: fingerprint)
                default:
                    break
                }
            }
        }
    }

    private func startLogoutAndReconnect(username: String, userID: uid_t,
                                         configuration: [String],
                                         fingerprint: LogoutSessionFingerprint) {
        guard logoutRequests.begin(userID) else {
            status.stringValue = "Already logging \(username) out."
            return
        }
        let pending = LogoutAttemptState(username: username, fingerprint: fingerprint)
        logoutAttempts[userID] = pending
        refreshSignOut()
        Task { @MainActor in
            let evidence = await logoutEvidence(for: userID, username: username)
            guard logoutAttempts[userID]?.id == pending.id else { return }
            let current = LogoutSessionFingerprint(evidence: evidence)
            // The confirmation names one session. Never log out a different one.
            guard LogoutCoordinator.fallbackMatches(fingerprint, current) else {
                finishLogoutAttempt(userID, message: "Kept \(username) signed in: the session changed before the logout.")
                return
            }
            switch LogoutCoordinator.startDecision(optIn: true, evidence: evidence) {
            case .request:
                break
            case .optOut:
                finishLogoutAttempt(userID, message: "Logout cancelled.")
                return
            case .alreadySignedOut:
                finishLogoutAttempt(userID, message: "\(username) is already signed out. Click Connect again.")
                return
            case .refuse(let message):
                finishLogoutAttempt(userID, message: "Kept \(username) signed in. \(message)")
                return
            }
            logoutAttempts[userID] = LogoutAttemptState(
                username: username, fingerprint: fingerprint,
                reconnect: LogoutReconnectPlan(userID: userID, username: username,
                                               configuration: configuration,
                                               fingerprint: fingerprint))
            status.stringValue = "Logging \(username) out before reconnecting…"
            refreshSignOut()
            requestNativeLogout(userID, username: username, expected: fingerprint,
                                optIn: true)
        }
    }

    private func continueLogoutReconnect(_ plan: LogoutReconnectPlan) {
        guard !isTerminating else { return }
        let ticket = connectionTicket
        Task { @MainActor in
            let evidence = await logoutEvidence(for: plan.userID, username: plan.username)
            guard ticket == connectionTicket, !isTerminating, !logoutRequests.contains(plan.userID) else { return }
            let current = LogoutSessionFingerprint(evidence: evidence)
            let outcome = LogoutCoordinator.reconnectOutcome(
                expected: plan.fingerprint, current: current,
                completion: LogoutCoordinator.completion(evidence: evidence),
                sameTarget: username.caseInsensitiveCompare(plan.username) == .orderedSame,
                sameConfiguration: experimentalViewerResolutions == plan.configuration)
            switch outcome {
            case .reconnect:
                status.stringValue = "\(plan.username) logged out. Reconnecting with the same display settings…"
                suppressLogoutReconnectOffer = true
                openViewer(username: plan.username)
                suppressLogoutReconnectOffer = false
            case .wait:
                status.stringValue = "\(plan.username) signed out, but RmacDP can’t confirm the session yet. Not reconnecting."
            case .cancel(let reason):
                status.stringValue = reason
            }
        }
    }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if terminationReplied { return .terminateNow }
        if isTerminating { return .terminateLater }
        guard logsOutOnClose else { return .terminateNow }
        // A logout watch outlives its viewer, so an attempt that is already
        // pending must keep quitting alive even with no viewer open.
        guard !desktopViewers.isEmpty || !logoutAttempts.isEmpty else { return .terminateNow }
        var started = false
        for (userID, viewer) in desktopViewers {
            switch beginLogout(for: viewer, userID: userID,
                               username: viewer.targetAccount) {
            case .started, .alreadyInFlight:
                started = true
            case .skipped, .refused:
                break
            }
        }
        guard started || !logoutAttempts.isEmpty else { return .terminateNow }
        // A synchronous refusal can finish every attempt before we get here.
        guard !logoutAttempts.isEmpty else { return .terminateNow }
        isTerminating = true
        // Outlast the native prompt watchdog (120s) and one full completion
        // watch, with margin for the administrator password prompt.
        let terminationBound = TimeInterval(120 + LogoutCompletionTracker.defaultLimit + 30)
        let timer = Timer(timeInterval: terminationBound, repeats: false) { [weak self] _ in
            self?.maybeFinishTermination(force: true)
        }
        terminationTimer = timer
        RunLoop.main.add(timer, forMode: .common)
        return .terminateLater
    }

    private func maybeFinishTermination(force: Bool = false) {
        guard isTerminating, !terminationReplied else { return }
        guard force || logoutAttempts.isEmpty else { return }
        terminationReplied = true
        isTerminating = false
        terminationTimer?.invalidate()
        terminationTimer = nil
        NSApp.reply(toApplicationShouldTerminate: true)
    }

    func applicationWillTerminate(_ notification: Notification) {
        preparingViewer?.stop()
        preparingViewer = nil
        terminationTimer?.invalidate()
        terminationTimer = nil
        for timer in logoutCompletionTimers.values { timer.invalidate() }
        logoutCompletionTimers.removeAll()
        flushPendingPasswordSave()
        logoutAttempts.removeAll()
        for viewer in desktopViewers.values { viewer.stop() }
        desktopViewers.removeAll()
    }

    /// Reads the built-in panel state from CoreGraphics.
    ///
    /// The display list is re-resolved on every call rather than caching a
    /// `CGDirectDisplayID`, because macOS recycles and invalidates those IDs
    /// when the display configuration changes; a stale ID would otherwise read
    /// as permanently inactive and trigger a false disconnect.
    private func currentBuiltInDisplayState() -> BuiltInDisplayState {
        var count: UInt32 = 0
        guard CGGetOnlineDisplayList(0, nil, &count) == .success else { return .enumerationFailed }
        guard count > 0 else { return .absent }
        var displays = [CGDirectDisplayID](repeating: 0, count: Int(count))
        guard CGGetOnlineDisplayList(count, &displays, &count) == .success else {
            return .enumerationFailed
        }
        let builtIns = displays.prefix(Int(count)).filter { CGDisplayIsBuiltin($0) != 0 }
        guard !builtIns.isEmpty else { return .absent }
        return builtIns.contains { CGDisplayIsActive($0) != 0 } ? .active : .inactive
    }

    /// True while any open viewer was started with two virtual displays.
    private var hasDualViewer: Bool {
        viewerDisplayConfigurations.values.contains { $0.count == 2 }
    }

    /// Warns that the built-in panel cannot be protected. It never changes a
    /// display setting: the only protection is disconnecting the viewers.
    private func warnDualProtectionUnavailable(_ detail: String) {
        status.stringValue = "Built-in display protection is unavailable: \(detail). RmacDP will not change your display settings; disconnect the viewers if your screen goes dark."
    }

    /// Applies one dual-guard decision. A warning is not terminal: the monitor
    /// keeps sampling and a good reading clears the failure streak.
    private func handleDualDisplayGuard(_ action: DualDisplayGuardAction) {
        switch action {
        case .warnUnavailable:
            warnDualProtectionUnavailable("macOS is not reporting the display state")
        case .disconnect:
            // A safety disconnect never logs out: the session was not
            // verified for it. It invalidates the timer and resets the guard,
            // so one streak requests at most one disconnect.
            disconnectViewers(loggingOut: false)
            window.deminiaturize(nil)
            window.makeKeyAndOrderFront(nil)
            status.stringValue = "Disconnected because macOS stopped reporting the built-in display while two virtual displays were active."
        case .none:
            break
        }
    }

    /// Disconnects viewers if macOS deactivates a built-in display, which can
    /// strand the physical panel behind a remote session. Every built-in
    /// display is covered, not only the main one, and the display list is
    /// re-resolved on each tick to avoid stale display IDs. The check is
    /// skipped entirely while this process is not the console session.
    ///
    /// A session that starts with no built-in panel (clamshell or a desktop
    /// Mac) is not monitored, so a lid that is already closed cannot cause a
    /// false disconnect. Enumeration failures keep the monitor alive because
    /// they say nothing about the panel; they also do not reset the debounce.
    /// Screen dimming or locking leaves the panel `.active` in CoreGraphics,
    /// so `keepAwake` running does not confuse a dimmed screen with a
    /// deactivated display. A dual-display viewer adds a bounded failure guard
    /// on top: it warns when protection starts unavailable and fails safe
    /// after a long unreadable streak. Single viewers never feed it.
    private func monitorBuiltInDisplay() {
        guard consoleDisplayMonitor == nil else { return }
        let initial = currentBuiltInDisplayState()
        let offConsole = isOffConsole
        if hasDualViewer {
            if offConsole {
                warnDualProtectionUnavailable("RmacDP is not the console session")
            } else if initial == .absent {
                warnDualProtectionUnavailable("no built-in display is online")
            }
        }
        guard BuiltInDisplayGuard.shouldMonitor(initial: initial, isOffConsole: offConsole) else {
            return
        }
        builtInDisplayGuard = BuiltInDisplayGuard()
        _ = builtInDisplayGuard.observe(initial, isOffConsole: false)
        if hasDualViewer {
            handleDualDisplayGuard(dualDisplayFailureGuard.observe(
                initial, isOffConsole: false, hasDualViewer: true))
        }
        // Sample off the main thread: CGGetOnlineDisplayList and
        // CGSessionCopyCurrentDictionary are WindowServer IPC and must not
        // add main-thread jitter to input-tap draining. The guard only needs
        // two consecutive not-active readings, so 0.5 s keeps the same
        // ~1 s safety bound while halving wakeups.
        //
        // Only the pure CoreGraphics queries run on the timer queue. The guard
        // structs and `hasDualViewer` are AppDelegate state owned by the main
        // thread, so every read and mutation of them is hopped back to main.
        let source = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "rmacdp.display-monitor", qos: .utility))
        source.schedule(deadline: .now() + 0.5, repeating: 0.5)
        source.setEventHandler { [weak self] in
            guard let self else { return }
            let state = self.currentBuiltInDisplayState()
            let offConsole = self.isOffConsole
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                let action = self.builtInDisplayGuard.observe(state, isOffConsole: offConsole)
                let dualAction = self.dualDisplayFailureGuard.observe(
                    state, isOffConsole: offConsole, hasDualViewer: self.hasDualViewer)
                let shouldDisconnect = action == .disconnect || dualAction != .none
                guard shouldDisconnect else { return }
                if action == .disconnect {
                    // A safety disconnect keeps every account signed in.
                    self.disconnectViewers(loggingOut: false)
                    self.window.deminiaturize(nil)
                    self.window.makeKeyAndOrderFront(nil)
                    self.status.stringValue = "Disconnected because macOS deactivated your built-in display."
                }
                self.handleDualDisplayGuard(dualAction)
            }
        }
        consoleDisplayMonitor = source
        source.resume()
    }

    /// Warns on elevated memory pressure and disconnects every viewer on
    /// critical pressure. Disconnect is idempotent and nothing reconnects
    /// automatically: the user decides whether to try again.
    private func monitorMemoryPressure() {
        guard memoryPressureMonitor == nil else { return }
        let source = DispatchSource.makeMemoryPressureSource(eventMask: [.warning, .critical],
                                                             queue: .main)
        source.setEventHandler { [weak self] in
            guard let self, let event = self.memoryPressureMonitor?.data else { return }
            self.handleMemoryPressure(event)
        }
        memoryPressureMonitor = source
        source.activate()
    }

    private func handleMemoryPressure(_ event: DispatchSource.MemoryPressureEvent) {
        if event.contains(.critical) {
            guard !desktopViewers.isEmpty || preparingViewer != nil || probe != nil || activeConnections > 0 else { return }
            disconnectViewers(loggingOut: false)
            status.stringValue = "Disconnected all viewers because memory pressure is critical."
            return
        }
        guard event.contains(.warning) else { return }
        handleMemoryPressureWarning()
    }

    /// Minimum dwell between memory-warning hibernations so a burst of
    /// `.warning` notifications cannot thrash WebContent.
    private static let memoryWarningHibernateDwell: TimeInterval = 60
    private var lastMemoryWarningHibernate = Date.distantPast

    private func handleMemoryPressureWarning() {
        guard !desktopViewers.isEmpty else {
            status.stringValue = "Memory pressure is high."
            return
        }
        let now = Date()
        let canHibernate = now.timeIntervalSince(lastMemoryWarningHibernate)
            >= Self.memoryWarningHibernateDwell
        var hibernated = 0
        if canHibernate {
            for userID in desktopViewers.keys {
                if desktopViewers[userID]?.hibernateForMemoryPressure() == true {
                    hibernated += 1
                }
            }
            if hibernated > 0 { lastMemoryWarningHibernate = now }
        }
        if hibernated > 0 {
            status.stringValue = "Memory pressure is high. Video paused to save memory while macro input keeps running."
        } else {
            status.stringValue = "Memory pressure is high. Disconnect a viewer if this Mac slows down."
        }
    }

    @objc private func reconnectViewer() {
        guard let lastAccount else { return }
        openViewer(username: lastAccount)
    }

    @objc private func connectViewer() {
        openViewer(username: username)
    }

    /// True when the account has a live graphical login on this Mac. Screen
    /// Sharing attaches to that session and moves the physical display onto
    /// the remote session's virtual display, which blacks out the local
    /// screen. Connecting while this account owns the physical display is the
    /// only way that happens, so that is the condition to refuse.
    private var runningUserOwnsConsole: Bool {
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
        return (session["kCGSSessionOnConsoleKey"] as? Bool) ?? false
    }

    /// Upper bound on diagnostic command output (1 MiB). These are read-only
    /// evidence commands; an unbounded `launchctl print` or `log show` can
    /// otherwise allocate multi-megabyte Swift strings on every poll.
    nonisolated private static let maxReadOnlyOutputBytes = 1024 * 1024

    /// Runs a read-only diagnostic command and returns its combined output.
    /// Nothing here changes a setting or a session.
    nonisolated private func readOnlyCommand(_ path: String,
                                 _ arguments: [String]) -> (status: Int32, output: String)? {
        Self.runReadOnlyCommand(path, arguments)
    }

    /// Wall-clock ceiling for a diagnostic command. A silent or wedged child
    /// (for example `log show --last 6h`) must never strand a caller forever.
    nonisolated private static let readOnlyCommandTimeout: TimeInterval = 10
    nonisolated private static let readOnlyCommandKillGrace: TimeInterval = 1.5

    nonisolated private static func runReadOnlyCommand(_ path: String,
                                 _ arguments: [String],
                                 timeout: TimeInterval = readOnlyCommandTimeout) -> (status: Int32, output: String)? {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: path)
        process.arguments = arguments
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = pipe
        do {
            try process.run()
        } catch {
            try? pipe.fileHandleForReading.close()
            try? pipe.fileHandleForWriting.close()
            return nil
        }
        let handle = pipe.fileHandleForReading
        // Close the parent's write end so EOF arrives when the child exits.
        try? pipe.fileHandleForWriting.close()
        var data = Data()
        data.reserveCapacity(16 * 1024)
        var exceeded = false
        var timedOut = false
        // A single bounded reader drains stdout/stderr until EOF, so a silent
        // child never wedges the caller and a fast child cannot fill the pipe.
        let readGroup = DispatchGroup()
        readGroup.enter()
        DispatchQueue.global(qos: .utility).async {
            while true {
                let chunk = handle.availableData
                if chunk.isEmpty { break }
                if data.count + chunk.count > Self.maxReadOnlyOutputBytes {
                    exceeded = true
                    data.append(chunk.prefix(max(0, Self.maxReadOnlyOutputBytes - data.count)))
                    break
                }
                data.append(chunk)
            }
            readGroup.leave()
        }
        if readGroup.wait(timeout: .now() + max(0.05, timeout)) != .success {
            timedOut = true
        }
        if timedOut {
            // Terminate the wedged child first so its write end closes and the
            // background reader exits cleanly without a concurrent FD close race.
            if process.isRunning { process.terminate() }
            let killDeadline = Date().addingTimeInterval(Self.readOnlyCommandKillGrace)
            while process.isRunning && Date() < killDeadline {
                Thread.sleep(forTimeInterval: 0.02)
            }
            if process.isRunning { kill(process.processIdentifier, SIGKILL) }
            process.waitUntilExit()
            readGroup.wait()
            try? handle.close()
            return nil
        }
        if exceeded {
            // Close the read end first: a child blocked writing into a full
            // pipe gets EPIPE/EOF instead of ignoring SIGTERM forever.
            try? handle.close()
            if process.isRunning { process.terminate() }
        }
        let killDeadline = Date().addingTimeInterval(Self.readOnlyCommandKillGrace)
        while process.isRunning && Date() < killDeadline {
            Thread.sleep(forTimeInterval: 0.02)
        }
        if process.isRunning { kill(process.processIdentifier, SIGKILL) }
        process.waitUntilExit()
        if !exceeded { try? handle.close() }
        return (process.terminationStatus, String(decoding: data, as: UTF8.self))
    }

    /// Reads SCDynamicStore's console user session list. Only the fields the
    /// guard compares are kept; anything missing stays nil and refuses there.
    nonisolated private func consoleSessionEntries() -> [ConsoleSessionEntry]? {
        guard let store = SCDynamicStoreCreate(nil, "RmacDP" as CFString, nil, nil),
              let value = SCDynamicStoreCopyValue(
                store, "State:/Users/ConsoleUser" as CFString) as? [String: Any],
              let sessions = value["SessionInfo"] as? [[String: Any]] else { return nil }
        return sessions.map { session in
            ConsoleSessionEntry(
                userName: session["kCGSSessionUserNameKey"] as? String,
                userID: (session["kCGSSessionUserIDKey"] as? NSNumber)?.uint32Value,
                onConsole: session["kCGSSessionOnConsoleKey"] as? Bool)
        }
    }

    /// Owner of /dev/console: the account the physical console belongs to.
    nonisolated private func consoleDeviceOwnerUID() -> uid_t? {
        var info = stat()
        guard stat("/dev/console", &info) == 0 else { return nil }
        return info.st_uid
    }

    /// Bounded log windows: older sessions refuse instead of being guessed.
    nonisolated private static let fixedResolutionLogWindow = "6h"
    nonisolated private static let logoutLogWindow = "15m"

    /// Reads loginwindow's own session and logout records. Read-only and
    /// narrowly filtered; a failed or unreadable read stays nil and refuses.
    nonisolated private func loginwindowLogOutput(since window: String) -> String? {
        let log = readOnlyCommand("/usr/bin/log", [
            "show", "--last", window, "--style", "syslog", "--predicate",
            "process == \"loginwindow\" AND (eventMessage CONTAINS \"LogoutComplete\" OR eventMessage CONTAINS \"final sessionDictionary\")",
        ])
        guard let log, log.status == 0 else { return nil }
        return log.output
    }

    /// Reuses a verified LogoutComplete log when all live sources match the
    /// exact proven snapshot; otherwise checks a fast recent window first and
    /// falls back to the full bounded window only if the fast window is absent.
    nonisolated private func loginwindowLogOutput(
        since fullWindow: String,
        username: String, userID: uid_t, consoleOwner: uid_t?,
        whoOutput: String?, fastWindow: String
    ) -> String? {
        let cacheKey = whoOutput.map {
            VerifiedLogoutLogCache.Key(
                targetUserID: userID,
                targetUserName: username.lowercased(),
                consoleOwnerUID: consoleOwner,
                whoOutput: $0)
        }
        if let cacheKey, let cached = verifiedLogoutLogCache.cachedLog(for: cacheKey) {
            return cached
        }
        if let fast = loginwindowLogOutput(since: fastWindow) {
            let state = FixedResolutionGuard.loginwindowLog(
                fast, targetUserName: username, targetUserID: userID)
            if state == .loggedOut {
                if let cacheKey { verifiedLogoutLogCache.store(logOutput: fast, for: cacheKey) }
                return fast
            }
            if state == .loggedIn {
                verifiedLogoutLogCache.invalidate(userID: userID)
                return fast
            }
        }
        let full = loginwindowLogOutput(since: fullWindow)
        if let full {
            let state = FixedResolutionGuard.loginwindowLog(
                full, targetUserName: username, targetUserID: userID)
            if state == .loggedOut, let cacheKey {
                verifiedLogoutLogCache.store(logOutput: full, for: cacheKey)
            } else if state == .loggedIn {
                verifiedLogoutLogCache.invalidate(userID: userID)
            }
        }
        return full
    }

    /// Full guard for a single fixed resolution. Called before the probe and
    /// again immediately before the viewer loads. Returns a user-facing
    /// refusal, or nil when every check has positive evidence.
    nonisolated private func fixedResolutionProblem(username: String, userID: uid_t) async -> String? {
        let session = CGSessionCopyCurrentDictionary() as? [String: Any]
        let loginDone = (session?[kCGSessionLoginDoneKey as String] as? Bool) ?? false
        let onConsole = session?[kCGSessionOnConsoleKey as String] as? Bool
        // Positive evidence only: a missing flag or an unfinished login is
        // unknown, and unknown refuses.
        let console = FixedResolutionGuard.consoleSession(
            onConsole: loginDone ? onConsole : nil)
        let owner = FixedResolutionGuard.consoleOwner(
            consoleUserName: session?[kCGSessionUserNameKey as String] as? String,
            currentUserName: NSUserName())
        let (who, domain, tableResult) = await collectLiveSessionCommands(userID: userID, includePID: false)
        let processTable = tableResult?.status == 0 ? tableResult : nil
        let consoleEntries = consoleSessionEntries()
        let consoleOwner = consoleDeviceOwnerUID()
        let domainState = domain.map {
            FixedResolutionGuard.launchctlDomain(status: $0.status, output: $0.output)
        }
        let consoleList = FixedResolutionGuard.consoleSessionList(
            consoleEntries, currentUserName: NSUserName(), currentUserID: getuid(),
            targetUserName: username, targetUserID: userID)
        let needsLoginwindowLog = FixedResolutionGuard.needsLoginwindowLog(
            owner: consoleOwner, domain: domainState, consoleList: consoleList,
            processTable: processTable?.output, currentUserID: getuid(), targetUserID: userID)
        if !needsLoginwindowLog && domainState == .exists {
            verifiedLogoutLogCache.invalidate(userID: userID)
        }
        let loginwindowLog = needsLoginwindowLog
            ? loginwindowLogOutput(since: Self.fixedResolutionLogWindow,
                username: username, userID: userID, consoleOwner: consoleOwner,
                whoOutput: who?.output, fastWindow: "1h")
            : nil
        let target = FixedResolutionGuard.accountSession(
            whoStatus: who?.status,
            whoOutput: who?.output,
            launchctlStatus: domain?.status,
            launchctlOutput: domain?.output,
            consoleEntries: consoleEntries,
            consoleDeviceOwnerUID: consoleOwner,
            processTableOutput: processTable?.output,
            currentUserName: NSUserName(),
            currentUserID: getuid(),
            targetUserName: username,
            targetUserID: userID,
            currentSessionOnConsole: loginDone ? onConsole : nil,
            currentSessionUserName: session?[kCGSessionUserNameKey as String] as? String,
            loginwindowLogOutput: loginwindowLog)
        switch FixedResolutionGuard.decide(console: console, owner: owner,
                                           targetIsCurrentUser: userID == getuid(),
                                           target: target) {
        case .proceed:
            return nil
        case .refuse(let message):
            return message
        }
    }

    private func openViewer(username: String) {
        guard let port, probe == nil, !openingViewer else { return }
        // The Connect button is disabled without the shield, but the tap can
        // stop after that button was last refreshed. Never connect without it:
        // foreign macro input would reach the local desktop.
        guard inputShield.isActive else {
            status.stringValue = "Grant Accessibility to activate the input shield before connecting."
            updateShieldBadge()
            updateConnectButton()
            return
        }
        status.toolTip = nil
        let timing = SignInTiming()
        guard let user = getpwnam(username), user.pointee.pw_uid != getuid() else {
            status.stringValue = "Enter the short name of a different macOS account."
            return
        }
        if sharingReady == false {
            status.stringValue = "Enable Screen Sharing in System Settings before connecting."
            updateConnectButton()
            return
        }
        if screenSharingAccessTarget == username, screenSharingAccess == .notAllowed {
            status.stringValue = "Allow \(username) in Screen Sharing before connecting (use Quick Setup or Sharing Settings)."
            updateConnectButton()
            return
        }
        if logsOutOnClose {
            let logoutState = LogoutSetup.inspect(username)
            if logoutState != .ready {
                status.stringValue = logoutState == .repair
                    ? "Update or repair the logout helper before connecting (or turn off automatic logout in Settings)."
                    : "Finish automatic logout setup before connecting (or turn off automatic logout in Settings)."
                refreshLogoutSetup()
                return
            }
        }
        let userID = user.pointee.pw_uid
        if !runningUserOwnsConsole {
            status.stringValue = "Another account is on the physical display. Switch back to yours first: connecting now would take the screen and black it out."
            return
        }
        if let viewer = desktopViewers[userID] {
            // A different display configuration needs a fresh viewer: never
            // silently hand back one that was started with other settings.
            guard viewerDisplayConfigurations[userID] == experimentalViewerResolutions else {
                status.stringValue = "A viewer is already open with different display settings. Disconnect it before applying the new settings."
                return
            }
            viewer.activate()
            return
        }

        guard logoutAttempts[userID] == nil else {
            hiddenSignOut = false
            refreshSignOut()
            return
        }
        cancelLogoutTracking(for: userID)
        // A single fixed size is the only request that can re-mode the console
        // panel without a second display to explain it. Guard it before any
        // connection is attempted; unknown evidence refuses.
        let skipFixedResolution = connectWithoutFixedResolution
        connectWithoutFixedResolution = false
        let requestedDisplays = skipFixedResolution ? [] : experimentalViewerResolutions
        let ticket = UUID()
        connectionTicket = ticket
        let suppressOffer = suppressLogoutReconnectOffer
        openingViewer = true
        updateConnectButton()
        connecting(userID, username, "Checking the account and display settings…")
        Task { @MainActor in
            let problem = requestedDisplays.count == 1
                ? await fixedResolutionProblem(username: username, userID: userID) : nil
            guard ticket == connectionTicket else { return }
            if let problem {
                endConnecting()
                status.stringValue = problem
                guard !suppressOffer else { return }
                offerLogoutAndReconnect(username: username, userID: userID,
                                        configuration: requestedDisplays)
                return
            }
            pendingDisplayConfiguration = requestedDisplays
            timing.mark(.account)
            connecting(userID, username, "Checking Screen Sharing…")
            // Prepare one hidden viewer before yielding, without assigning
            // credentials or loading a page. Its relay --prepare handshake
            // runs concurrently with the 5900 probe below.
            do {
                preparingViewer = try DesktopViewer.prepare(username: username, relayPort: port.rawValue,
                                                            timing: timing)
            } catch {
                status.stringValue = error.localizedDescription
                endConnecting()
                return
            }
            startProbe()
        }

        func startProbe() {
            let connection = NWConnection(host: "127.0.0.1", port: 5900, using: .tcp)
            probe = connection
            updateConnectButton()
            status.stringValue = "Checking Screen Sharing…"
            let probeQueue = DispatchQueue(label: "rmacdp.sharing-probe", qos: .utility)
            connection.stateUpdateHandler = { [weak self, weak connection] state in
                guard let self, let connection else { return }
                switch state {
                case .ready:
                    connection.receive(minimumIncompleteLength: 12, maximumLength: 12) { data, _, _, _ in
                        DispatchQueue.main.async {
                            self.finishProbe(connection, available: data?.starts(with: Data("RFB ".utf8)) == true,
                                             username: username, userID: userID, port: port)
                        }
                    }
                case .failed:
                    DispatchQueue.main.async {
                        self.finishProbe(connection, available: false, username: username, userID: userID, port: port)
                    }
                default:
                    break
                }
            }
            connection.start(queue: probeQueue)
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak connection] in
                if let connection {
                    self.finishProbe(connection, available: false, username: username, userID: userID, port: port)
                }
            }
        }
    }

    private func finishProbe(_ connection: NWConnection, available: Bool, username: String,
                             userID: uid_t, port: NWEndpoint.Port) {
        guard probe === connection else { return }
        probe = nil
        connection.cancel()
        updateConnectButton()
        // Use the configuration that was guarded when the probe started, not
        // whatever the pickers say now.
        let displayConfiguration = pendingDisplayConfiguration
        pendingDisplayConfiguration = []
        preparingViewer?.timing?.mark(.probe)
        guard available else {
            endConnecting()
            status.stringValue = "Screen Sharing did not answer. Check that it’s enabled in System Settings."
            return
        }
        // Recheck before releasing the relay. The viewer also checks at page load.
        // The probe can take seconds, so the console owner or the target's login may have
        // changed. A refusal opens nothing and never logs anyone out.
        let ticket = connectionTicket
        connecting(userID, username, "Screen Sharing answered. Preparing the desktop…")
        Task { @MainActor in
            let problem = displayConfiguration.count == 1
                ? await fixedResolutionProblem(username: username, userID: userID) : nil
            guard ticket == connectionTicket else { return }
            if let problem {
                endConnecting()
                status.stringValue = problem
                return
            }
            preparingViewer?.timing?.mark(.recheck)
            startViewer()
        }

        func startViewer() {
            openingViewer = true
            updateConnectButton()
            status.stringValue = "Opening the embedded viewer…"
            guard let viewer = preparingViewer else {
                endConnecting()
                status.stringValue = "Viewer preparation was interrupted. Try connecting again."
                return
            }
            preparingViewer = nil
            let timing = viewer.timing
            self.flushPendingPasswordSave()
            let enteredPassword = self.username == username ? currentPassword : ""
            if !enteredPassword.isEmpty {
                savePassword(enteredPassword, for: username)
            }
            viewer.installCredentials(username: username, password: enteredPassword)
            viewer.preferThousands = preferThousandsBox.state == .on
            viewer.autoSyncClipboard = autoSyncClipboardBox.state == .on
            viewer.idleHibernateMinutes = idleHibernateBox.state == .on ? IdleHibernationPolicy.defaultIdleMinutes : 0
            viewer.targetAccount = username
            viewer.onFocusChanged = { [weak self] focused in
                self?.inputShield.setFocusedViewerUID(focused ? userID : nil)
            }
            desktopViewers[userID] = viewer
            viewerDisplayConfigurations[userID] = displayConfiguration
            viewer.experimentalResolutions = displayConfiguration
            viewer.fixedResolutionProblem = { [weak self] in
                guard let self else { return "RmacDP closed before the viewer loaded." }
                return await self.fixedResolutionProblem(username: username, userID: userID)
            }
            viewer.onFirstPicture = { [weak self, weak viewer] in
                guard let self, let viewer, self.desktopViewers[userID] === viewer else { return }
                self.status.stringValue = "Desktop connected · \(username)"
                if let timing { self.status.toolTip = "Milliseconds from Connect\n" + timing.summary }
                viewer.onFirstPicture = nil
            }
            monitorBuiltInDisplay()
            // The viewer asks main before it closes; main decides whether to log
            // the account out and stops the viewer when that attempt is over.
            viewer.onRequestClose = { [weak self, weak viewer] in
                guard let self, let viewer else { return }
                self.closeViewer(viewer, userID: userID, username: username)
            }
            viewer.onClose = { [weak self, weak viewer] in
                // Cleanup only. A close that should log out went through
                // onRequestClose first, so this must never send a second request.
                guard let self, let viewer, self.desktopViewers[userID] === viewer else { return }
                self.stopViewer(for: userID)
                self.status.stringValue = "Viewer for \(username) closed."
            }
            viewer.onFailure = { [weak self, weak viewer] message in
                // Ignore a late failure from a viewer that was already replaced or
                // disconnected; only stop the viewer this failure belongs to.
                guard let self, let viewer, self.desktopViewers[userID] === viewer else { return }
                self.stopViewer(for: userID)
                self.status.stringValue = message
                // A startup or safety failure is unverified: never log out.
            }
            do {
                try viewer.start(relayPort: port.rawValue) { [weak self] result in
                    guard let self else { return }
                    guard ticket == self.connectionTicket else { return }
                    self.endConnecting()
                    self.openingViewer = false
                    switch result {
                    case .success:
                        let accountText = self.account.stringValue
                        self.lastAccount = username
                        UserDefaults.standard.set(username, forKey: "account")
                        self.updateRecentAccounts()
                        self.account.stringValue = accountText
                        self.status.stringValue = "Signing in to \(username)…"
                        if self.minimizeLauncher.state == .on { self.window.miniaturize(nil) }
                    case .failure(let error):
                        self.stopViewer(for: userID)
                        self.status.stringValue = error.localizedDescription
                    }
                    self.updateConnectButton()
                    self.updateConnectionStatus()
                }
            } catch {
                openingViewer = false
                endConnecting()
                stopViewer(for: userID)
                updateConnectButton()
                status.stringValue = error.localizedDescription
            }
        }
    }
}

// Old LaunchAgents must never open a viewer or compete with the dedicated agent.

if CommandLine.arguments.dropFirst().first == "--logout-agent" { exit(0) }


if CommandLine.arguments.dropFirst().first == "--resolution-agent" {
    // Legacy launch agent. The virtual-display feature is gone; idle quietly so an
    // already-loaded job does not open a window or touch any display.
    RunLoop.main.run()
} else {
    let app = NSApplication.shared
    let delegate = AppDelegate()
    app.delegate = delegate
    app.setActivationPolicy(.regular)
    let menu = NSMenu()
    let appItem = NSMenuItem()
    let appMenu = NSMenu(title: "RmacDP")
    appMenu.addItem(withTitle: "About RmacDP",
                    action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)),
                    keyEquivalent: "")
    appMenu.addItem(.separator())
    let disconnectAll = appMenu.addItem(withTitle: "Disconnect All Viewers",
                                        action: #selector(AppDelegate.disconnectAllViewers),
                                        keyEquivalent: "d")
    disconnectAll.keyEquivalentModifierMask = [.command, .shift]
    disconnectAll.target = delegate
    appMenu.addItem(.separator())
    appMenu.addItem(withTitle: "Quit RmacDP", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    appItem.submenu = appMenu
    menu.addItem(appItem)
    let editItem = NSMenuItem()
    let editMenu = NSMenu(title: "Edit")
    editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    editItem.submenu = editMenu
    menu.addItem(editItem)
    let windowItem = NSMenuItem()
    let windowMenu = NSMenu(title: "Window")
    windowMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
    let centerItem = windowMenu.addItem(withTitle: "Center Launcher",
                                        action: #selector(AppDelegate.centerLauncherWindow),
                                        keyEquivalent: "")
    centerItem.target = delegate
    windowMenu.addItem(.separator())
    windowMenu.addItem(withTitle: "Bring All to Front",
                       action: #selector(NSApplication.arrangeInFront(_:)),
                       keyEquivalent: "")
    windowItem.submenu = windowMenu
    menu.addItem(windowItem)
    app.windowsMenu = windowMenu
    app.mainMenu = menu
    app.run()
}
