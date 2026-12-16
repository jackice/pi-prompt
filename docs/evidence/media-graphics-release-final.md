# 媒体附件图形版最终验收

2026-12-16，指定环境候选，未提交/推送/发布。原v1.1计划及用户批准退出定向delete例外适用。

## 环境与实测

官方Pi/pi-tui1.9.1、pi-ui0.11.6、pi-tool-ui1.3.4、Ghostty1.4.0、tmux3.8、macOS arm64。生产源码入口与真正npm安装入口分别完成：

- `media-graphics-final.json`与`media-graphics-installed-final.json`：各28case、298断言、132截图全true；regular/fullscreen×on/all；1/2/8图片、比例、普通输入/CtrlO/resize/滚动/主题保持、read共存/折叠、默认随机ID双pane、remove/clear/reload/new/正常退出。
- 同名前缀`-dynamic.json`：各6case/30断言全true；显示后unsafe→status刷新→退出。
- 同名前缀`-dynamic-quit.json`：各6case/18断言全true；先确认图存在，再unsafe→不运行status直接CtrlD，零本扩展图形退出段；不是靠图消失放宽门槛。
- 传统、Kitty和modifyOtherKeys CtrlD实际输入编码退出均验；公开观察器不消费/改写输入。
- 6秒六色视频通过真正生产准备器成为默认960×360六格PNG，预览六色可见、1upload；模型仅1image且有序内容摘要与独立准备基准一致，预览不污染模型图。
- 主会话目视安装包fullscreen/all八图、六色视频、modify退出无残影。截图归档`media-graphics-installed-final-screenshots.tar.gz`保留完整证据，机读检查不能替代所述有限目视。

## 安装、性能与回归

`media-graphics-release.json`：真实tarball→隔离npm install→pi install配置发现官方入口；图片/纯图/三格式视频及registry0.5.3同会话回滚通过。真实preview+codec+ImageBudget微基准1/2/4/8各1000同步/static render，首次upload=count、重复upload=0、定向delete=count、32MiB预算边界通过。仅小PNG微测，不宣称大媒体峰值或强制GC回落。微基准本地codec1.7.0，真实GUI宿主1.9.1，边界不混同。

主会话最后生产修改后`npm run typecheck`通过；`npm test`29文件702通过、1既有opt-in跳过。期间强杀测试watch AbortError收尾竞态已修测试，不改变生产；保留原失败输出。

## 审阅与范围

独立Code reviewer确认static恢复、公开matchesKey/isKeyRelease quit观察与fresh same-epoch删除后，先前P1关闭；外部无事件窗口是明确限制，不宣称绝对零字节。Spec reviewer已核对最终installed三矩阵、截图/raw归档和源码摘要，结论有限签收、无未关闭P0/P1。原始失败（首传、退出、旧facts、frame外纯文本导致0像素、夹具采样边界、驱动长启动行等）全部保留，不以成功覆盖。

源码入口最终截图路径被后续安装包运行复用，磁盘当前图片以installed-final归档为准；source-final的机读断言与raw保留，不声称当前PNG仍匹配source-final截图摘要。installed-final的156张主/动态截图及归档已由独立Reviewer逐项核对自洽。

最终文档候选tarball为`94abafe3a93f6d77be68786c82dcbd6649a50dffa5d87836e2d76429de5fdc55`，与实际GUI包`7881fb5e81653b1c3b07f61ae3ac53ab9a6248164df06ddeab2f9b1b9147f824`仅`docs/media-attachments.md`不同；index及全部src共27生产文件逐字节一致。新文档包真实安装/回滚已重验，继承的GUI证据范围明确。

主会话据最后验证、安装包目视及独立规格/代码审阅，签收指定环境图形G2/G3/G6。不是全平台或任意动态事件零字节保证，发布仍暂停，未创建commit/tag或执行npm发布。

未承诺：信号/强杀/崩溃/断连/ACK、跨进程ID绝对唯一、真实嵌套/未知终端图形、运行时切mode无reload、鼠标精确命中/IME人工。无输入shutdown及外部tmux变更到下一probe的窗口详见用户说明。仅quit公开通道定向delete，不全局删、不改宿主、不重写协议。原生CtrlV自动预览、空Enter纯图和历史原生大图仍非目标。
