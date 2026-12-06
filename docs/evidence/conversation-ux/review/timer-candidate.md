# F1 候选独立评审交接

- 目标：仅审查 F1 候选整轮计时；不视为四功能联合 H4 或发布批准。依据 `dotfiles/docs/pi-conversation-execution-ux-implementation-plan-v1.2.md` §3、§4、§8–10；[独立 H0-F1 PASS](../h0/timer-review.md)。基线为 pi-prompt `15c8ed3f6cfaec0f01ed7316de80549b4f30ea9e`（0.3.1），实际 Pi 1.8.0。
- 范围：`src/integration/pi.ts`、`src/composer/native-editor.ts`、`src/config.ts`；`tests/unit/extension.test.ts`、`tests/unit/config.test.ts`、`tests/pty/conversation-timer.py` 与测试提供方；README、CHANGELOG 和 `package.json`（排除不应入包的验收证据）。F3 探针不在本次代码范围，F2/F4 未实现。
- 实现：在既有运行时中单独保留首次 `agent_start` 的单调起点，以最终 `agent_settled` 冻结；不改可选 `elapsed` 分段或输出速率的现有时钟。只有活动轮 + 自有 editor 产生每秒一个刷新请求；间隔身份和 runtime 身份防止过期回调，外部接管时不请求绘制。标题原对齐和裁剪路径保留，优先级为 Working > 完整计时 > 标题，输入、鼠标映射、行数不改。原生 preset 和禁用配置不调度。
- 验证：`npm run typecheck` 退出 0；`npm test -- tests/unit/extension.test.ts tests/unit/frame.test.ts tests/unit/band-editor.test.ts tests/unit/config.test.ts tests/unit/segments.test.ts tests/unit/git.test.ts` 6 文件、99 例 PASS。计时与配置新断言先在基线上观察到预期失败。fake clock 覆盖秒边界、时钟回拨、重试/压缩/续跑、恢复原生 preset、跨 owner/session 回调和 60 秒零重绘。
- 从候选源文件建立独立 npm 目录，按 manifest 安装开发依赖解析到 Pi/TUI 1.7.0 后，同一 typecheck 和 99 条定向测试退出 0；未覆盖工作区的 1.8.0 链接。
- 首次真 PTY：`python3 -u tests/pty/conversation-timer.py --pi "$HOME/.local/share/pi-h0/pi-1.8.0/node_modules/.bin/pi" --timer on --evidence docs/evidence/conversation-ux/pty/timer-on-w120`，7 场景退出 0；`tools` 的运行帧确认为 0s、1s、2s，七场景结算秒数均与同一宿主单调时钟的 start/settled 相符。审批样本为明确的公开测试确认框，不声称通过完整审批产品集成。
- 打包：`npm pack --dry-run --json` 与 `npm pack --json --pack-destination "$PACK"`；[打包清单](../pack/timer-pack.json) 24 文件，入口存在、无 tests/ 或证据目录。候选 tarball SHA-256 `aa2910e079a86a88a0293a472d32f9d591aeaaf9e1bf24cde13ad593feb3d841`。离线安装该 tarball 与 pi-ui 0.10.2、Pi/TUI 1.8.0 到独立 npm 前缀，用探针 `--prompt-entry "$INSTALL/node_modules/@jackice/pi-prompt/index.ts"` 分别 `--timer on` / `--timer off`，两组各 7 场景退出 0（`pty/timer-packed-on-all` 与 `pty/timer-packed-off-w120`）。未发布。
- 宽度与空闲：同一 1.8.0 安装候选 `--timer on --width <20|40|80|120|200> tools` 均退出 0；20 列按实际空输入行定位 heading，不要求会因窄屏被省略的品牌。`--timer on --idle 60 tools` 退出 0，结束后的秒数与 60 秒后相同；后台重绘请求为零由 fake clock 单测直接统计。额外离线安装同一 tarball 及明确的 Pi/TUI 1.7.0，把 `conversation-timer.py` 和 `-provider.ts` 放进该 npm 前缀的 `tests/pty`，先验证 `pi --version`，再以 Python `runpy.run_path` 调用每个 `CASENAMES` 的 `run_case(case, pi, entry, 120, evidence, 'on', 0)`，七个场景退出 0；见 `pty/timer-packed-pi17`。
- 无 UI：隔离环境通过 `pi -p --no-session -ne -e "$ENTRY" -e tests/pty/conversation-timer-provider.ts --model timer-probe/local --tools bash TIMER_PRINT_PROBE`，夹具 `TIMER_PROBE_CASE=compaction`，stdout 只有 `TIMER_SEED`，一次本地请求，无计时输出。
- Pi 1.8.0 `--mode rpc` 同一隔离提供方收到一条 `prompt` 后：每行 stdout 为有效 JSON，收到成功响应和 `agent_settled`，本地 provider 调用一次，无计时输出。
- 微基准：`node --import tsx tests/pty/conversation-timer-bench.mjs "$BASE_INSTALLED_PACKAGE" "$CANDIDATE_INSTALLED_PACKAGE"` 退出 0；80 列、分组交错、5 次预热、30 组，每组 100 次纯 BandEditor.render。P95 基线/候选关闭/候选开启分别为 0.0032 / 0.0026 / 0.0031 ms，[原始样本](../perf/timer-heading.json)。这是标题渲染的局部采样，不替代 §9 的整栈 P95、RSS、恢复或回滚。
- `shasum -a 256 -c docs/evidence/conversation-ux/review/timer-candidate-SHA256SUMS`：退出 0，70 项。定向评审之外：中文 IME、全栈和发布性能矩阵未验收。请审查活动期时钟语义、老回调与归属、窄屏优先级、可选 elapsed 和无副作用。

## 独立审查

- `TimerSpecReview`：**PASS**，无发现；独立核对秒取整、结算点、20–200 列、60 秒、Pi 双版本和 70 项证据哈希。
- `TimerQualityReview`：**PASS**，无合并前修复项；核对运行和 interval 身份、编辑器所有权、配置、既有 `elapsed`、标题和包装文件。两项均仅覆盖 F1 候选，不视为全栈或发布批准。
