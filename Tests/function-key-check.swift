// Run in the receiving account. Only the key window's own function keys
// update its labels. No global event tap, file output or network access.
import AppKit

final class FunctionWindow: NSWindow {
    static let codes: [UInt16] = [122,120,99,118,96,97,98,100,101,109,103,111]
    let labels = (1...12).map { NSTextField(labelWithString: "F\($0)   —") }
    var pressed = Set<Int>()
    override func sendEvent(_ event: NSEvent) {
        guard isKeyWindow, event.type == .keyDown || event.type == .keyUp,
              let i = Self.codes.firstIndex(of: event.keyCode) else {
            super.sendEvent(event)
            return
        }
        let label = labels[i]
        let down = event.type == .keyDown
        let paired = !down && pressed.remove(i) != nil
        if down { pressed.insert(i) }
        let state = down ? "Down" : paired ? "Received" : "Up only"
        label.stringValue = "F\(i+1)   \(state)"
        label.textColor = paired ? .systemGreen : .systemOrange
    }
    override func resignKey() {
        pressed.removeAll()
        super.resignKey()
    }
}

final class Delegate: NSObject, NSApplicationDelegate {
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}
let app = NSApplication.shared
let delegate = Delegate()
app.delegate = delegate
let window = FunctionWindow(contentRect: NSRect(x:0,y:0,width:460,height:286),
                            styleMask:[.titled,.closable],backing:.buffered,defer:false)
window.title = "Function Key Check · " + NSUserName()
window.isReleasedWhenClosed = false
let title = NSTextField(labelWithString:"Press a function key")
title.font = .systemFont(ofSize:21, weight:.semibold)
let help = NSTextField(labelWithString:"Received means both press and release reached this window.")
help.textColor = .secondaryLabelColor
let columns = [0,6].map { start -> NSStackView in
    let stack = NSStackView(views:Array(window.labels[start..<(start+6)]))
    stack.orientation = .vertical
    stack.alignment = .leading
    stack.spacing = 8
    stack.widthAnchor.constraint(equalToConstant:140).isActive = true
    return stack
}
let row = NSStackView(views:columns)
row.spacing = 40
let content = NSStackView(views:[title,help,row])
content.orientation = .vertical
content.alignment = .centerX
content.setCustomSpacing(24, after:help)
content.translatesAutoresizingMaskIntoConstraints = false
let parent = window.contentView!
parent.addSubview(content)
NSLayoutConstraint.activate([content.centerXAnchor.constraint(equalTo:parent.centerXAnchor),
                             content.centerYAnchor.constraint(equalTo:parent.centerYAnchor)])
if CommandLine.arguments.contains("--self-test") {
    parent.layoutSubtreeIfNeeded()
    precondition(parent.bounds.contains(content.frame))
    precondition(FunctionWindow.codes.count == 12 && Set(FunctionWindow.codes).count == 12)
    exit(0)
}
app.setActivationPolicy(.regular)
window.center()
window.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps:true)
app.run()
