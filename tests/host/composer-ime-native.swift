import AppKit
import ApplicationServices
import Carbon
import Foundation

func fail(_ text: String) -> Never {
    FileHandle.standardError.write(Data((text + "\n").utf8)); exit(1)
}
func emit(_ value: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) else { fail("结果序列化失败") }
    print(String(data: data, encoding: .utf8)!)
}
func property(_ source: TISInputSource, _ key: CFString) -> String {
    guard let value = TISGetInputSourceProperty(source, key) else { return "" }
    return Unmanaged<CFString>.fromOpaque(value).takeUnretainedValue() as String
}
func axFocusedPID() -> pid_t? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(AXUIElementCreateSystemWide(), kAXFocusedApplicationAttribute as CFString, &value) == .success,
          let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    let element = unsafeBitCast(value, to: AXUIElement.self)
    var pid: pid_t = 0
    return AXUIElementGetPid(element, &pid) == .success ? pid : nil
}
let args = Array(CommandLine.arguments.dropFirst())
guard let action = args.first else { fail("缺少操作") }
let current = TISCopyCurrentKeyboardInputSource().takeRetainedValue()
if action == "permissions" {
    emit(["accessibility": AXIsProcessTrusted(), "postEvent": CGPreflightPostEventAccess(),
          "capture": CGPreflightScreenCaptureAccess(), "inputSource": property(current, kTISPropertyInputSourceID),
          "frontPid": NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0,
          "axFrontPid": axFocusedPID() ?? 0,
          "modifierFlags": CGEventSource.flagsState(.combinedSessionState).rawValue])
    exit(0)
}
guard args.count >= 2 else { fail("缺少本次隔离收据路径") }
let receiptURL = URL(fileURLWithPath: args[1])
if action == "launch" {
    guard args.count == 3, !FileManager.default.fileExists(atPath: receiptURL.path) else { fail("收据必须新建") }
    let launcher = URL(fileURLWithPath: args[2]).resolvingSymlinksInPath().path
    guard (launcher.hasPrefix("/private/tmp/composer-ime-") || launcher.hasPrefix("/tmp/composer-ime-")), launcher.hasSuffix("/launch.sh") else { fail("只允许隔离IME launcher") }
    let config = NSWorkspace.OpenConfiguration()
    config.createsNewApplicationInstance = true
    config.arguments = ["--quit-after-last-window-closed=true", "-e", "/bin/bash", launcher]
    var done = false
    NSWorkspace.shared.openApplication(at: URL(fileURLWithPath: "/Applications/Ghostty.app"), configuration: config) { app, error in
        guard error == nil, let app = app, let date = app.launchDate else { fail("隔离窗口启动失败") }
        let receipt: [String: Any] = ["pid": app.processIdentifier, "launchDate": date.timeIntervalSince1970,
            "launcher": launcher, "originalInputSource": property(current, kTISPropertyInputSourceID)]
        let data = try! JSONSerialization.data(withJSONObject: receipt, options: [.sortedKeys])
        do { try data.write(to: receiptURL, options: [.withoutOverwriting]) } catch { fail("不能记录隔离进程") }
        emit(receipt); done = true
    }
    while !done { RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.02)) }
    exit(0)
}
guard let data = try? Data(contentsOf: receiptURL),
      let receipt = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let pid = receipt["pid"] as? Int32, let date = receipt["launchDate"] as? Double,
      let app = NSRunningApplication(processIdentifier: pid), app.bundleIdentifier == "com.mitchellh.ghostty",
      app.launchDate?.timeIntervalSince1970 == date else { fail("收据进程已退出、身份改变或不是本轮隔离实例") }
if action == "activate" { emit(["activated": app.activate(options: [])]); exit(0) }
let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
let owned = windows.filter { ($0[kCGWindowOwnerPID as String] as? Int32) == pid && ($0[kCGWindowLayer as String] as? Int) == 0 }
if action == "state" {
    emit(["pid": pid, "front": NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
          "axFront": axFocusedPID() == pid,
          "inputSource": property(current, kTISPropertyInputSourceID),
          "windows": owned.map { ["id": $0[kCGWindowNumber as String] ?? 0, "bounds": $0[kCGWindowBounds as String] ?? [:]] }]); exit(0)
}
if action == "keys" {
    let codes: [String: CGKeyCode] = ["n":45,"i":34,"h":4,"a":0,"o":31,"j":38,"x":7,"u":32,"right":124,"tab":48,"space":49,"escape":53,"return":36,"backspace":51,"undo":27,"clear":32]
    guard CGPreflightPostEventAccess(), let originalSource = receipt["originalInputSource"] as? String,
          property(TISCopyCurrentKeyboardInputSource().takeRetainedValue(), kTISPropertyInputSourceID) == originalSource else { fail("IME输入源变化或缺少键盘事件权限；停止操作，不切换系统输入法") }
    for key in args.dropFirst(2) {
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
              axFocusedPID() == pid,
              app.launchDate?.timeIntervalSince1970 == date,
              property(TISCopyCurrentKeyboardInputSource().takeRetainedValue(), kTISPropertyInputSourceID) == originalSource,
              let code = codes[key],
              let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else { fail("按键目标/IME输入源已失效或键不允许；停止操作") }
        if key == "undo" || key == "clear" { down.flags = .maskControl; up.flags = .maskControl }
        down.postToPid(pid); up.postToPid(pid)
    }
    // 本机实验中立即退出未见接收，保活 RunLoop 后可收到；仍须以接收端事件验收。
    RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.2))
    emit(["pid": pid, "posted": Array(args.dropFirst(2))]); exit(0)
}
fail("未知操作")
