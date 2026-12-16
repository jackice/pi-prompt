import { describe, expect, test } from "vitest";
import { probeAttachmentTerminal, type AttachmentTerminalProbeDeps, type AttachmentTerminalSettings } from "../../src/attachments/terminal.ts";

const settings: AttachmentTerminalSettings = { showImages: true, images: "auto" };
const env: NodeJS.ProcessEnv = { TMUX: "/tmp/tmux-501/default,812,0", TMUX_PANE: "%4", TERM_PROGRAM: "tmux" };
const pane = ["%4", "$0", "@2", "1", "0", "1", "1", "0", "/tmp/tmux-501/default", "812", "1000"];
const client = ["/dev/ttys007", "813", "1200", "$0", "@2", "xterm-ghostty", "0", "9", "18"];

const ghosttyProcesses: Record<string, string> = {
  "813": "813 814 ttys007 tmux /opt/homebrew/bin/tmux",
  "814": "814 815 ttys007 sesh sesh",
  "815": "815 816 ttys007 zsh -/bin/zsh",
  "816": "816 817 ttys007 login /usr/bin/login",
  "817": "817 1 ?? ghostty /Applications/Ghostty.app/Contents/MacOS/ghostty",
};
type Fixture = { pane?: string[]; clients?: string[][]; passthrough?: string; inherited?: boolean; outer?: string; failure?: string; processes?: Record<string, string> };
function fixture(options: Fixture = {}) {
  const calls: Array<{ file: string; args: readonly string[]; timeout: number; env: NodeJS.ProcessEnv }> = [];
  const exec: NonNullable<AttachmentTerminalProbeDeps["exec"]> = async (file, args, query) => {
    calls.push({ file, args, ...query });
    if (args[0] === options.failure || file === options.failure) throw new Error("诊断不可泄露");
    if (file === "/bin/ps") return options.processes?.[args[args.indexOf("-p") + 1]!] ?? "";
    switch (args[0]) {
      case "show-options": return options.inherited && !args.includes("-A") ? "" : options.passthrough ?? "on";
      case "show-environment": return options.outer ?? "TERM_PROGRAM=ghostty";
      case "display-message": return (options.pane ?? pane).join("\t");
      case "list-clients": return (options.clients ?? [client]).map(fields => fields.join("\t")).join("\n");
      default: throw new Error("未知查询");
    }
  };
  return { deps: { env, exec, platform: "darwin" as NodeJS.Platform }, calls };
}
function changed(fields: string[], index: number, value: string): string[] {
  return fields.map((field, position) => position === index ? value : field);
}

async function disabled(options: Fixture, reason: string) {
  const { deps } = fixture(options);
  expect(await probeAttachmentTerminal(settings, deps)).toEqual({ enabled: false, reason, attachment: undefined });
}

