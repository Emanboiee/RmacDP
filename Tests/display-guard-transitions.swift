// Offline state-transition tests for the built-in display guard.
//
// `Tests/display-guard-tests.sh` extracts the pure core marked in
// `Sources/main.swift`, compiles it with this file, and runs it. Nothing here
// reads CoreGraphics, opens a connection, or launches the app.

import Darwin

private var passed = 0
private var failures: [String] = []

private func check(_ condition: Bool, _ label: String) {
    if condition {
        passed += 1
    } else {
        failures.append(label)
    }
}

private func observe(_ guardState: inout BuiltInDisplayGuard, _ state: BuiltInDisplayState,
                     offConsole: Bool = false) -> BuiltInDisplayAction {
    guardState.observe(state, isOffConsole: offConsole)
}

@main
struct DisplayGuardTransitions {
    static func main() {
        // Arming rules -------------------------------------------------------

        check(BuiltInDisplayGuard.shouldMonitor(initial: .active, isOffConsole: false),
              "active at start should monitor")
        check(BuiltInDisplayGuard.shouldMonitor(initial: .inactive, isOffConsole: false),
              "inactive at start should monitor (panel may wake later)")
        check(!BuiltInDisplayGuard.shouldMonitor(initial: .absent, isOffConsole: false),
              "clamshell/desktop start should not monitor")
        check(BuiltInDisplayGuard.shouldMonitor(initial: .enumerationFailed, isOffConsole: false),
              "enumeration failure at start should monitor")
        check(!BuiltInDisplayGuard.shouldMonitor(initial: .active, isOffConsole: true),
              "off-console start should not monitor")
        check(!BuiltInDisplayGuard.shouldMonitor(initial: .enumerationFailed, isOffConsole: true),
              "off-console failure start should not monitor")

        // Clamshell at start -------------------------------------------------

        var clamshell = BuiltInDisplayGuard()
        for _ in 0..<5 {
            check(observe(&clamshell, .absent) == .none, "absent at start must not disconnect")
        }
        check(!clamshell.hasSeenActive, "absent at start must not arm the guard")
        check(clamshell.consecutiveNotActive == 0, "absent at start must not count")

        var inactiveStart = BuiltInDisplayGuard()
        for _ in 0..<5 {
            check(observe(&inactiveStart, .inactive) == .none, "inactive at start must not disconnect")
        }
        check(!inactiveStart.hasSeenActive, "inactive at start must not arm the guard")

        // Enumeration failure ------------------------------------------------

        var failedStart = BuiltInDisplayGuard()
        for _ in 0..<5 {
            check(observe(&failedStart, .enumerationFailed) == .none,
                  "failure alone must never disconnect")
        }
        check(!failedStart.hasSeenActive, "failure at start must not count as active")

        var failedLater = BuiltInDisplayGuard()
        _ = observe(&failedLater, .active)
        for _ in 0..<5 {
            check(observe(&failedLater, .enumerationFailed) == .none,
                  "failure after active must not disconnect")
        }
        check(failedLater.hasSeenActive, "failure must not clear the active observation")
        check(failedLater.consecutiveNotActive == 0, "failure alone must not advance the streak")

        // Deactivation debounce ----------------------------------------------

        var deactivated = BuiltInDisplayGuard()
        check(observe(&deactivated, .active) == .none, "active reading should not disconnect")
        check(deactivated.hasSeenActive, "active reading should arm the guard")
        check(observe(&deactivated, .inactive) == .none, "first inactive reading is transient")
        check(deactivated.consecutiveNotActive == 1, "first inactive reading should count")
        check(observe(&deactivated, .inactive) == .disconnect,
              "second consecutive inactive reading should disconnect")
        check(!deactivated.hasSeenActive, "disconnect should disarm the guard")
        check(deactivated.consecutiveNotActive == 0, "disconnect should reset the streak")

        // Recovery clears the pending streak --------------------------------

        var recovering = BuiltInDisplayGuard()
        _ = observe(&recovering, .active)
        _ = observe(&recovering, .inactive)
        check(observe(&recovering, .active) == .none, "panel returning is not a disconnect")
        check(recovering.consecutiveNotActive == 0, "active reading should clear the streak")
        check(observe(&recovering, .inactive) == .none, "streak restarts after recovery")
        check(observe(&recovering, .inactive) == .disconnect,
              "two fresh inactive readings should disconnect")

        // Missing panel after an active reading fails safe -------------------

        var gone = BuiltInDisplayGuard()
        _ = observe(&gone, .active)
        check(observe(&gone, .absent) == .none, "one absent reading is transient")
        check(observe(&gone, .absent) == .disconnect,
              "persistently absent on-console panel should disconnect")

        // Enumeration failure holds a genuine streak instead of erasing it ---

        var holds = BuiltInDisplayGuard()
        _ = observe(&holds, .active)
        _ = observe(&holds, .inactive)
        check(observe(&holds, .enumerationFailed) == .none, "failure must not trip alone")
        check(holds.consecutiveNotActive == 1, "failure must hold the pending streak")
        check(observe(&holds, .inactive) == .disconnect,
              "inactive before and after a failure should still disconnect")

        // Off-console is never a deactivation --------------------------------

        var offConsole = BuiltInDisplayGuard()
        check(observe(&offConsole, .active, offConsole: true) == .none,
              "off-console active reading must not disconnect")
        check(!offConsole.hasSeenActive, "off-console reading must not arm the guard")
        check(observe(&offConsole, .inactive) == .none,
              "off-console arm must not leave a stale streak")
        check(observe(&offConsole, .active) == .none, "console return can arm the guard")
        check(offConsole.hasSeenActive, "on-console active reading should arm the guard")
        _ = observe(&offConsole, .inactive)
        check(observe(&offConsole, .absent, offConsole: true) == .none,
              "off-console missing panel must not disconnect")
        check(offConsole.consecutiveNotActive == 0, "off-console reading should clear the streak")
        check(offConsole.hasSeenActive, "off-console reading should keep the armed state")
        check(observe(&offConsole, .inactive) == .none, "debounce restarts after off-console")
        check(observe(&offConsole, .inactive) == .disconnect,
              "two on-console inactive readings should disconnect")

        // No double disconnect -----------------------------------------------

        var once = BuiltInDisplayGuard()
        _ = observe(&once, .active)
        _ = observe(&once, .inactive)
        check(observe(&once, .inactive) == .disconnect, "first deactivation should fire")
        for _ in 0..<3 {
            check(observe(&once, .inactive) == .none,
                  "guard must stay quiet until it sees the panel active again")
        }

        // Custom debounce depth ----------------------------------------------

        var deep = BuiltInDisplayGuard(requiredConsecutiveNotActive: 3)
        _ = observe(&deep, .active)
        check(observe(&deep, .inactive) == .none, "threshold 3: first reading is transient")
        check(observe(&deep, .absent) == .none, "threshold 3: second reading is transient")
        check(observe(&deep, .inactive) == .disconnect, "threshold 3: third reading should fire")

        // Report -------------------------------------------------------------

        if failures.isEmpty {
            print("display-guard transitions: \(passed) checks passed")
        } else {
            for failure in failures {
                print("FAIL: \(failure)")
            }
            print("display-guard transitions: \(failures.count) failed, \(passed) passed")
            exit(1)
        }
    }
}
