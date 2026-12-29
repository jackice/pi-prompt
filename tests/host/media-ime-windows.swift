import CoreGraphics
import Foundation

let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
let rows: [[String: Any]] = windows.compactMap { window in
    guard let id = window[kCGWindowNumber as String] as? Int,
          let owner = window[kCGWindowOwnerName as String] as? String,
          let pid = window[kCGWindowOwnerPID as String] as? Int,
          let layer = window[kCGWindowLayer as String] as? Int else { return nil }
    var row: [String: Any] = ["id": id, "owner": owner, "pid": pid, "layer": layer]
    if let name = window[kCGWindowName as String] as? String, !name.isEmpty { row["name"] = name }
    if let bounds = window[kCGWindowBounds as String] { row["bounds"] = bounds }
    return row
}
let data = try JSONSerialization.data(withJSONObject: rows, options: [.sortedKeys])
print(String(data: data, encoding: .utf8)!)