describe("附件图形终端探测", () => {
  test.each(["on", "all"])("pane继承全局passthrough=%s时仍能启用", async passthrough => {
    const { deps } = fixture({ passthrough, inherited: true });
    expect((await probeAttachmentTerminal(settings, deps)).enabled).toBe(true);
  });

  test.each(["on", "all"])("单层Ghostty、唯一可见客户端及passthrough=%s才启用", async passthrough => {
    const { deps, calls } = fixture({ passthrough });
    const result = await probeAttachmentTerminal(settings, deps);
    expect(result).toMatchObject({ enabled: true, reason: "enabled", cellSize: { widthPx: 9, heightPx: 18 } });
    expect(result.attachment).toContain("/dev/ttys007");
    expect(result.attachment).toContain("1200");
    expect(calls.every(call => call.file === "tmux" && call.timeout > 0 && call.timeout <= 2000)).toBe(true);
    expect(calls.find(call => call.args[0] === "show-options")?.args).toEqual(["show-options", "-A", "-p", "-v", "-t", "%4", "allow-passthrough"]);
  });

  test.each<AttachmentTerminalSettings>([
    { showImages: false, images: "auto" }, { images: "auto" },
    { showImages: true, images: false }, { showImages: true, images: "kitty" },
    { showImages: true, images: "iterm2" }, { showImages: true },
  ])("非显式showImages=true及images=auto时不执行查询：%j", async value => {
    const { deps, calls } = fixture();
    expect(await probeAttachmentTerminal(value, deps)).toEqual({ enabled: false, reason: "settings-disabled", attachment: undefined });
    expect(calls).toEqual([]);
  });

  test.each(["kitty", "iterm2", "none", "0"])("尊重宿主协议环境覆盖%s", async protocol => {
    const { deps, calls } = fixture();
    expect(await probeAttachmentTerminal(settings, { ...deps, env: { ...env, PI_IMAGE_PROTOCOL: protocol } }))
      .toEqual({ enabled: false, reason: "protocol-override", attachment: undefined });
    expect(calls).toEqual([]);
  });

  test.each<NodeJS.ProcessEnv>([{}, { TERM_PROGRAM: "ghostty" }, { ...env, TMUX: "invalid" }, { ...env, TMUX_PANE: "" }, { ...env, TMUX_PANE: "%4; display-message unsafe" }])(
    "无tmux或身份不可判定时不启动查询：%j", async input => {
      const { deps, calls } = fixture();
      expect((await probeAttachmentTerminal(settings, { ...deps, env: input })).enabled).toBe(false);
      expect(calls).toEqual([]);
    },
  );

  test.each(["off", "0", "", "unknown"])("passthrough=%j均降级", async passthrough => {
    await disabled({ passthrough }, "passthrough-disabled");
  });

  test.each([
    changed(pane, 3, "0"), changed(pane, 6, "0"), changed(changed(pane, 4, "1"), 5, "0"), changed(pane, 7, "1"),
  ].map(fields => [fields]))("隐藏窗口、断连、被zoom遮挡或copy mode降级：%j", async fields => {
    await disabled({ pane: fields }, "hidden-pane");
  });

  test("非活动但未被zoom遮挡的分屏仍可显示", async () => {
    const { deps } = fixture({ pane: changed(pane, 5, "0") });
    expect((await probeAttachmentTerminal(settings, deps)).enabled).toBe(true);
  });

  test.each([[], [client, changed(client, 0, "/dev/ttys008")]].map(clients => [clients]))("缺失或多个client均不能归属图形：%j", async clients => {
    await disabled({ clients }, "ambiguous-client");
  });

  test("pane会话报告多客户端时降级", async () => {
    await disabled({ pane: changed(pane, 6, "2") }, "ambiguous-client");
  });

  test.each([changed(client, 3, "$1"), changed(client, 4, "@3"), changed(client, 6, "1")].map(fields => [fields]))("client上下文不一致或控制模式时降级：%j", async fields => {
    const { deps } = fixture({ clients: [fields] });
    expect((await probeAttachmentTerminal(settings, deps)).enabled).toBe(false);
  });

  test.each(["screen", "screen-256color", "tmux-256color"])("真实client终端%s表示嵌套，即使server环境残留Ghostty也不启用", async term => {
    await disabled({ clients: [changed(client, 5, term)] }, "nested-tmux");
  });

  test.each(["xterm-256color", "xterm-kitty", "", "unknown"])("未知或未经签收的outer终端%s降级", async term => {
    await disabled({ clients: [changed(client, 5, term)] }, "unknown-outer");
  });

  test("真实xterm-256color客户端经同tty祖先链确认Ghostty后启用，不伪造TERM", async () => {
    const input = { ...env, TERM: "tmux-256color" };
    const { deps, calls } = fixture({ clients: [changed(client, 5, "xterm-256color")], processes: ghosttyProcesses });
    const result = await probeAttachmentTerminal(settings, { ...deps, env: input });
    expect(result).toMatchObject({ enabled: true, reason: "enabled", cellSize: { widthPx: 9, heightPx: 18 } });
    expect(result.attachment).toContain("813");
    expect(calls.every(call => call.env === input && call.env.TERM === "tmux-256color")).toBe(true);
  });

  test.each([
    ["非Ghostty进程", "817 1 ?? Terminal /System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal"],
    ["仅伪装参数", "817 1 ?? zsh /Applications/Ghostty.app/Contents/MacOS/ghostty"],
    ["仅伪装进程名", "817 1 ?? ghostty /tmp/ghostty"],
    ["非可执行文件路径", "817 1 ?? ghostty /tmp/Ghostty.app/Contents/MacOS/ghostty --argument"],
  ])("%s不能证明Ghostty来源", async (_name, process) => {
    await disabled({ clients: [changed(client, 5, "xterm-256color")], processes: { ...ghosttyProcesses, "817": process } }, "unknown-outer");
  });

  test.each([
    ["tty切换", "814 815 ttys008 sesh sesh"],
    ["嵌套tmux祖先", "814 815 ttys007 tmux /opt/homebrew/bin/tmux"],
    ["嵌套screen祖先", "814 815 ttys007 screen /usr/bin/screen"],
    ["父进程缺失", "814 999 ttys007 sesh sesh"],
    ["父进程循环", "814 813 ttys007 sesh sesh"],
    ["查询PID不符", "999 815 ttys007 sesh sesh"],
    ["多条进程结果", "814 815 ttys007 sesh sesh\n817 1 ?? ghostty /Applications/Ghostty.app/Contents/MacOS/ghostty"],
  ])("%s时即便上层有Ghostty也拒绝", async (_name, process) => {
    await disabled({ clients: [changed(client, 5, "xterm-256color")], processes: { ...ghosttyProcesses, "814": process } }, "unknown-outer");
  });

  test("client PID必须是拥有该tty的tmux进程", async () => {
    await disabled({ clients: [changed(client, 5, "xterm-256color")], processes: { ...ghosttyProcesses, "813": "813 814 ttys007 zsh /bin/zsh" } }, "unknown-outer");
  });

  test("未知平台不使用未经验证的ps契约", async () => {
    const { deps, calls } = fixture({ clients: [changed(client, 5, "xterm-256color")], processes: ghosttyProcesses });
    expect((await probeAttachmentTerminal(settings, { ...deps, platform: "linux" })).reason).toBe("unknown-outer");
    expect(calls.some(call => call.file === "/bin/ps")).toBe(false);
  });

  test("祖先链深度有界，不能无限沿父进程查询", async () => {
    const processes: Record<string, string> = {};
    for (let pid = 813; pid < 845; pid++) processes[String(pid)] = `${pid} ${pid + 1} ttys007 ${pid === 813 ? "tmux" : "zsh"} /bin/zsh`;
    processes["845"] = ghosttyProcesses["817"]!.replace("817", "845");
    const { deps, calls } = fixture({ clients: [changed(client, 5, "xterm-256color")], processes });
    expect((await probeAttachmentTerminal(settings, deps)).reason).toBe("unknown-outer");
    expect(calls.filter(call => call.file === "/bin/ps")).toHaveLength(16);
  });

  test("祖先查询遵守调用方限时，且不探测其他未知term", async () => {
    const state = fixture({ clients: [changed(client, 5, "xterm-256color")], processes: ghosttyProcesses });
    expect((await probeAttachmentTerminal(settings, { ...state.deps, timeoutMs: 100 })).enabled).toBe(true);
    expect(state.calls.filter(call => call.file === "/bin/ps").every(call => call.timeout > 0 && call.timeout <= 100 && call.env === env)).toBe(true);
    const unknown = fixture({ clients: [changed(client, 5, "unknown")], processes: ghosttyProcesses });
    expect((await probeAttachmentTerminal(settings, unknown.deps)).reason).toBe("unknown-outer");
    expect(unknown.calls.some(call => call.file === "/bin/ps")).toBe(false);
  });

  test("进程查询失败仅安全降级", async () => {
    await disabled({ clients: [changed(client, 5, "xterm-256color")], processes: ghosttyProcesses, failure: "/bin/ps" }, "probe-failed");
  });

  test.each([
    { passthrough: "off" },
    { clients: [changed(client, 5, "xterm-256color"), changed(client, 0, "/dev/ttys008")] },
    { pane: changed(pane, 3, "0") },
    { clients: [changed(client, 5, "tmux-256color")] },
  ])("不安全状态不因Ghostty进程链而放行：%j", async unsafe => {
    const { deps, calls } = fixture({ clients: [changed(client, 5, "xterm-256color")], processes: ghosttyProcesses, ...unsafe });
    expect((await probeAttachmentTerminal(settings, deps)).enabled).toBe(false);
    expect(calls.some(call => call.file === "/bin/ps")).toBe(false);
  });

  test("祖先探测期间client切换或新增客户端不能启用", async () => {
    const state = fixture({ clients: [changed(client, 5, "xterm-256color")], processes: ghosttyProcesses });
    let checked = false;
    const exec: NonNullable<AttachmentTerminalProbeDeps["exec"]> = async (file, args, options) => {
      if (file === "/bin/ps") checked = true;
      if (checked && args[0] === "list-clients") return [client, changed(client, 0, "/dev/ttys008")].map(fields => fields.join("\t")).join("\n");
      return state.deps.exec(file, args, options);
    };
    expect((await probeAttachmentTerminal(settings, { ...state.deps, exec })).enabled).toBe(false);
  });

  test("祖先探测期间passthrough关闭不能启用", async () => {
    const state = fixture({ clients: [changed(client, 5, "xterm-256color")], processes: ghosttyProcesses });
    let checked = false;
    const exec: NonNullable<AttachmentTerminalProbeDeps["exec"]> = async (file, args, options) => {
      if (file === "/bin/ps") checked = true;
      if (checked && args[0] === "show-options") return "off";
      return state.deps.exec(file, args, options);
    };
    expect((await probeAttachmentTerminal(settings, { ...state.deps, exec })).enabled).toBe(false);
  });

  test("祖先探测期间pane隐藏不能启用", async () => {
    const state = fixture({ clients: [changed(client, 5, "xterm-256color")], processes: ghosttyProcesses });
    let checked = false;
    const exec: NonNullable<AttachmentTerminalProbeDeps["exec"]> = async (file, args, options) => {
      if (file === "/bin/ps") checked = true;
      if (checked && args[0] === "display-message") return changed(pane, 3, "0").join("\t");
      return state.deps.exec(file, args, options);
    };
    expect((await probeAttachmentTerminal(settings, { ...state.deps, exec })).enabled).toBe(false);
  });

  test.each(["TERM_PROGRAM=wezterm", "TERM_PROGRAM=unknown", "-TERM_PROGRAM", "TERM_PROGRAM=ghostty\nTERM_PROGRAM=ghostty"])("outer环境不可信：%j", async outer => {
    await disabled({ outer }, "unknown-outer");
  });

  test("直接继承Ghostty标识仍校验真实client，且无需server环境查询", async () => {
    const { deps, calls } = fixture();
    expect((await probeAttachmentTerminal(settings, { ...deps, env: { ...env, TERM_PROGRAM: "ghostty" } })).enabled).toBe(true);
    expect(calls.some(call => call.args[0] === "show-environment")).toBe(false);
  });

  test.each(["show-options", "show-environment", "display-message", "list-clients"])("%s错误或超时只降级，不抛出工具诊断", async failure => {
    await disabled({ failure }, "probe-failed");
  });

  test.each([[], changed(pane, 0, "%5"), changed(pane, 8, "/different/socket"), changed(pane, 9, "999"), changed(pane, 10, "")].map(fields => [fields]))(
    "pane身份缺失或服务器不一致则不可判定：%j", async fields => {
      await disabled({ pane: fields }, "indeterminate");
    },
  );

  test.each([changed(client, 0, ""), changed(client, 1, ""), changed(client, 2, "")].map(fields => [fields]))("client身份epoch缺失不可启用：%j", async fields => {
    await disabled({ clients: [fields] }, "indeterminate");
  });

  test.each(["0", "", "NaN", "Infinity", "-1"])("无有效cell size时不猜测像素值：%j", async width => {
    const { deps } = fixture({ clients: [changed(client, 7, width)] });
    const result = await probeAttachmentTerminal(settings, deps);
    expect(result.enabled).toBe(true);
    expect(result.cellSize).toBeUndefined();
  });

  test("有效小数cell size保留", async () => {
    const { deps } = fixture({ clients: [changed(changed(client, 7, "9.5"), 8, "18.5")] });
    expect((await probeAttachmentTerminal(settings, deps)).cellSize).toEqual({ widthPx: 9.5, heightPx: 18.5 });
  });

  test("客户端重连或server重启必须更换attachment身份", async () => {
    const first = await probeAttachmentTerminal(settings, fixture().deps);
    const reconnected = await probeAttachmentTerminal(settings, fixture({ clients: [changed(client, 2, "1201")] }).deps);
    const restarted = await probeAttachmentTerminal(settings, fixture({ pane: changed(pane, 10, "1001") }).deps);
    expect(reconnected.attachment).not.toBe(first.attachment);
    expect(restarted.attachment).not.toBe(first.attachment);
  });

  test("每次显式调用重新探测，隐藏后不能复用旧结果", async () => {
    const state = fixture();
    expect((await probeAttachmentTerminal(settings, state.deps)).enabled).toBe(true);
    const hidden = fixture({ pane: changed(pane, 3, "0") });
    expect((await probeAttachmentTerminal(settings, hidden.deps)).enabled).toBe(false);
  });

  test("查询未完成时不会同步报告enabled，每条命令使用调用方超时及环境", async () => {
    const { promise, resolve: release } = Promise.withResolvers<string>();
    const state = fixture();
    const exec: NonNullable<AttachmentTerminalProbeDeps["exec"]> = (file, args, options) => args[0] === "show-options"
      ? promise
      : state.deps.exec(file, args, options);
    let settled = false;
    const pending = probeAttachmentTerminal(settings, { ...state.deps, exec, timeoutMs: 42 }).then(result => { settled = true; return result; });
    await Promise.resolve();
    expect(settled).toBe(false);
    release("on");
    expect((await pending).enabled).toBe(true);
    expect(state.calls.every(call => call.timeout === 42 && call.env === env)).toBe(true);
  });
});
