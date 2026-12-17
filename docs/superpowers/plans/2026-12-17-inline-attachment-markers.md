# 内联附件标记：公开 Editor 能力探针与实施门禁

依据：用户已确认光标处显示编号、Backspace/Delete直接删除、鼠标定位；不提供附件Undo恢复。替换0.6.2空编辑器两步删除，不并存两套模式。当前仅完成开发依赖公开API探针，尚未批准生产实现完成或发布。

## 文件边界
- `tests/host/editor-inline-contract.test.ts`：真实公开Editor插入、光标、鼠标、删除和原生撤销反例；不接Store、不改生产。
- 后续生产归属：主会话负责`src/composer/native-editor.ts`、`src/attachments/commands.ts`、`src/integration/pi.ts`及对应测试；只读reviewer在实际宿主和模型提交验收后收口。

## 已观察结果
- [x] `npm exec vitest run tests/host/editor-inline-contract.test.ts`：开发依赖pi-tui 1.7.0，5/5通过。
- 光标getCursor是公开API，中文偏移为UTF16；insertTextAtCursor在当前光标插入。
- 鼠标公开handleMouse可定位到编号右侧。
- 实际全局安装的官方Pi所用pi-tui也验证了中文中间插入、UTF16光标、鼠标定位及整段删除；这是组件级API验证，不是Ghostty真实点击验收。
- `npm run typecheck`通过。
- 原生Backspace只删一个字符，编号字符串不是原子对象；扩展必须以独立附件ID和编辑区间维护身份，不能按`#1`字符串查找绑定。
- 公开事件可连续删除整个区间并保留两侧正文，无需读取私有state。
- 原生undo仍会恢复文字；即使不恢复附件，也必须清除恢复的失效标记。不能宣称不提供附件Undo就没有这个问题。

## 生产切换前验收
- [ ] 官方实际发行Pi 1.9.1同一能力验证，并在BandEditor真实布局下实机点击编号后删除。
- [ ] 附件ID区间随插入、删除、中文/emoji、多行、粘贴、光标移动更新；手写和复制`#1`不绑定。
- [ ] 单次Backspace/Delete整体删除，卡片与模型payload同步移除；待确认批次冻结。
- [ ] 普通文字编辑不改；失效编号不能通过undo/history重新绑定附件。
- [ ] Enter保留原文但剥离编辑标记，不发生重复提交；纯标记输入需单独验证宿主空文本门禁。
- [ ] command remove/clear、failed导入和异步返回、tree/new/reload同步清理标记；不覆盖用户后续输入。
- [ ] 删除旧attachmentInput选中模式及同键保护，调用方和断言干净切换。
- [ ] 定向单测、typecheck、真实Ghostty regular/fullscreen像素与鼠标证据通过，reviewer无P0/P1才交付。

不修改宿主、不反射、不访问私有编辑状态、不新增附件撤销栈。若公开接口不足，应停在探针门禁并记录反例，不用普通字符串假装原子附件。

## 生产接入与本轮结论

已接入 ID/UTF16 区间、光标处标记、整体删除、命令/Store同步、普通正文原生单次提交剥离标记，以及纯标记Enter唯一纯图发送；已移除旧空编辑器两步选择。所有新增生产实现尚未提交发布。

最后验证：`npm run typecheck`通过；6个定向测试文件133项通过。独立reviewer发现的正文误删、撤销重入、粘贴重编号、Alt+Enter/自动补全绕过和公共读取异常均已修复并经具体反例复核。最终真实官方Pi1.9.1/Ghostty证据：`docs/evidence/inline-markers-local/run-11-interleaved-final/result.json`，regular/fullscreen各35项执行断言通过，运行期间生产摘要不变。Fullscreen鼠标为真实CGEvent并有tmux原始SGR接收证据，不注入虚假鼠标。

**全范围仍BLOCKED，不放行发布：**
- regular模式官方宿主不路由鼠标到Editor，只验证键盘定位删除，不能满足该模式鼠标定位要求。
- 原生历史无公开来源身份；256条有界来源之外恢复的旧编号文字不能可靠区别用户手写同串，不恢复附件但可能留下普通旧编号文字。
- 未能证明展开偏移安全的原生paste历史状态会拒发并保留草稿；公开读取不因映射失败抛异常。这是明确拒绝边界，不是完整支持。

不能通过修改宿主、私有状态或无限复制历史规避这些门禁。后续如要按fullscreen及有界历史限制交付，须用户显式确认范围；不能把本轮主路径通过称为全目标已完成。
