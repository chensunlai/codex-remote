import { createHash, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isNativeAbsolutePath } from "./native-path.js";
import { compareVersion, OfficialExtensionStore, type OfficialExtensionPackage } from "./official-extension-store.js";
import { localCodexVersion } from "./vscode-extension-version.js";
import { resolveExtensionHostDirectory, resolveNodeExecutable } from "./node-runtime.js";
import { superviseWindowsHost, type HostSupervisor } from "./windows-host-supervisor.js";
import { codexCommand } from "./codex-command.js";
import { extensionTools, type ExtensionToolId } from "./extension-tools.js";
import { ExtensionPort } from "./extension-port.js";

/** Antigravity uses SSH markers to select the same file-backed auth store as VS Code Remote SSH. */
export function antigravityCommandEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...base,
    SSH_CONNECTION: base.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 22",
    SSH_CLIENT: base.SSH_CLIENT || "127.0.0.1 0 22",
    XDG_SESSION_TYPE: base.XDG_SESSION_TYPE || "tty",
  };
}

export interface ExtensionViewFrame {
  viewId: string;
  epoch: string;
  sequence: number;
  type: "html" | "message" | "host-request" | "status" | "surface";
  surfaceId?: string;
  payload: unknown;
}
export interface ExtensionSurface {
  id: string;
  title: string;
  kind: "panel" | "diff";
  html?: string;
  diff?: { originalUri: string; modifiedUri: string; originalText: string; modifiedText: string };
  actions?: Array<"accept" | "reject">;
  pending?: boolean;
}
interface SavedFrame { frame: ExtensionViewFrame; bytes: number }
interface NativeRequest { id: string; method: string; params: unknown; surfaceId: string }
interface ExtensionView {
  viewId: string;
  epoch: string;
  rendererId: string;
  attached: boolean;
  workspace: string;
  version: string;
  packageSha256: string;
  origin: string;
  html: string;
  surfaces: Map<string, ExtensionSurface>;
  sequence: number;
  dropped: number;
  frames: SavedFrame[];
  bytes: number;
  child: ChildProcess;
  supervisor?: HostSupervisor;
  port?: ExtensionPort;
  started: Promise<void>;
  deliveries: Map<string, string>;
  pending: Map<string, NativeRequest>;
  processes: Map<number, string | null>;
  stopping: boolean;
  stopped?: Promise<void>;
}
// Replay storage is independent of the fragmented WebSocket message limit.
const maxFramesBytes = 48 * 1024 * 1024;
const maxMessageBytes = 512 * 1024 * 1024;

/** Keeps the official extension alive independently of Gateway/mobile sockets. */
export class OfficialExtensionService {
  readonly store: OfficialExtensionStore;
  private readonly views = new Map<string, ExtensionView>();
  private closed = false;
  private changing = false;
  private transition: Promise<void> = Promise.resolve();
  private followTimer: NodeJS.Timeout | undefined;
  private followChecking = false;
  private followError: string | undefined;
  private followCandidate: string | undefined;
  private followGeneration = 0;

  startVersionFollower(): void {
    this.transition = this.transition.then(async () => {
      try { await stat(join(this.directory, "follow-vscode")); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.followError = String(error);
        return;
      }
      if (!this.closed) this.scheduleFollower(true);
    });
  }

  private scheduleFollower(enabled: boolean): void {
    clearInterval(this.followTimer);
    this.followTimer = undefined;
    this.followError = undefined;
    this.followCandidate = undefined;
    this.followGeneration++;
    if (enabled) {
      this.followTimer = setInterval(() => void this.checkLocalVersion(), 300_000).unref();
      void this.checkLocalVersion();
    }
  }

