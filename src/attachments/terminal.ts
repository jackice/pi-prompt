import { execFile } from "node:child_process";

export interface AttachmentTerminalSettings {
  showImages?: boolean;
  images?: "auto" | "kitty" | "iterm2" | false;
}

export interface AttachmentTerminalState {
  enabled: boolean;
  reason: string;
  attachment: string | undefined;
  cellSize?: { widthPx: number; heightPx: number };
}

export interface AttachmentTerminalProbeDeps {
  env?: NodeJS.ProcessEnv;
  exec?: (file: string, args: readonly string[], options: { timeout: number; env: NodeJS.ProcessEnv }) => Promise<string>;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
}

const PANE_FORMAT = "#{pane_id}\t#{session_id}\t#{window_id}\t#{window_active}\t#{window_zoomed_flag}\t#{pane_active}\t#{session_attached}\t#{pane_in_mode}\t#{socket_path}\t#{pid}\t#{start_time}";
const CLIENT_FORMAT = "#{client_tty}\t#{client_pid}\t#{client_created}\t#{session_id}\t#{window_id}\t#{client_termname}\t#{client_control_mode}\t#{client_cell_width}\t#{client_cell_height}";

function unavailable(reason: string): AttachmentTerminalState {
  return { enabled: false, reason, attachment: undefined };
}

const execute: NonNullable<AttachmentTerminalProbeDeps["exec"]> = (file, args, options) => {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  execFile(file, args, {
    ...options, encoding: "utf8", shell: false, windowsHide: true, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
  }, (error, stdout) => {
    if (error) reject(error);
    else resolve(stdout);
  });
  return promise;
};

/** Darwin ps 的 ucomm 来自内核，不读取可伪装的 argv 或继承环境。
 * client 必须是该 tty 的 tmux；到 Ghostty 前每个祖先仍须持有同一 tty。
 * 这样不会穿过嵌套 tmux server / SSH / 另一终端，再误认更远的 Ghostty。
 */
async function hasGhosttyClientAncestor(
  clientPid: string,
  tty: string,
  exec: NonNullable<AttachmentTerminalProbeDeps["exec"]>,
  options: { timeout: number; env: NodeJS.ProcessEnv },
): Promise<boolean> {
  if (!/^\/dev\/ttys[0-9A-Za-z]+$/.test(tty)) return false;
  const expectedTty = tty.slice("/dev/".length);
  const seen = new Set<string>();
  const deadline = performance.now() + options.timeout;
  let pid = clientPid;
  for (let depth = 0; depth < 16 && pid !== "1" && !seen.has(pid); depth++) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) return false;
    seen.add(pid);
    const output = await exec("/bin/ps", ["-ww", "-p", pid, "-o", "pid=,ppid=,tty=,ucomm=,comm="], { ...options, timeout: remaining });
    const row = output.trim();
    const fields = row.match(/^([1-9]\d*) +([1-9]\d*) +(\S+) +(\S+) +([^\x00-\x1f\x7f]+)$/);
    if (!fields || fields[1] !== pid) return false;
    const [, , parent, processTty, name, executable] = fields;
    if (depth > 0 && name === "ghostty") {
      return processTty === "??" && /^\/[^\x00-\x1f\x7f]*\/Ghostty\.app\/Contents\/MacOS\/ghostty$/.test(executable!);
    }
    if (processTty !== expectedTty || (depth === 0 ? name !== "tmux" : /^(?:tmux|screen)$/i.test(name!))) return false;
    pid = parent!;
  }
  return false;
}

