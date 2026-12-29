import Carbon
import Foundation

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

func property(_ source: TISInputSource, _ key: CFString) -> String {
    guard let value = TISGetInputSourceProperty(source, key) else { return "" }
    return Unmanaged<CFString>.fromOpaque(value).takeUnretainedValue() as String
}

func allSources() -> [TISInputSource] {
    (TISCreateInputSourceList(nil, false).takeRetainedValue() as? [TISInputSource]) ?? []
}

let args = Array(CommandLine.arguments.dropFirst())
let current = TISCopyCurrentKeyboardInputSource().takeRetainedValue()
guard let action = args.first else { fail("用法：current 或 select <input-source-id>") }
if action == "current" {
    print(property(current, kTISPropertyInputSourceID))
    exit(0)
}
guard action == "select", args.count == 2 else { fail("用法：current 或 select <input-source-id>") }
let target = args[1]
guard let source = allSources().first(where: { property($0, kTISPropertyInputSourceID) == target }) else {
    fail("未找到输入源")
}
let status = TISSelectInputSource(source)
guard status == noErr else { fail("切换输入源失败：\(status)") }
RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.15))
print(property(TISCopyCurrentKeyboardInputSource().takeRetainedValue(), kTISPropertyInputSourceID))