  private async checkLocalVersion(): Promise<void> {
    if (this.followChecking) return;
    this.followChecking = true;
    const generation = this.followGeneration;
    try {
      const version = await localCodexVersion();
      if (!version) throw new Error("未找到此服务器用户安装的 VS Code Codex 插件");
      const { active, candidate, operation } = await this.store.status();
      if (generation !== this.followGeneration || operation?.state === "running") return;
      this.followError = undefined;
      if (active && compareVersion(version, active.version) <= 0) return;
      if (candidate?.version !== version) {
        await this.store.update(version);
        await this.store.waitForUpdate();
      }
      if (generation === this.followGeneration) await this.request("extension.follow.apply", { version, generation });
    } catch (error) {
      if (generation === this.followGeneration) this.followError = error instanceof Error ? error.message : String(error);
    } finally { this.followChecking = false; }
  }

  constructor(
    private readonly directory: string,
    private readonly executable: string,
    private readonly emit: (frame: ExtensionViewFrame) => void,
    store?: OfficialExtensionStore,
    private readonly toolId: ExtensionToolId = "codex",
    private readonly emitPort?: (packet: unknown) => Promise<void>,
  ) { this.store = store ?? new OfficialExtensionStore(join(directory, "packages"), { toolId }); }

  portPacket(params: Record<string, unknown>): void {
    const view = this.views.get(String(params.viewId));
    if (!view?.port || !view.attached || view.stopping || view.epoch !== params.epoch ||
        view.rendererId !== params.rendererId || typeof params.id !== "string") return;
    const { viewId, epoch, rendererId } = view;
    view.port.receive(params.id, params.action, params.data, async data => {
      await this.emitPort?.({ viewId, epoch, rendererId, id: params.id, action: data ? "data" : "close", data });
    });
  }