/** 仅由异步生命周期显式调用；不缓存、不轮询，render不得等待或发起探测。 */
export async function probeAttachmentTerminal(
  settings: AttachmentTerminalSettings,
  deps: AttachmentTerminalProbeDeps = {},
): Promise<AttachmentTerminalState> {
  if (settings.showImages !== true || settings.images !== "auto") return unavailable("settings-disabled");
  const env = deps.env ?? process.env;
  if (env.PI_IMAGE_PROTOCOL !== undefined) return unavailable("protocol-override");
  const tmux = env.TMUX?.match(/^([^\x00-\x1f\x7f]+),([1-9]\d*),(\d+)$/);
  const target = env.TMUX_PANE;
  if (!tmux || !target || !/^%\d+$/.test(target)) return unavailable("no-tmux");
  const program = env.TERM_PROGRAM?.toLowerCase();
  if (program !== "tmux" && program !== "ghostty") return unavailable("unknown-outer");
  const timeout = Number.isFinite(deps.timeoutMs) ? Math.max(1, Math.min(2000, deps.timeoutMs!)) : 2000;
  const exec = deps.exec ?? execute;
  const options = { timeout, env };
  try {
    // -A读取继承值，同时保留pane显式覆盖；仅-p在pane未覆盖时会返回空值。
    const passthrough = (await exec("tmux", ["show-options", "-A", "-p", "-v", "-t", target, "allow-passthrough"], options)).trim();
    if (passthrough !== "on" && passthrough !== "all") return unavailable("passthrough-disabled");
    if (program === "tmux") {
      const outer = (await exec("tmux", ["show-environment", "-g", "TERM_PROGRAM"], options)).replace(/\r?\n$/, "");
      if (!/^TERM_PROGRAM=ghostty$/i.test(outer)) return unavailable("unknown-outer");
    }
    const paneOutput = (await exec("tmux", ["display-message", "-p", "-t", target, PANE_FORMAT], options)).replace(/\r?\n$/, "");
    const pane = paneOutput.split("\t");
    const [paneId, session, window, active, zoomed, paneActive, attached, inMode, socket, serverPid, serverEpoch] = pane;
    if (pane.length !== 11 || pane.some(value => /[\x00-\x1f\x7f]/.test(value)) ||
        paneId !== target || !/^\$\d+$/.test(session ?? "") || !/^@\d+$/.test(window ?? "") ||
        socket !== tmux[1] || serverPid !== tmux[2] || !/^[1-9]\d*$/.test(serverEpoch ?? "") ||
        ![active, zoomed, paneActive].every(flag => flag === "0" || flag === "1") || !/^\d+$/.test(attached ?? "") || !/^\d+$/.test(inMode ?? "")) {
      return unavailable("indeterminate");
    }
    if (Number(attached) > 1) return unavailable("ambiguous-client");
    if (active !== "1" || attached !== "1" || (zoomed === "1" && paneActive !== "1") || inMode !== "0") return unavailable("hidden-pane");
    const clientsOutput = (await exec("tmux", ["list-clients", "-F", CLIENT_FORMAT], options)).replace(/\r?\n$/, "");
    const clients = clientsOutput.split("\n");
    // 不选择focused或首个client：多个client即无法唯一归属，包括其他session的client。
    if (clients.length !== 1 || clients[0] === "") return unavailable("ambiguous-client");
    const fields = clients[0]!.split("\t");
    const [tty, clientPid, clientEpoch, clientSession, clientWindow, term, control, cellWidth, cellHeight] = fields;
    if (fields.length !== 9 || fields.some(value => /[\x00-\x1f\x7f]/.test(value)) ||
        !tty?.startsWith("/dev/") || !/^[1-9]\d*$/.test(clientPid ?? "") || !/^[1-9]\d*$/.test(clientEpoch ?? "") ||
        (control !== "0" && control !== "1")) return unavailable("indeterminate");
    if (clientSession !== session || clientWindow !== window || control !== "0") return unavailable("hidden-pane");
    // server继承的TERM_PROGRAM可能过期；必须同时验证真实client，拒绝screen/tmux嵌套。
    if (/^(?:screen|tmux)(?:-|$)/i.test(term ?? "")) return unavailable("nested-tmux");
    if (term !== "xterm-ghostty") {
      // 部分真实 Ghostty 会话公开的 termname 是 xterm-256color；只为本机
      // 已验证的 Darwin 进程契约补证，不把 server TERM_PROGRAM 当真实 client。
      if (term !== "xterm-256color" || (deps.platform ?? process.platform) !== "darwin" ||
          !await hasGhosttyClientAncestor(clientPid!, tty!, exec, options)) return unavailable("unknown-outer");
      // 祖先查询跨多个进程；期间任何可见性、client或passthrough变化都降级。
      const currentPane = (await exec("tmux", ["display-message", "-p", "-t", target, PANE_FORMAT], options)).replace(/\r?\n$/, "");
      const currentClients = (await exec("tmux", ["list-clients", "-F", CLIENT_FORMAT], options)).replace(/\r?\n$/, "");
      const currentPassthrough = (await exec("tmux", ["show-options", "-A", "-p", "-v", "-t", target, "allow-passthrough"], options)).trim();
      if (currentPane !== paneOutput || currentClients !== clientsOutput || currentPassthrough !== passthrough) return unavailable("indeterminate");
    }
    const widthPx = Number(cellWidth);
    const heightPx = Number(cellHeight);
    const result: AttachmentTerminalState = {
      enabled: true,
      reason: "enabled",
      attachment: JSON.stringify([socket, serverPid, serverEpoch, paneId, tty, clientPid, clientEpoch]),
    };
    if (Number.isFinite(widthPx) && widthPx > 0 && Number.isFinite(heightPx) && heightPx > 0) result.cellSize = { widthPx, heightPx };
    return result;
  } catch {
    // 缺少tmux、命令失败或超时均降级；不透传可能包含终端路径的工具诊断。
    return unavailable("probe-failed");
  }
}
