import type { ChunkedTransport } from "../../transport/websocket.cjs";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough, type Readable } from "node:stream";
import WebSocket, { type RawData } from "ws";
import type {
  AgentDescription,
  AgentEventMessage,
  AgentInboundMessage,
  AgentResponseMessage,
  AgentStreamMessage,
  ServiceView,
} from "./domain.js";
import { AppError, ConflictError, errorMessage } from "./errors.js";
import { EventJournal } from "./event-journal.js";
import { ServiceStore } from "./service-store.js";

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  remaining: number;
  started: number;
  expire: () => void;
}

interface DownloadStream {
  stream: PassThrough;
  received: number;
  expected: number;
  limit: number;
}

interface TerminalEvent {
  ownerId: string;
  serviceId: string;
  event: "data" | "exit";
  terminalId: string;
  data?: string;
  exitCode?: number;
}

export interface CodexChannelEvent {
  ownerId: string;
  serviceId: string;
  frame: {
    channelId: string;
    epoch: string;
    sequence: number;
    type: string;
    [key: string]: unknown;
  };
}

export interface AgentDisconnectedEvent {
  ownerId: string;
  serviceId: string;
}

export interface ExtensionViewEvent {
  ownerId: string;
  serviceId: string;
  frame: {
    viewId: string;
    epoch: string;
    sequence: number;
    type: "html" | "message" | "host-request" | "status" | "surface";
    surfaceId?: string;
    payload: unknown;
  };
}

class AgentPeer {
  private readonly pending = new Map<string, PendingCall>();
  private readonly streams = new Map<string, DownloadStream>();
  private alive = true;
  private closed = false;
  private readonly pingTimer: NodeJS.Timeout;
  private transfers = 0;
  private description: Promise<AgentDescription> | undefined;

  constructor(
    readonly ownerId: string,
    readonly serviceId: string,
    readonly name: string,
    readonly connectedAt: string,
    private readonly socket: WebSocket,
    private readonly onEvent: (peer: AgentPeer, event: AgentEventMessage) => void,
    private readonly onClosed: (peer: AgentPeer, message: string) => void,
    readonly transport?: ChunkedTransport,
  ) {
    if (transport) {
      transport.onMessage = text => this.handleMessage(text);
      transport.onActivity = active => this.transferActivity(active);
    } else socket.on("message", (data, binary) => {
      if (binary) return;
      this.handleMessage(data);
    });
    socket.on("pong", () => {
      this.alive = true;
    });
    socket.on("error", (error) => this.closeWithError(error));
    socket.on("close", () => this.closeWithError(new Error("服务器 Agent 已断开")));
    this.pingTimer = setInterval(() => {
      if (!this.alive) {
        socket.terminate();
        return;
      }
      this.alive = false;
      socket.ping();
    }, 30_000);
  }

  describe(): Promise<AgentDescription> {
    if (this.description) return this.description;
    const pending = this.request<AgentDescription>("service.describe", {}, 15_000);
    this.description = pending;
    void pending.catch(() => { if (this.description === pending) this.description = undefined; });
    return pending;
  }

