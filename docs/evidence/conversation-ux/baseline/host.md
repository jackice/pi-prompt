# H0-00：宿主与包基线

| 输入 | 实测 |
|---|---|
| 本机 | macOS arm64，Node 25.9.0，npm 11.15.0，tmux 3.8，生产 `pi --version` 为 1.8.0 |
| 隔离 Pi | 1.7.0、1.8.0，`$HOME/.local/share/pi-h0/pi-<version>/node_modules/.bin/pi`；实机门禁主目标为 1.8.0 |
| 隔离依赖锁 SHA-256 | 1.7.0：`72916ba440c11572a528bfb2cc09797e3be5e4015859fac907c07d04c71162b8`；1.8.0：`8f061c0a3326133b262d6a37bc8fe0822db0d824fbe323977e2948dd3cbc90a9` |
| 工作区 pi-prompt | 0.3.1；没有跟踪的依赖锁；`npm ls` 显示开发清单锁定的 Pi/TUI 1.7.0 与工作树实际解析的全局 1.8.0 不一致。未更改依赖清单或覆盖布局候选证据。|
| 工作区 pi-tool-ui | 1.2.8 → pi-ui 0.10.2；Pi/TUI 1.7.0；已跟踪 `package-lock.json` SHA-256 `5d7f831cc61d3f13db4a7bb0f2621a0649d67f86ba584ac87db1e9761013e30e` |
| 工作区 pi-ui | 0.10.2；`pnpm-lock.yaml` SHA-256 `c90c34c6e99ba5e07985cbbcb16d10472c1a276a5528c6be55ba54075f9074f0` |
| 生产 | `~/.pi/agent/npm` 中 pi-prompt 0.3.1、pi-tool-ui 1.2.8 与 pi-ui 0.10.2；pi-tool-ui 实际解析同目录下的 `@jackice/pi-ui/dist/index.js`，非工作树包。安装锁 SHA-256 `21887cb5ec8c47aa38b43b908820a08f35c033fba2327f5d4d47517a536d04ec` |

生产安装锁完整性（SHA-512 SRI）：

- `@jackice/pi-prompt@0.3.1`：`sha512-cgKVaJTKKSGDN+3zShYBBNWjyErS3/+eAV0qDWms7wFfVLXjnBGV1jduQkdOnQYsVx8zjW4SZ2vc43liKFDDtg==`
- `@jackice/pi-tool-ui@1.2.8`：`sha512-iF7gU4oOKrOG6AdCXalYcxAyCil1C4GR76Uqm0wau/jSOIdJW1rbc67gvyvc4hbTy/po7LbSBcBB7lszaX2CrQ==`
- `@jackice/pi-ui@0.10.2`：`sha512-4zDlnBdW8zQtTTmlqFVdjdK5bendPv55cTIlyTue0Pp0Wy9fApmh90gBF/UxHokroqOV8if75AvwwnGTpXvL8w==`

