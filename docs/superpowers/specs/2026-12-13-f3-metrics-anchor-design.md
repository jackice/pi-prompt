# F3 指标条目共存设计（已批准）

> 历史设计：下述空支持集合及未授权发布描述仅适用于该阶段。后续发布授权与 0.5.1 的白名单移除见 CHANGELOG；来源及预算设计仍保留，不追溯修改历史结果。

用户本轮明确选择 bounded-metadata：允许有界指标元数据例外，不放宽未知 custom；不授权真实模型、生产安装或发布。本设计仅修订 v1.2 §4.1.2 中“任何新UI-only叶子一律跳过”对已验证指标条目的处理；其它条款保留。

## 实证问题

冻结候选977bbc…e0fb6与公开metrics0.2.2/tool-ui1.3.4，双顺序均由成功助手之后的jackice.message-metrics.v1叶子阻断预测，原始证据h3-current-mix/matrix-02/。该条目parentId及data.messageEntryId均指向同一助手。现有行为安全但共存功能失败，不能将其标为发布通过。

## 有界例外

- 直接leaf等于当前已提交assistantEntryId时沿原路径，无额外元数据查找。
- 否则最多读取当前leaf一次。只接受type=custom、customType=jackice.message-metrics.v1、entry.id精确等于leaf、parentId精确等于assistantEntryId、data为非数组对象、version===1、messageEntryId精确等于assistantEntryId。
- 只允许紧邻的一条指标条目；多条链、错版本、错误助手/parent、未知custom、普通新消息、断链、改写、压缩/分支均拒绝，不跨链查找“最近助手”。
- runtime同时固定真实leafId和assistantEntryId。派发前、started后、结果显示和按键接受均重新核对。新leaf即使仍是指标记录，也撤销旧候选。
- 上下文仍从可信assistant锚点按旧规则读取；指标数据不序列化到provider、不写预测日志，不导入metrics实现或修改它。
- 指标leaf查找占用本次128次快照读取预算的一次。integration wrapper只允许剩余127次公开getEntry，额度耗尽返回undefined使快照fail-closed，不修改纯context接口。12条/12KiB及所有凭据/Unicode守卫不变。
- 支持集合继续为空，fixtures仅注入本地provider。审批/计量/槽/模型与IME合同不变。

## 验收与失效

纯函数定向边界测试、真实integration的匹配/错配/迟到失效、当前公开metrics/tool-ui双顺序正向请求及off零请求。新候选生成后必须重新绑定生产源码/包/依赖哈希，旧165PTY/IME不能直接称为新包签收；复跑对应定向PTY及实际IME。真实供应商质量仍需单独授权。

## 非目标

不让所有custom透明、不修改Pi/OMP/metrics上游、不关闭metrics来使预测通过、不导入主tools/系统/指标token正文、不改变128预算或放宽旧失效门禁，不自动提交/发布。