  request<T = unknown>(method: string, params: unknown = {}, timeoutMs = 45_000): Promise<T> {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new ConflictError("服务器 Agent 当前不在线"));
    }
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const expire = () => {
        this.pending.delete(id);
        reject(new AppError(504, "AGENT_TIMEOUT", `${method} 在 ${timeoutMs}ms 内未响应`));
      };
      const timer = setTimeout(expire, timeoutMs);
      if (this.transfers > 0) clearTimeout(timer);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer, remaining: timeoutMs, started: Date.now(), expire,
      });
      void this.send({ type: "request", id, method, params }).catch((error: unknown) => {
        clearTimeout(this.pending.get(id)?.timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  async notify(method: string, params: unknown = {}): Promise<void> {
    await this.send({ type: "notify", method, params });
  }

  createDownloadStream(id: string, expected: number, limit: number): PassThrough {
    const stream = new PassThrough();
    this.streams.set(id, { stream, received: 0, expected, limit });
    stream.once("close", () => this.streams.delete(id));
    return stream;
  }

  async sendStream(id: string, input: Readable): Promise<void> {
    try {
      for await (const chunk of input) {
        await this.send({
          type: "stream",
          id,
          data: Buffer.from(chunk as Uint8Array).toString("base64"),
        });
      }
      await this.send({ type: "stream.end", id });
    } catch (error) {
      await this.send({ type: "stream.error", id, message: errorMessage(error) }).catch(() => {});
      throw error;
    }
  }

  close(code = 1000, reason = "Gateway closed connection"): void {
    if (this.closed) return;
    this.socket.close(code, reason);
    this.closeWithError(new Error(reason));
  }

  private handleMessage(raw: RawData | string): void {
    let message: AgentInboundMessage;
    try {
      message = JSON.parse(raw.toString()) as AgentInboundMessage;
    } catch {
      this.socket.close(this.transport ? 4400 : 1003, "Invalid JSON");
      return;
    }
    if (message.type === "response") {
      this.handleResponse(message);
      return;
    }
    if (message.type === "event") {
      this.onEvent(this, message);
      return;
    }
    this.handleStream(message);
  }

  private handleResponse(message: AgentResponseMessage): void {
    const call = this.pending.get(message.id);
    if (!call) return;
    clearTimeout(call.timer);
    this.pending.delete(message.id);
    if (message.ok) {
      call.resolve(message.result);
    } else {
      call.reject(
        new AppError(
          502,
          message.error?.code ?? "AGENT_ERROR",
          message.error?.message ?? "服务器 Agent 请求失败",
          message.error?.details,
        ),
      );
    }
  }

  private handleStream(message: AgentStreamMessage): void {
    const entry = this.streams.get(message.id);
    if (!entry) return;
    if (message.type === "stream") {
      if (message.data) {
        const chunk = Buffer.from(message.data, "base64");
        entry.received += chunk.length;
        if (entry.received > entry.limit || entry.received > entry.expected) {
          this.streams.delete(message.id);
          entry.stream.destroy(new AppError(413, "DOWNLOAD_TOO_LARGE", "远端文件在传输时超过允许大小"));
          return;
        }
        entry.stream.write(chunk);
      }
      return;
    }
    this.streams.delete(message.id);
    if (message.type === "stream.error") {
      entry.stream.destroy(new Error(message.message ?? "远端文件流失败"));
    } else if (entry.received !== entry.expected) {
      entry.stream.destroy(new Error("远端文件在传输期间发生变化"));
    } else {
      entry.stream.end();
    }
  }

  private transferActivity(active: boolean): void {
    const wasActive = this.transfers > 0;
    this.transfers += active ? 1 : -1;
    if (wasActive === (this.transfers > 0)) return;
    for (const call of this.pending.values()) {
      if (this.transfers > 0) {
        clearTimeout(call.timer);
        call.remaining = Math.max(1, call.remaining - (Date.now() - call.started));
      } else {
        call.started = Date.now();
        call.timer = setTimeout(call.expire, call.remaining);
      }
    }
  }

  private send(message: unknown): Promise<void> {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new ConflictError("服务器 Agent 当前不在线"));
    }
    if (this.transport) return this.transport.send(message);
    return new Promise((resolve, reject) => {
      this.socket.send(JSON.stringify(message), (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  private closeWithError(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.pingTimer);
    this.transport?.dispose();
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(error);
    }
    this.pending.clear();
    for (const entry of this.streams.values()) entry.stream.destroy(error);
    this.streams.clear();
    this.onClosed(this, error.message);
  }
}

export class AgentRegistry extends EventEmitter {
  private readonly peers = new Map<string, AgentPeer>();
  private readonly attachOperations = new Set<Promise<void>>();
  private closing = false;

  constructor(
    private readonly services: ServiceStore,
    private readonly journal: EventJournal,
  ) {
    super();
  }

  attach(
    ownerId: string,
    serviceId: string,
    name: string,
    socket: WebSocket,
    transport?: ChunkedTransport,
  ): Promise<void> {
    if (this.closing) {
      socket.close(1012, "Gateway 正在关闭");
      return Promise.resolve();
    }
    const operation = this.attachPeer(ownerId, serviceId, name, socket, transport);
    this.attachOperations.add(operation);
    void operation.then(
      () => this.attachOperations.delete(operation),
      () => this.attachOperations.delete(operation),
    );
    return operation;
  }

  private async attachPeer(
    ownerId: string,
    serviceId: string,
    name: string,
    socket: WebSocket,
    transport?: ChunkedTransport,
  ): Promise<void> {
    const key = this.key(ownerId, serviceId);
    this.peers.get(key)?.close(4001, "同一服务建立了新连接");
    const connectedAt = new Date().toISOString();
    const peer = new AgentPeer(
      ownerId,
      serviceId,
      name,
      connectedAt,
      socket,
      (source, event) => this.handleEvent(source, event),
      (source, message) => this.handleClose(source, message),
      transport,
    );
    this.peers.set(key, peer);
    await this.services.register(ownerId, serviceId, name);
    if (this.closing) return;
    this.journal.publish(ownerId, "service.status", { state: "connected" }, serviceId);

    try {
      const description = await peer.describe();
      await this.services.register(ownerId, serviceId, name, description);
      if (!this.closing) {
        this.journal.publish(ownerId, "service.updated", description, serviceId);
      }
    } catch (error) {
      if (!this.closing) {
        this.journal.publish(
          ownerId,
          "service.warning",
          { message: errorMessage(error) },
          serviceId,
        );
      }
    }
  }

  async list(ownerId: string): Promise<ServiceView[]> {
    const records = await this.services.list(ownerId);
    const knownIds = new Set(records.map((record) => record.id));
    for (const peer of this.peers.values()) {
      if (peer.ownerId !== ownerId || knownIds.has(peer.serviceId)) continue;
      records.push({
        id: peer.serviceId,
        ownerId,
        name: peer.name,
        createdAt: peer.connectedAt,
        lastConnectedAt: peer.connectedAt,
      });
    }
    return records.map((record) => {
      const peer = this.peers.get(this.key(ownerId, record.id));
      return {
        id: record.id,
        name: record.name,
        ...(record.hostname ? { hostname: record.hostname } : {}),
        ...(record.platform ? { platform: record.platform } : {}),
        ...(record.arch ? { arch: record.arch } : {}),
        ...(record.agentVersion ? { agentVersion: record.agentVersion } : {}),
        ...(record.home ? { home: record.home } : {}),
        ...(record.capabilities ? { capabilities: record.capabilities } : {}),
        ...(peer ? { connectedAt: peer.connectedAt } : {}),
        runtime: peer
          ? { state: "connected" as const }
          : { state: "disconnected" as const, message: "等待服务器 Agent 主动连接" },
      };
    });
  }

  isOnline(ownerId: string, serviceId: string): boolean {
    return this.peers.has(this.key(ownerId, serviceId));
  }

  async supportsTerminal(ownerId: string, serviceId: string): Promise<boolean> {
    const record = await this.services.get(ownerId, serviceId);
    return record.platform !== "win32" && (record.capabilities === undefined || record.capabilities.includes("terminal"));
  }

  transportLimit(ownerId: string, serviceId: string): number | undefined {
    return this.peer(ownerId, serviceId).transport?.maxMessageBytes;
  }

  async request<T = unknown>(
    ownerId: string,
    serviceId: string,
    method: string,
    params: unknown = {},
    timeoutMs?: number,
    requiredCapabilities: string[] = [],
  ): Promise<T> {
    const peer = this.peer(ownerId, serviceId);
    if (requiredCapabilities.length) {
      const description = await peer.describe();
      if (!requiredCapabilities.every(capability => description.capabilities?.includes(capability))) {
        throw new AppError(409, "UPGRADE_AGENT_REQUIRED", "请升级该服务器的 Agent 以使用此工具");
      }
    }
    // Keep the checked connection: a replacement Agent must never inherit its capabilities.
    return peer.request<T>(method, params, timeoutMs);
  }

  async notify(
    ownerId: string,
    serviceId: string,
    method: string,
    params: unknown = {},
  ): Promise<void> {
    await this.peer(ownerId, serviceId).notify(method, params);
  }

  async download(
    ownerId: string,
    serviceId: string,
    path: string,
    maxBytes: number,
  ): Promise<{ name: string; size: number; stream: Readable }> {
    const peer = this.peer(ownerId, serviceId);
    const metadata = await peer.request<{ name: string; size: number }>(
      "fs.download.stat",
      { path },
      15_000,
    );
    if (metadata.size > maxBytes) {
      throw new AppError(
        413,
        "DOWNLOAD_TOO_LARGE",
        `文件大小 ${metadata.size} bytes，超过 Gateway 限制 ${maxBytes} bytes`,
      );
    }
    const streamId = randomUUID();
    const stream = peer.createDownloadStream(streamId, metadata.size, maxBytes);
    try {
      await peer.request(
        "fs.download.start",
        { path, streamId },
        15_000,
      );
      return { ...metadata, stream };
    } catch (error) {
      stream.destroy(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }

  async upload(
    ownerId: string,
    serviceId: string,
    path: string,
    input: Readable,
  ): Promise<unknown> {
    const peer = this.peer(ownerId, serviceId);
    const streamId = randomUUID();
    await peer.request("fs.upload.open", { path, streamId });
    await peer.sendStream(streamId, input);
    return peer.request("fs.upload.finish", { streamId }, 90_000);
  }

  disconnect(ownerId: string, serviceId: string): void {
    this.peers.get(this.key(ownerId, serviceId))?.close(4002, "服务已从 Gateway 移除");
  }

  async close(): Promise<void> {
    this.closing = true;
    for (const peer of this.peers.values()) peer.close();
    this.peers.clear();
    await Promise.allSettled([...this.attachOperations]);
    await this.journal.flush();
  }

  private peer(ownerId: string, serviceId: string): AgentPeer {
    const peer = this.peers.get(this.key(ownerId, serviceId));
    if (!peer) throw new ConflictError("服务器 Agent 当前不在线");
    return peer;
  }

  private handleEvent(peer: AgentPeer, message: AgentEventMessage): void {
    const payload = asRecord(message.payload);
    if (message.event === "extension.port") {
      if (this.peers.get(this.key(peer.ownerId, peer.serviceId)) === peer) {
        this.emit("extension.port", peer.ownerId, peer.serviceId, payload);
      }
      return;
    }
    if (message.event === "extension.view") {
      if (this.peers.get(this.key(peer.ownerId, peer.serviceId)) !== peer) return;
      if (
        typeof payload.viewId !== "string"
        || typeof payload.epoch !== "string"
        || !Number.isSafeInteger(payload.sequence)
        || (payload.sequence as number) < 0
        || typeof payload.type !== "string"
        || !["html", "message", "host-request", "status", "surface"].includes(payload.type)
      ) return;
      this.emit("extension.view", {
        ownerId: peer.ownerId,
        serviceId: peer.serviceId,
        frame: payload as unknown as ExtensionViewEvent["frame"],
      } satisfies ExtensionViewEvent);
      return;
    }
    if (message.event === "codex.channel") {
      if (this.peers.get(this.key(peer.ownerId, peer.serviceId)) !== peer) return;
      if (
        typeof payload.channelId !== "string"
        || typeof payload.epoch !== "string"
        || !Number.isSafeInteger(payload.sequence)
        || (payload.sequence as number) < 0
        || typeof payload.type !== "string"
      ) return;
      this.emit("codex.channel", {
        ownerId: peer.ownerId,
        serviceId: peer.serviceId,
        frame: payload as CodexChannelEvent["frame"],
      } satisfies CodexChannelEvent);
      return;
    }
    if (message.event === "terminal.data" || message.event === "terminal.exit") {
      const terminalId = typeof payload.terminalId === "string" ? payload.terminalId : "";
      if (!terminalId) return;
      const event: TerminalEvent = {
        ownerId: peer.ownerId,
        serviceId: peer.serviceId,
        event: message.event === "terminal.data" ? "data" : "exit",
        terminalId,
        ...(typeof payload.data === "string" ? { data: payload.data } : {}),
        ...(typeof payload.exitCode === "number" ? { exitCode: payload.exitCode } : {}),
      };
      this.emit("terminal", event);
      return;
    }
    if (message.event === "codex.runtime" || message.event === "agent.error") {
      this.journal.publish(peer.ownerId, `agent.${message.event}`, message.payload, peer.serviceId);
    }
  }

  private handleClose(peer: AgentPeer, message: string): void {
    const key = this.key(peer.ownerId, peer.serviceId);
    if (this.peers.get(key) !== peer) return;
    this.peers.delete(key);
    this.emit("disconnected", {
      ownerId: peer.ownerId,
      serviceId: peer.serviceId,
    } satisfies AgentDisconnectedEvent);
    this.journal.publish(
      peer.ownerId,
      "service.status",
      { state: "disconnected", message },
      peer.serviceId,
    );
  }

  private key(ownerId: string, serviceId: string): string {
    return `${ownerId}:${serviceId}`;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

export type { TerminalEvent };