| 本地仓库 | HEAD | HEAD tree | 初始工作区 |
|---|---|---|---|
| pi-prompt | `15c8ed3f6cfaec0f01ed7316de80549b4f30ea9e` | `c04c488f4ddfe79ba70a18c0fd9f21ecdda0a3a7` | 未跟踪 Plan A 候选证据 |
| pi-tool-ui | `1c8c6c18e925b82350942905e9987541f8a64f76` | `30109e96cd6c9c883a2ef27c0a35bfae2566cab4` | 干净 |
| pi-ui | `08ea3cd17085407e7005ce37024c859fb9beea41` | `cd981bd404b37c96847e386985dcc8c9eff11c6c` | 干净 |
| pi-approval-gate | `56706a006b6d8a668409aa7010997f5d9e64f9eb` | `b93dc2690c336d94b38318ed86c7866742651996` | 未跟踪 Plan A 候选证据 |
| pi-session-todo | `9989b434dd1be83a472e91342c12042f215a3b05` | `7c5da521b25560e5960c3cd45f264e523e336975` | 未跟踪 Plan A 候选证据 |
| pi-subagents | `d992029c5186d66f12b8f0a30927952192620792` | `bbf38bc6988b88a26ad6c20af275376d4798b30a` | 已修改，另有 Plan A 证据与 PTY 脚本 |
| pi-ask | `bc7c4358f4e352813d12948518da4ba0724eadb6` | `309e295adb7cc87f0e0dabe8f46c3e59695e9859` | 已修改，另有 Plan A 证据、PTY 脚本和原有媒体证据 |
| pi-lsp | `0bb15749335ea1f855df8136296c499ab3476173` | `32cb7011bd41dec883b08dfc7fdd5af91f028bab` | 未跟踪 Plan A 候选证据与 PTY 夹具；工作区 pi-ui 与 manifest 不匹配 |
| pi-dap | `8cc664e7b75369b5f1a3dd7bad3133703bfcd857` | `b273b8e1d596c93364a888f3f23953db5396da53` | 未跟踪 Plan A 候选证据与 PTY 夹具；工作区 pi-ui 为额外安装 |
| pi-message-metrics | 无 | 无 | 初始无本地仓库；用户新建 `git@github.com:jackice/pi-message-metrics-.git`，GitHub 返回 `isEmpty: true`、`viewerPermission: ADMIN` |

`pi-prompt` 源码 Git blob：`src/integration/pi.ts` `4ce0d1b9440e23e9fe76a276d16be488e0f8f69a`；`src/composer/native-editor.ts` `644920da3abe0f56decb737c14c959ae80ad61c5`。实际 Pi 1.8.0 安装包 SHA-256：

- `dist/core/extensions/types.d.ts`：`908b62844bfbd85d7426d8db5880c69374b42d8bd5e6ab81266a97db9acca4d4`
- `dist/core/model-registry.js`：`588fa2d8df563fe0f41c99e54ecad1473cd325937b208cc1c3e103a8a032d0a1`
- `dist/core/agent-session.js`：`6ded6b225eaf0d9e4c33b8df2e7828f62cee45e13f6dee2ea370ef77fee64584`
- `dist/core/session-manager.js`：`df73493eb63a0309db2bb1a080c5e8ccd6ab1196db787de058bc9bf2c575cef8`

## 门禁与限制

- 局部基线：`cd pi-prompt && npm run typecheck && npm test -- tests/unit/extension.test.ts tests/unit/frame.test.ts tests/unit/band-editor.test.ts tests/unit/config.test.ts`：退出 0，4 文件、68 测试通过。
- `npm view` 对 pi-prompt 0.3.1、pi-tool-ui 1.2.8、pi-ui 0.10.2 均返回公开版本，`dist.integrity` 分别与上述生产安装锁一致。不改变 Plan A 的 `BLOCKED` 评审状态。
- `git -C pi-prompt archive --format=tar HEAD` 导出干净基线后执行 `npm pack --json`：退出 0，24 文件，tarball SHA-256 `f211cb185b09ca44bf4fca1e9b4bc34905b6245a52e3bb9f3bfb91ed32b659eb`，SHA-512 SRI 与已安装和 registry 的 0.3.1 完全一致。
- F2 命名：`npm view @jackice/pi-message-metrics version --fetch-retries=0` 返回 E404，公开查询未找到；`npm whoami` 返回 `jackice`，`npm org ls jackice` 返回 E403，不能据此宣称具有发包权限。未发布。
- F4 暂停：`pi-tool-ui/docs/evidence/ecosystem-layout/layout-ready.json` SHA-256 `22abfa875afa234afc4196a52185bed507d59c506b7efd58340f206c3c29dce1`，`status` 与 `A-LAYOUT-READY` 都为 `BLOCKED`，独立规格评审为 `FAIL`。已安装的 1.2.8 不是有效布局交接。正式 H0-F4 未执行，未改 pi-tool-ui / pi-ui。
