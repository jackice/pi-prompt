import AppKit
import Foundation
import Darwin

// 用户剪贴板只在本进程内存保存；日志仅返回布尔值及计数，绝不输出类型名或数据。
struct SavedItem {
    let types: [NSPasteboard.PasteboardType]
    let data: [Data]
}
let board = NSPasteboard.general
func snapshot() throws -> [SavedItem] {
    try (board.pasteboardItems ?? []).map { item in
        let types = item.types
        let data = try types.map { type -> Data in
            guard let value = item.data(forType: type) else {
                throw NSError(domain: "ClipboardSnapshot", code: 1)
            }
            return value
        }
        return SavedItem(types: types, data: data)
    }
}
func same(_ left: [SavedItem], _ right: [SavedItem]) -> Bool {
    guard left.count == right.count else { return false }
    return zip(left, right).allSatisfy { a, b in
        guard Set(a.types) == Set(b.types) else { return false }
        return a.types.enumerated().allSatisfy { index, type in
            guard let other = b.types.firstIndex(of: type) else { return false }
            return a.data[index] == b.data[other]
        }
    }
}
func emit(_ value: [String: Any]) {
    let data = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    print(String(data: data, encoding: .utf8)!)
    fflush(stdout)
}
do {
    let saved = try snapshot()
    var restored = false
    func restore() -> Bool {
        if restored { return true }
        let items = saved.map { item -> NSPasteboardItem in
            let result = NSPasteboardItem()
            for (type, data) in zip(item.types, item.data) { result.setData(data, forType: type) }
            return result
        }
        board.clearContents()
        let written = items.isEmpty || board.writeObjects(items)
        let verified = written && ((try? snapshot()).map { same(saved, $0) } ?? false)
        restored = verified
        return verified
    }
    defer { if !restored { emit(["event": "restored", "verified": restore(), "reason": "defer"]) } }
    emit(["event": "backup", "complete": true, "items": saved.count, "representations": saved.reduce(0) { $0 + $1.types.count }])
    while true {
        // 驱动失联或长时间不响应时也恢复；每次等待最多120秒。
        var descriptor = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
        guard poll(&descriptor, 1, 120_000) > 0, let line = readLine() else { break }
        do {
            let request = try JSONSerialization.jsonObject(with: Data(line.utf8)) as! [String: String]
            switch request["op"] {
            case "restore":
                emit(["event": "restored", "verified": restore(), "reason": "requested"])
                exit(restored ? 0 : 2)
            case "png":
                let data = try Data(contentsOf: URL(fileURLWithPath: request["path"]!))
                board.clearContents()
                emit(["event": "written", "ok": board.setData(data, forType: .png)])
            case "file":
                let file = NSURL(fileURLWithPath: request["path"]!)
                board.clearContents()
                emit(["event": "written", "ok": board.writeObjects([file])])
            case "text":
                board.clearContents()
                emit(["event": "written", "ok": board.setString(request["text"]!, forType: .string)])
            default:
                emit(["event": "error", "code": "unknown-operation"])
            }
        } catch {
            emit(["event": "error", "code": "fixture-write"])
            break
        }
    }
} catch {
    // 不完整备份时绝不清空剪贴板。
    emit(["event": "backup", "complete": false])
    exit(2)
}
