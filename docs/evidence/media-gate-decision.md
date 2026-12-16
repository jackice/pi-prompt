# 媒体附件当前门禁决定

2026-12-16 图形版恢复：用户批准宿主 quit 生命周期仅经公开 TUI.terminal.write 发送本扩展 view.delete 的定向删除；活动图形仍走 Widget.render。暂停发布，未授权提交/推送/npm发布。

**G0-S保持原签收。指定环境G0-V及生产图形G2/G3/G6现有限签收；图形版验收已完成，发布仍暂停。文本版历史签收不变。**

原阻断为TUI stop早于shutdown，正常退出删除帧不可达。获批例外已解决实测退出残影：官方Pi/pi-tui1.9.1、pi-ui0.11.6、pi-tool-ui1.3.4、Ghostty1.4.0、tmux3.8，regular/fullscreen×on/all。公开terminal由Widget工厂捕获，pending仅本预算view.delete，非quit不直写，不全局删、不上传。失败不冒充ACK。quit不区分键盘/优雅信号；实测ctx.shutdown及Ctrl+D，不承诺信号/强杀/崩溃/断连。

最终验证：python3 tests/host/media-widget.py退出0/PASS_BYTES；uv run --with pillow python tests/host/media-widget.py --visual退出0（96主断言+66真实fallback全true）；--visual-keyboard退出0（20断言全true）。原始JSON/tar/96张截图和历史失败见media-ghostty-visual.md。主会话已目视fullscreen/all退出无残影及dual-right退出只消右图；独立Reviewer核验原始字节/JSON/归档，无P0/P1，建议有限签收。

责任边界：forced-kitty/fullscreen存在宿主裸全局清理，本探针DCS/placeholder/退出直写为0，不声称宿主全流零图形。双pane固定不相交夹具只证明定向隔离，生产不能照搬固定ID，须用pi-ui默认分配并独立联合验收；不引入跨进程全局锁。真实嵌套/非tmux/未知outer尚未验，生产应保守降级。鼠标、长大图/背压、信号退出未签收。

图形生产已完成受控小PNG/32MiB预算、10行Widget/同步帧缓存/安全终端probe、真实随机ID共存与降级，及安装包GUI/微基准/回滚/独立复审。最终主会话typecheck通过、全套702通过/1既有opt-in跳过；源码和安装包各28+6+6场景全部通过。详情及有限签收边界见media-graphics-release-final.md。无未关闭P0/P1；仍须另行授权发布，不创建commit/tag/npm发布。

文本版历史详细证据分别保留media-h1-text.json、media-h2-text.json、media-h4-text.json、media-h5-text.json、media-h6-release.md及原始验证归档。当前更新取代旧文首G0-V BLOCKED决定，不改历史失败事实。