  async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (["extension.view.attach", "extension.view.close", "extension.view.restart", "extension.apply", "extension.follow", "extension.follow.apply"].includes(method)) {
      const operation = this.transition.then(() => this.handleRequest(method, params));
      this.transition = operation.then(() => {}, () => {});
      return operation;
    }
    return this.handleRequest(method, params);
  }

  private async handleRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.closed) throw new Error("官方扩展宿主已关闭");
    switch (method) {
      case "extension.status": return this.status();
      case "extension.follow": {
        if (this.toolId !== "codex" || typeof params.enabled !== "boolean") throw new Error("无效的版本跟随设置");
        const marker = join(this.directory, "follow-vscode");
        if (params.enabled) {
          await mkdir(this.directory, { recursive: true, mode: 0o700 });
          await writeFile(marker, "", { mode: 0o600 });
        } else await rm(marker, { force: true });
        this.scheduleFollower(params.enabled);
        return this.status();
      }
      case "extension.follow.apply": {
        if (!this.followTimer || this.followGeneration !== params.generation) return;
        const candidate = (await this.store.status()).candidate;
        if (!candidate || candidate.version !== params.version) return;
        if (this.views.size) {
          if (this.followCandidate !== candidate.version) {
            this.followCandidate = candidate.version;
            for (const view of this.views.values()) this.frame(view, "status", { state: "update-ready", version: candidate.version });
          }
          return;
        }
        return this.handleRequest("extension.apply", { confirmed: false, expectedVersion: candidate.version });
      }
      case "extension.update": await this.store.update(); return this.status();
      case "extension.apply": {
        const state = await this.store.status();
        if (params.expectedVersion && params.expectedVersion !== state.candidate?.version) throw new Error("待更新版本已变化，请重新检查");
        if (!state.candidate) return { confirmationRequired: false, ...await this.status() };
        if (this.views.size && params.confirmed !== true) return { confirmationRequired: true, ...await this.status() };
        this.changing = true;
        try {
          // Exercise only the published activation/provider lifecycle before
          // replacing the current package or stopping any live conversation.
          await mkdir(this.directory, { recursive: true, mode: 0o700 });
          if (this.toolId === "antigravity") {
            // Activating a throwaway Google host would download agy and start a hub
            // in the package directory. Check its public sidebar contribution instead.
            const contributions = state.candidate.manifest.contributes as { views?: Record<string, { type: string; id: string }[]> } | undefined;
            if (!Object.values(contributions?.views ?? {}).flat().some(item =>
              item.type === "webview" && item.id === extensionTools.antigravity.sidebarViewId)) {
              throw new Error("Antigravity 插件未声明官方侧边栏入口");
            }
          } else {
            const probe = await this.open("verify-" + randomUUID(), "verification", this.directory, state.candidate);
            try { await probe.started; } finally { await this.stop(probe); }
          }
          await this.store.activate(state.candidate.sha256);
          this.followCandidate = undefined;
          await this.stopAll("正在应用官方前端更新");
          return { confirmationRequired: false, ...await this.status() };
        } finally { this.changing = false; }
      }
      case "extension.resource": return this.store.resource(text(params.version, "version"), text(params.path, "path"), {
        ...(params.acceptEncoding === "gzip" ? { acceptEncoding: "gzip" } : {}),
        ...(params.packageSha256 === undefined ? {} : { packageSha256: text(params.packageSha256, "packageSha256") }),
      });
      case "extension.view.attach": return this.attach(params);
      case "extension.view.close":
      case "extension.view.restart": {
        const view = this.views.get(text(params.viewId, "viewId"));
        if (!view) return { stopped: true };
        if (params.epoch !== undefined && text(params.epoch, "epoch") !== view.epoch) {
          return { stopped: false, epoch: view.epoch };
        }
        // A window belongs to Agent, not to its current (or evicted) renderer.
        // Replacement hosts are started only by a subsequent explicit attach.
        view.attached = false;
        await this.stop(view);
        return { stopped: true, epoch: view.epoch };
      }
      case "extension.view.detach": {
        const view = this.owned(params);
        view.port?.clear();
        view.attached = false;
        await this.send(view, { type: "visibility", visible: false });
        return {};
      }
      case "extension.view.send": {
        const view = this.owned(params);
        if (params.epoch !== view.epoch) throw new Error("页面宿主已更新，请重新连接");
        const id = text(params.messageId, "messageId");
        const surfaceId = this.surface(view, params.surfaceId);
        const serialized = JSON.stringify(params.payload);
        if (serialized === undefined || Buffer.byteLength(serialized) > maxMessageBytes) throw new Error("页面消息过大或无效");
        const digest = createHash("sha256").update(surfaceId).update("\0").update(serialized).digest("hex");
        const previous = view.deliveries.get(id);
        if (previous !== undefined) {
          if (previous !== digest) throw new Error("重复消息的内容不同");
          return { accepted: true };
        }
        await this.send(view, { type: "message", surfaceId, payload: params.payload });
        view.deliveries.set(id, digest);
        while (view.deliveries.size > 1024) view.deliveries.delete(view.deliveries.keys().next().value!);
        return { accepted: true };
      }
      case "extension.view.surface.close": {
        const view = this.owned(params);
        const surfaceId = text(params.surfaceId, "surfaceId");
        if (surfaceId === "main") throw new Error("主聊天页面不能作为面板关闭");
        if (!view.surfaces.has(surfaceId)) return {};
        await this.send(view, { type: "close-surface", surfaceId });
        return {};
      }
      case "extension.view.surface.action": {
        const view = this.owned(params);
        if (params.epoch !== view.epoch) throw new Error("页面宿主已更新，请重新连接");
        const surfaceId = this.surface(view, params.surfaceId);
        const surface = view.surfaces.get(surfaceId);
        const action = params.action;
        if ((action !== "accept" && action !== "reject") || surface?.kind !== "diff"
          || surface.pending || !surface.actions?.includes(action)) throw new Error("此比较窗口当前不支持该操作");
        await this.send(view, { type: "surface-action", surfaceId, action });
        return {};
      }
      case "extension.view.ack": {
        const view = this.owned(params);
        const sequence = counter(params.sequence);
        if (sequence > view.sequence) throw new Error("无效的页面确认位置");
        while (view.frames[0] && view.frames[0].frame.sequence <= sequence) {
          const frame = view.frames.shift()!;
          view.bytes -= frame.bytes;
          view.dropped = frame.frame.sequence;
        }
        return {};
      }
      case "extension.view.respond": {
        const view = this.owned(params);
        const id = text(params.id, "id");
        if (!view.pending.has(id)) return {};
        view.pending.delete(id);
        await this.send(view, { type: "host-response", id, result: params.result, error: params.error });
        return {};
      }
      case "extension.view.visibility": {
        const view = this.owned(params);
        await this.send(view, { type: "visibility", visible: params.visible === true });
        return {};
      }
      default: throw new Error(`不支持的扩展宿主方法: ${method}`);
    }
  }

  async status() {
    const state = await this.store.status();
    return {
      toolId: this.toolId,
      version: state.active?.version ?? null,
      stagedVersion: state.candidate?.version ?? null,
      updating: state.operation?.state === "running",
      progress: state.operation,
      ...(state.operation?.error ? { error: state.operation.error } : {}),
      hosts: this.views.size,
      ...(this.toolId === "codex" ? { followVSCode: Boolean(this.followTimer), followError: this.followError,
        followCandidate: this.followCandidate === state.candidate?.version ? this.followCandidate : undefined } : {}),
    };
  }

  runtimeStatus(): Array<{ channelId: string; version: string | null; active: boolean; pendingRequests: number }> {
    return [...this.views.values()].flatMap(view => [...view.processes.entries()].map(([pid, version]) => ({
      channelId: view.viewId + ":" + pid, version,
      // We don't inspect private plugin state to guess whether a process is idle.
      active: true, pendingRequests: 0,
    })));
  }

  async restart(): Promise<void> {
    const operation = this.transition.then(async () => {
      if (this.closed) return;
      if (this.changing) throw new Error("官方扩展宿主正在更新");
      this.changing = true;
      try { await this.stopAll("Codex 已重启，请重新连接"); } finally { this.changing = false; }
    });
    this.transition = operation.then(() => {}, () => {});
    await operation;
  }

  disconnected(): void {
    // The extension and app-server belong to Agent, never to this connection.
    for (const view of this.views.values()) {
      view.port?.clear();
      view.attached = false;
      void this.send(view, { type: "visibility", visible: false }).catch(() => {});
    }
  }

  close(): void {
    this.closed = true;
    this.scheduleFollower(false);
    void this.stopAll("Agent 已停止");
  }

  private async attach(params: Record<string, unknown>): Promise<unknown> {
    if (this.changing) throw new Error("官方扩展宿主正在更新，请稍后连接");
    const viewId = text(params.viewId, "viewId");
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(viewId)) throw new Error("无效的页面 ID");
    const rendererId = text(params.rendererId, "rendererId");
    const workspace = text(params.workspace, "workspace");
    if (!isNativeAbsolutePath(workspace)) throw new Error("工作目录必须是绝对路径");
    if (!(await stat(workspace)).isDirectory()) throw new Error("工作目录不存在");
    const canonicalWorkspace = await realpath(workspace);
    let view = this.views.get(viewId);
    if (view?.stopping) { await this.stop(view); view = this.views.get(viewId); }
    if (!view) {
      const extension = await this.store.active();
      if (!extension) throw new Error("尚未安装官方前端，请点击检查并更新前端");
      view = await this.open(viewId, rendererId, canonicalWorkspace, extension);
    }
    if (view.workspace !== canonicalWorkspace) throw new Error("页面的工作目录发生变化，请重新打开");
    const sameRenderer = view.rendererId === rendererId;
    const after = counter(params.after ?? 0);
    const resume = sameRenderer && params.epoch === view.epoch && after >= view.dropped && after <= view.sequence;
    if (!sameRenderer && view.rendererId) {
      for (const id of view.pending.keys()) {
        await this.send(view, { type: "host-response", id, error: "页面已重建，原生操作已取消" });
      }
      view.pending.clear();
      view.deliveries.clear();
    }
    view.port?.clear();
    view.rendererId = rendererId;
    view.attached = true;
    // Google downloads agy during activation. Don't block the Gateway handshake on it.
    if (!view.port) {
      try { await view.started; }
      catch (error) { await this.stop(view); throw error; }
    }
    // agy's iframe bootstrap is single-use. A fresh WebView must be resolved by
    // the official provider, while reconnecting the same renderer keeps its DOM.
    if (view.port && view.html && (!sameRenderer || !resume)) {
      view.html = "";
      await this.send(view, { type: "resolve-view" });
    }
    await this.send(view, { type: "visibility", visible: true });
    return {
      toolId: this.toolId,
      viewId, epoch: view.epoch, sequence: view.sequence, version: view.version, packageSha256: view.packageSha256, origin: view.origin, html: view.html,
      ...(view.port ? { forwardAuthority: view.port.authority } : {}),
      frames: resume ? view.frames.filter(({ frame }) => {
        if (frame.sequence <= after || frame.type === "html") return false;
        // The snapshot owns current panel titles/HTML. Only closes are needed
        // to dismiss panels retained by an existing renderer while disconnected.
        if (frame.type === "surface") return (frame.payload as { action?: string })?.action === "close";
        if (frame.type === "host-request" && !view.pending.has((frame.payload as NativeRequest).id)) return false;
        // A closed panel has no recipient for old dialogs or replies.
        return !frame.surfaceId || frame.surfaceId === "main" || view.surfaces.has(frame.surfaceId);
      }).map(item => item.frame) : [],
      surfaces: [...view.surfaces.values()].map(surface => ({ ...surface })),
      pendingHostRequests: [...view.pending.values()],
      resyncRequired: sameRenderer && !!params.epoch && !resume,
    };
  }

  private async open(viewId: string, rendererId: string, workspace: string, extension: OfficialExtensionPackage): Promise<ExtensionView> {
    const openedAt = performance.now();
    const timing = (phase: string, startedAt = openedAt): void => {
      process.stderr.write(`[extension-host] ${JSON.stringify({ viewId, phase, elapsedMs: Math.round(performance.now() - startedAt) })}\n`);
    };
    const [node, hostDirectory] = await Promise.all([resolveNodeExecutable(), resolveExtensionHostDirectory()]);
    timing("runtime-ready");
    const stateDirectory = join(this.directory, "state", viewId);
    await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
    if (this.closed) throw new Error("官方扩展宿主已关闭");
    const port = this.toolId === "antigravity" ? new ExtensionPort() : undefined;
    const origin = port ? "http://127.0.0.1:" + port.authority.split(":")[1] : "https://v" + viewId.slice(0, 40) + ".codex-remote.invalid";
    const command = this.toolId === "codex" ? codexCommand(this.executable) : { env: this.toolId === "antigravity" ? antigravityCommandEnv() : process.env };
    const child = spawn(node, [join(hostDirectory, "runtime.cjs")], {
      cwd: workspace, stdio: ["ignore", "pipe", "pipe", "ipc"], env: command.env,
      detached: process.platform !== "win32", windowsHide: true,
    });
    const spawnedAt = performance.now();
    let mainHtmlReady = false;
    let resolveStart!: () => void, rejectStart!: (error: Error) => void;
    const started = new Promise<void>((resolve, reject) => { resolveStart = resolve; rejectStart = reject; });
    // Prevent an early child failure from becoming an unhandled rejection before attach awaits it.
    void started.catch(() => {});
    const view: ExtensionView = {
      viewId, epoch: randomUUID(), rendererId, attached: true, workspace, version: extension.version, packageSha256: extension.sha256, origin, html: "", surfaces: new Map(), sequence: 0,
      dropped: 0, frames: [], bytes: 0, child, started, deliveries: new Map(), pending: new Map(), processes: new Map(), stopping: false,
      ...(port ? { port } : {}),
    };
    this.views.set(viewId, view);
    const timer = setTimeout(() => {
      const message = "官方扩展启动超时";
      rejectStart(new Error(message));
      if (port) this.frame(view, "status", { state: "error", message, retryable: false, reloadRequired: false });
      void this.stop(view);
    }, port ? 600_000 : 30_000);
    child.on("message", raw => {
      const event = raw as { type: string; port?: number; surfaceId?: string; payload?: unknown; message?: string; fatal?: boolean; pid?: number; version?: string | null };
      if (event.type === "started") { clearTimeout(timer); timing("activated", spawnedAt); resolveStart(); }
      else if (event.type === "forward" || event.type === "unforward") port?.forward(event.port ?? 0, event.type === "forward");
      else if (event.type === "process-start" && event.pid) view.processes.set(event.pid, event.version ?? null);
      else if (event.type === "process-exit" && event.pid) view.processes.delete(event.pid);
      else if (event.type === "error") {
        if (event.fatal) rejectStart(new Error(event.message));
        this.frame(view, "status", { state: "error", message: event.message, retryable: false, reloadRequired: false });
      } else if (event.type === "surface") {
        const change = event.payload as Partial<ExtensionSurface> & { action?: string };
        const id = change?.id;
        if (!id || id === "main") return;
        const previous = view.surfaces.get(id);
        if (change.action === "open") {
          const surface: ExtensionSurface = { id, title: change.title ?? previous?.title ?? extensionTools[this.toolId].label,
            kind: change.kind === "diff" ? "diff" : "panel" };
          if (surface.kind === "diff") {
            if (change.diff !== undefined) surface.diff = change.diff;
            if (change.actions !== undefined) surface.actions = change.actions;
            if (change.pending !== undefined) surface.pending = change.pending;
          } else surface.html = change.html ?? previous?.html ?? "";
          view.surfaces.set(id, surface);
        } else if (change.action === "update" && previous) {
          if (change.title !== undefined) previous.title = change.title;
          if (change.html !== undefined) previous.html = change.html;
          if (change.diff !== undefined) previous.diff = change.diff;
          if (change.actions !== undefined) previous.actions = change.actions;
          if (change.pending !== undefined) previous.pending = change.pending;
        } else if (change.action === "close" && previous) {
          view.surfaces.delete(id);
          for (const [requestId, request] of view.pending) {
            if (request.surfaceId === id) view.pending.delete(requestId);
          }
        } else return;
        this.frame(view, "surface", event.payload, id);
      } else if (event.type === "html" || event.type === "host-request" || event.type === "message") {
        const surfaceId = event.surfaceId ?? "main";
        const surface = view.surfaces.get(surfaceId);
        if (surfaceId !== "main" && !surface) return;
        if (event.type === "html") {
          const html = String((event.payload as { html?: string })?.html ?? "");
          if (surfaceId === "main" && !mainHtmlReady) { mainHtmlReady = true; timing("main-html-ready"); }
          if (surface) surface.html = html; else view.html = html;
          this.frame(view, "html", event.payload, surfaceId);
        } else if (event.type === "host-request") {
          const request = { ...event.payload as Omit<NativeRequest, "surfaceId">, surfaceId };
          view.pending.set(request.id, request);
          this.frame(view, "host-request", request, surfaceId);
        } else this.frame(view, "message", event.payload, surfaceId);
      }
    });
    child.stdout?.resume();
    // Keep diagnostics bounded and out of the public event journal.
    child.stderr?.on("data", () => {});
    child.once("error", error => { clearTimeout(timer); rejectStart(error); });
    child.once("exit", async (code, signal) => {
      clearTimeout(timer);
      // The host may have exited before a child honored SIGTERM. Its isolated
      // process group must be gone before a replacement can acquire writers.
      if (process.platform !== "win32") {
        try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* Already exited. */ }
      }
      rejectStart(new Error(`官方扩展已退出 (${String(code ?? signal)})`));
      const unexpected = !view.stopping;
      await this.stop(view);
      if (unexpected) this.frame(view, "status", { state: "error", message: "官方扩展已退出，请重新连接", retryable: true, reloadRequired: true });
    });
    try {
      const supervisor = await superviseWindowsHost(child);
      if (supervisor) view.supervisor = supervisor;
      if (view.stopping || this.closed) throw new Error("官方扩展启动已取消");
      await this.send(view, { type: "start", options: {
        extensionDirectory: extension.directory, main: extension.manifest.main, stateDirectory, workspace,
        clientId: viewId, hostId: view.epoch, origin, toolId: this.toolId,
        sidebarViewId: extensionTools[this.toolId].sidebarViewId,
        ...(port ? { forwardAuthority: port.authority } : {}),
        ...(this.toolId === "codex" ? { cliExecutable: (command as ReturnType<typeof codexCommand>).executable } : {}),
      } });
    } catch (error) {
      clearTimeout(timer);
      rejectStart(error instanceof Error ? error : new Error(String(error)));
      await this.stop(view);
      throw error;
    }
    return view;
  }

  private frame(view: ExtensionView, type: ExtensionViewFrame["type"], payload: unknown, surfaceId?: string): void {
    const frame: ExtensionViewFrame = { viewId: view.viewId, epoch: view.epoch, sequence: ++view.sequence, type, payload,
      ...(surfaceId !== undefined ? { surfaceId } : {}) };
    const bytes = Buffer.byteLength(JSON.stringify(frame));
    view.frames.push({ frame, bytes }); view.bytes += bytes;
    while (view.bytes > maxFramesBytes && view.frames.length) {
      const removed = view.frames.shift()!; view.bytes -= removed.bytes; view.dropped = removed.frame.sequence;
    }
    if (view.attached) this.emit(frame);
  }

  private surface(view: ExtensionView, value: unknown): string {
    const id = value === undefined ? "main" : text(value, "surfaceId");
    if (id !== "main" && !view.surfaces.has(id)) throw new Error("官方扩展面板不存在或已关闭");
    return id;
  }

  private owned(params: Record<string, unknown>): ExtensionView {
    const view = this.views.get(text(params.viewId, "viewId"));
    if (!view || view.stopping) throw new Error("官方扩展页面不存在，请重新连接");
    if (!view.attached || view.rendererId !== params.rendererId) throw new Error("页面连接已由新的客户端接管");
    return view;
  }

  private send(view: ExtensionView, message: unknown): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!view.child.connected) { reject(new Error("官方扩展进程已断开")); return; }
      view.child.send(message as object, error => error ? reject(error) : resolve());
    });
  }

  private async stopAll(message: string): Promise<void> {
    await Promise.all([...this.views.values()].map(async view => {
      this.frame(view, "status", { state: "reload", message });
      await this.stop(view);
    }));
  }

  private stop(view: ExtensionView): Promise<void> {
    if (view.stopped) return view.stopped;
    view.stopping = true;
    view.port?.clear();
    view.stopped = (async () => {
      await new Promise<void>(resolve => {
        if (!view.child.pid || view.child.exitCode !== null || view.child.signalCode !== null) { resolve(); return; }
        const timer = setTimeout(() => {
          // A stuck deactivation must release its app-server before a replacement starts.
          if (process.platform !== "win32" && view.child.pid) {
            try { process.kill(-view.child.pid, "SIGKILL"); } catch { view.child.kill("SIGKILL"); }
          } else view.child.kill("SIGKILL");
          // Wait for the exit event before permitting a replacement host to
          // acquire this window's App Server writers.
        }, 5_000);
        view.child.once("exit", () => { clearTimeout(timer); resolve(); });
        void this.send(view, { type: "stop" }).catch(() => view.child.kill("SIGTERM"));
      });
      await view.supervisor?.close();
      if (this.views.get(view.viewId) === view) this.views.delete(view.viewId);
    })();
    return view.stopped;
  }
}

function text(value: unknown, name: string): string {
  if (typeof value !== "string" || !value || value.length > 4096) throw new Error(`${name} 无效`);
  return value;
}
function counter(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error("页面消息序号无效");
  return value as number;
}
