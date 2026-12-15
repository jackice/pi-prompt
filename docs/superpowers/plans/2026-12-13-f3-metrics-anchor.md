# F3 指标条目共存实施计划

> 历史实施计划：保留当时授权与验收边界，未勾选项不代表当前执行状态。后续 0.5.0–0.5.3 已按用户授权发布；当前行为以源码和 CHANGELOG 为准，不将历史验收转签为当前版本通过。

> **For OMP 原生执行层:** REQUIRED CONSUMER: OMP 原生执行层。按 checkbox 执行，不签范围外门禁。

**Goal:** 在保留来源与预算门禁下，允许紧邻且绑定同一助手的单一metrics v1条目，不再使当前公开混装必然跳过预测。
**Architecture:** 新纯resolver只判定直接leaf或精确单条指标leaf；integration固定真实leaf与assistant双身份，快照预算扣除指标查找一次。原context/parser/provider/editor不放宽。
**Tech Stack:** 现有TS/Vitest/Pi1.9.1公开API、本地假provider、已完整性验证的公开metrics0.2.2/tool-ui1.3.4。

依据：../specs/2026-12-13-f3-metrics-anchor-design.md（用户已明确批准）；原dotfiles/docs/pi-prompt/pi-prompt-f3-composer-predictions-final-plan.md v1.2，其余条款继续生效。

## 文件结构与执行归属

- src/prediction/anchor.ts及tests/unit/prediction-anchor.test.ts：task独占，纯resolvePredictionAnchor，验证元数据一次查找和所有拒绝分支。
- src/integration/pi.ts及tests/unit/prediction-integration.test.ts：主会话独占，双来源身份、127/128预算wrapper、实际生命周期回归。
- tests/host/composer-predictions-current-mix.py/.ts及h3-current-mix/新增证据：task独占，真实公开混装正向/迟到、开关、两顺序，允许显式传新安装候选，不能复用旧包冒充。
- 原v1.2计划：主会话添加批准的规范性例外索引，不覆盖旧失败或原始证据。
- 新候选与证据报告：主会话收口，源码/依赖/tgz绑定，重新跑对应PTY与IME；默认provider正式allowlist不变。

## Task A：纯锚点判断（task）

接口 `resolvePredictionAnchor({leafId:string|null,assistantEntryId:string,getEntry:(id)=>entry|undefined})` 返回 `{leafId,assistantEntryId,metadataVisits:0|1}|undefined`。entry只需id/parentId/type/customType?/data?；不读消息正文。
- [ ] 新写测试先RED：直接leaf零getEntry；精确单指标通过且一次getEntry；空ID、错ID/type/customType/parent/version/assistant、数组/空data、两条指标链均拒绝。
- [ ] 最小实现并同一命令GREEN：`npx vitest run tests/unit/prediction-anchor.test.ts`。不改integration或其它模块。

## Task B：integration双指纹（主会话）

- [ ] integration测试先模拟settled前metrics v1持久化；正向只请求一次且payload不含metadata，错误/未知/链仍0请求；metadata变化后迟到不显示/不接受；预算128边界实测。
- [ ] `npx vitest run tests/unit/prediction-integration.test.ts`观察原leaf门禁RED后实现resolver调用、run.leafId绑定和预算wrapper。
- [ ] sourceCurrent逐阶段复核固定leaf+assistant、meta字段及原model/thinking/owner/session，普通编辑不invalidate。
- [ ] join后`npm run typecheck`及prediction-anchor/integration/controller/data与extension调用方测试GREEN；不跑中途全套。

## Task C：真实当前包混装（task，与A可并行准备）

- [ ] 给runner新增明确--prompt-entry参数，缺省旧冻结值仅用于旧证据；新运行核对显式新包身份/tgz/source，模式不能两owner。
- [ ] 当前公开metrics0.2.2/tool-ui1.3.4两顺序本地正向预测实际派发，payload无指标，普通Tab/Right不submit；off配置零预测。未知custom/错绑定和source变化仍拒绝。
- [ ] 不修改helper以伪造源/leaf/焦点，不降低断言；不改上游或allowlist。主会话提供新包后运行，旧FAIL保持。

## Task D：候选重验与独立评审（主会话）

- [ ] 打新tgz、隔离install、保存dependency lock/source/tarball hash；不覆盖旧0.4.3候选证据。
- [ ] 同包band/off/borderless PTY，原生IME公开工具先验证安全门禁再同一新包定向组字/迟到/剪裁，不向日常窗口发键；任何未做项明确NOT-RUN。
- [ ] 使用review-handoff整理新设计、文件/命令/exit/hash，再交reviewer只读；收到反馈先receiving-code-review核实，修后再定向检查。
- [ ] 质量/真实供应商/发布保持未授权，只有本地门禁真正通过才能写PASS；老包IME/性能不转签新包。

## Stop If

需要跨多个custom/放宽来源、修改其它包/上游、提高预算、读取账号或调用真实provider时停止并问用户。新包字节变化后旧同包证据不继承。没有新鲜GREEN证据不能声明功能完成。
