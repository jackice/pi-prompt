# 文本附件 H4 Implementation Plan

> **For OMP 原生执行层:** REQUIRED CONSUMER: OMP 原生执行层。执行已批准媒体v1.1 §8/§13；H3图形跳过，G0-V保持BLOCKED。

**Goal:** 原生Enter仅transform一次合并当前ready附件，显式send仅纯图，可靠匹配新会话条目后释放，未确认保留不重发。

**Architecture:** AttachmentSubmission封装H0已签收的session/branch/游标/有序摘要/事件对象身份关联，后续安全时机查真实session JSONL。Store增加精确snapshot settle与会话reset，所有权单批次。Runtime只接公开事件、命令与现有scheduler；文字/IME/鼠标不变。

**Tech Stack:** Pi公开ExtensionAPI/SessionManager、Node crypto/fs promises、Vitest、官方1.9.1离线PTY。

## 文件结构与接口

- `src/attachments/submission.ts`：export class AttachmentSubmission，constructor(store:AttachmentStore,pi:ExtensionAPI,onChange:()=>void)；input(event:InputEvent,ctx:ExtensionContext):InputEventResult|void；observeMessage(message:unknown,ctx):void；reconcile(ctx):Promise<void>；send(ctx):void；discard(ctx):Promise<void>；status():string；reset():void；dispose():void。status为空闲/预留/未确认，错误notify安全文本。reset用于实际树变化强制清理与epoch失效。
- `store.ts`：保留snapshotReady签名，增加settle(snapshot, outcome:'confirmed'|'discarded'|'not-delivered'):boolean严格匹配当前快照，reset():void清理所有状态但保留递增ordinal；不凭数量释放。
- `commands.ts`：可选注入submission controller，send/discard/reconcile/status和文本提示，不泄露payload；clear生命周期使用reset。
- `integration/pi.ts`：input返回transform，message_end观察，settled/command安全reconcile；runtime桥创建/释放和tree reset。
- `tests/unit/attachments-submission.test.ts`、store/commands/integration现有测试：消费者输出与未确认/拒绝/新条目唯一归因、现有native图合并、非interactive不附草稿、纯图冲突/视觉能力、并发快照冻结与人工确认。
- `tests/host/media-h4-text.{ts,py}`：真实生产入口完整提交矩阵；H1旧测试更新为当前提交语义不保留过时断言。
- 用户文档与evidence门禁：只按实测签收G4，不宣称视频/图形/跨版本。

## 执行与文件归属

- [ ] 原生task A独占submission.ts/store.ts及对应unit测试；TDD RED→实现→本slice GREEN，必要接口消息交接。
- [ ] 主会话独占commands/pi接线及其unit测试；先写失败测试，保留已有预测/会话行为。
- [ ] 原生task B独占media-h4-text宿主驱动与旧media-h1-text.py行为更新，生产接线ready后跑真实小矩阵。无hub硬依赖，用消息传递ready。
- [ ] join后主会话typecheck、附件及调用方定向测试、官方PTY。
- [ ] review-handoff→只读reviewer→核实反馈→修改后重跑；更新用户文档/G4证据。

## 验收与安全

input hook绝不sendUserMessage；event原文本/native images保留，附件顺序追加，非interactive只观察歧义。至少一张ready，准备中/failed如何共存按主计划默认全部ready快照，未ready仍保留；本轮若Store只支持全部ready则明确阻断而不能发送无图文字来假成功。显式send需idle/空editor/视觉model；void调用后reserved。同内容歧义unconfirmed保留，不超时回ready，不自动重发；discard真实confirm再清本地副本。后置handled/替图不能承诺fail-closed；文档明确不支持。session/tree变化reset取消且异步校验不释放新批次。JSONL读取有界范围，不记录路径或payload。无ImageBudget/Kitty/私有API/宿主补丁。
