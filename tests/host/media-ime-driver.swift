import ApplicationServices
import Carbon
import Foundation

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

func emit(_ value: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) else { fail("结果序列化失败") }
    print(String(data: data, encoding: .utf8)!)
}

func inputSourceID() -> String {
    let source = TISCopyCurrentKeyboardInputSource().takeRetainedValue()
    guard let value = TISGetInputSourceProperty(source, kTISPropertyInputSourceID) else { return "" }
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
if action == "permissions" {
    emit(["accessibility": AXIsProcessTrusted(), "postEvent": CGPreflightPostEventAccess(),
          "capture": CGPreflightScreenCaptureAccess(), "inputSource": inputSourceID(), "axFrontPid": axFocusedPID() ?? 0])
    exit(0)
}
guard args.count >= 3, let pid = pid_t(args[1]) else { fail("缺少目标PID或输入源") }
let expectedSource = args[2]
if action == "state" {
    emit(["pid": pid, "axFront": axFocusedPID() == pid, "inputSource": inputSourceID()])
    exit(0)
}
if action == "keys" {
    let codes: [String: CGKeyCode] = ["n": 45, "i": 34, "x": 7, "space": 49, "return": 36, "escape": 53, "backspace": 51, "tab": 48, "right": 124]
    guard CGPreflightPostEventAccess(), inputSourceID() == expectedSource else { fail("输入源已变化或缺少键盘事件权限；停止操作，不切换系统输入法") }
    for key in args.dropFirst(3) {
        guard let code = codes[key],
              let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else { fail("不允许的键") }
        down.postToPid(pid)
        up.postToPid(pid)
    }
    RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.2))
    emit(["pid": pid, "posted": Array(args.dropFirst(3))])
    exit(0)
}
fail("未知操作")
