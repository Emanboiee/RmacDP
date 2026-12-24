import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
const main = readFileSync(new URL('../Sources/main.swift', import.meta.url),'utf8');
const viewer = readFileSync(new URL('../Sources/DesktopViewer.swift', import.meta.url),'utf8');
test('focused shortcuts forward balanced events only to the active account', () => {
    const slice = (a,b) => main.slice(main.indexOf(a),main.indexOf(b,main.indexOf(a)));
    const harness = `
import AppKit
enum ForeignInputTranslator {
    ${slice('static func keysym(forKeyCode', '\n}\n// END foreign-input-translator')}
}
final class Shield {
    let stateLock = NSLock()
    ${slice('private var focusedViewerUID:', 'var isActive: Bool')}
    ${slice('func handleFocusedViewerShortcut(', 'private func enqueueForeignEvent(')}
}
let shield = Shield()
var sent = [Int]()
var paste = 0
shield.onPasteShortcut = { uid in precondition(uid == 504); paste += 1 }
shield.onForwardBatch = { uid, json in
    precondition(uid == 504)
    let events = try! JSONSerialization.jsonObject(with: Data(json.utf8)) as! [[String:Any]]
    for e in events {
        precondition(e["kind"] as? String == "key")
        sent.append((e["keysym"] as! Int) * ((e["down"] as! Bool) ? 1 : -1))
    }
}
// These events are never posted to macOS.
func key(_ code: Int64, _ flags: CGEventFlags, _ type: CGEventType = .keyDown) -> Bool {
    let event = CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(code), keyDown: type != .keyUp)!
    event.flags = flags
    event.setIntegerValueField(.keyboardEventKeycode, value: code)
    return shield.handleFocusedViewerShortcut(type:type,event:event)
}
func check(_ expected: [Int]) {
    RunLoop.main.run(until:Date().addingTimeInterval(0.04))
    if sent != expected { print(sent,expected); exit(1) }
    sent.removeAll()
}
func media(_ nxKey: Int, _ state: Int) -> Bool {
    let event = NSEvent.otherEvent(with: .systemDefined, location: .zero,
        modifierFlags: [], timestamp: 0, windowNumber: 0, context: nil,
        subtype: 8, data1: (nxKey << 16) | (state << 8), data2: -1)!
    return shield.handleFocusedViewerShortcut(type: CGEventType(rawValue: 14)!, event: event.cgEvent!)
}
precondition(!key(48,.maskCommand))
shield.setFocusedViewerUID(504)
precondition(key(48,.maskAlternate))
precondition(key(48,[],.keyUp))
precondition(key(48,.maskAlternate))
_ = key(58,[],.flagsChanged)
let clearAlt = [-65513,-65514,-65406,-65027]
check(clearAlt + [65515,65289,-65289,65289,-65289,-65515])
precondition(key(48,.maskControl))
check([65507,65289,-65289])
precondition(key(48,[.maskControl,.maskShift]))
_ = key(56,.maskControl,.flagsChanged)
check([65505,65289,-65289,-65505])
_ = key(59,[],.flagsChanged)
check([-65507])
precondition(key(48,.maskAlternate))
check(clearAlt + [65515,65289,-65289])
_ = key(56,[.maskAlternate,.maskShift],.flagsChanged)
precondition(key(48,[.maskAlternate,.maskShift]))
check([65505,65289,-65289,-65505])
_ = key(58,.maskShift,.flagsChanged)
check([-65515])
precondition(!key(5,[]))
precondition(key(5,[.maskCommand,.maskShift]))
precondition(key(5,[],.keyUp))
check(clearAlt + [65515,65505,103,-103,-65505,-65515])
// Exercise whole classes of keys without enumerating supported shortcuts.
for (code, sym) in [(11,98), (18,49), (44,47), (123,65361), (36,65293), (83,65457)] {
    for (flags,mods): (CGEventFlags,[Int]) in [
        (.maskCommand,[65515]), (.maskControl,[65507]), (.maskAlternate,[65513]),
        ([.maskCommand,.maskControl,.maskAlternate,.maskShift],[65515,65507,65513,65505])
    ] {
        precondition(key(Int64(code),flags))
        precondition(key(Int64(code),[],.keyUp))
        let chord = mods + [sym]
        let reset = flags == .maskControl ? [] : clearAlt
        check(reset + chord + chord.reversed().map { -$0 })
    }
}
precondition(!key(11,.maskShift))
precondition(!key(127,.maskCommand))
precondition(key(49,.maskCommand))
precondition(key(9,.maskCommand))
check(clearAlt + [65515,32,-32,-65515])
precondition(paste == 1)
precondition(!key(12,.maskCommand))
precondition(!key(2,[.maskCommand,.maskShift]))
precondition(key(48,.maskCommand))
check(clearAlt + [65515,65289,-65289])
shield.setFocusedViewerUID(nil)
check([-65515])
shield.setFocusedViewerUID(504)
// F1/F2 forward as a balanced press/release pair to the focused viewer.
precondition(key(122,[]))
precondition(key(122,[])) // repeat must not toggle the macro twice
precondition(key(122,[],.keyUp))
check([65470,-65470])
precondition(key(120,[]))
precondition(key(120,[],.keyUp))
check([65471,-65471])
// Fn can produce a normal F-key event with the secondary function flag set.
precondition(key(122,.maskSecondaryFn))
precondition(key(122,.maskSecondaryFn,.keyUp))
precondition(key(120,.maskSecondaryFn))
precondition(key(120,.maskSecondaryFn,.keyUp))
check([65470,-65470,65471,-65471])
// macOS virtual keycodes are not consecutive. RFB F1–F12 keysyms are.
let row: [Int64] = [122,120,99,118,96,97,98,100,101,109,103,111]
for (index,code) in row.enumerated() {
    let symbol = 0xffbe + index
    for flags: CGEventFlags in [[], .maskSecondaryFn, .maskShift, .maskCommand, .maskControl, .maskAlternate] {
        precondition(key(code,flags))
        precondition(key(code,flags,.keyUp))
    }
    check(Array(repeating:[symbol,-symbol],count:6).flatMap { $0 })
}
precondition(!key(105,[])) // F13
precondition(!key(0,[]))   // A
check([])
// Brightness stays local even while a viewer has focus.
precondition(!media(3,0x0A))
precondition(!media(3,0x0B))
precondition(!media(2,0x0A))
precondition(!media(2,0x0B))
check([])
// A held key still releases to its original account after focus is lost.
precondition(key(122,[]))
check([65470])
shield.setFocusedViewerUID(nil)
check([-65470])
precondition(key(122,[],.keyUp))
check([])
shield.setFocusedViewerUID(504)
precondition(key(120,[]))
check([65471])
shield.forwardFocusedShortcuts = false
check([-65471])
precondition(key(120,[],.keyUp))
shield.forwardFocusedShortcuts = true
shield.setFocusedViewerUID(nil)
for code in row { precondition(!key(code,[])) }
check([])
// Media keys are ignored when nothing is focused.
precondition(!media(3,0x0A))
precondition(!media(3,0x0B))
check([])
shield.setFocusedViewerUID(504)
precondition(key(8,.maskCommand))
shield.forwardFocusedShortcuts = false
precondition(!key(48,.maskAlternate))
check([])
print("OK")
`;
    assert.equal(execFileSync('swift',['-'],{input:harness,encoding:'utf8',timeout:30000}).trim(),'OK');
});
test('activation restores focus and direct AppKit events use the same shortcut handler',()=>{
    assert.match(main,/func applicationDidBecomeActive[^]*?setFocusedViewerUID\(desktopViewers\.first/);
    assert.match(main,/addLocalMonitorForEvents[^]*?event\.window === keyWindow[^]*?handleFocusedViewerShortcut/);
    assert.doesNotMatch(main,/addLocalMonitorForEvents\(matching: \[[^\]]*\.systemDefined/);
    assert.match(viewer,/NSApp\.isActive && window\.isKeyWindow && connectionUp && !webViewHibernated && !stopped/);
    assert.doesNotMatch(main,/systemDefinedEventType|handleBrightnessMediaKey/);
    assert.match(main,/private var forwardedKeyPresses:/);
});
