import { randomInt, randomUUID } from "node:crypto";
import { connect, type Socket } from "node:net";

// The authority is stable for the lifetime of the remote view, including renderer replacement.
// This is a byte stream: neither direction may be replayed from the extension event journal.
export class ExtensionPort {
  readonly authority = randomUUID() + ".localhost:" + randomInt(18000, 32000);
  private port = 0;
  private readonly streams = new Map<string, Socket>();

  forward(port: number, active: boolean): void {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return;
    if (active ? this.port === port : this.port !== port) return;
    // A hub restart invalidates live sockets. Let the readers signal EOF to WebView.
    for (const socket of this.streams.values()) socket.destroy();
    this.port = active ? port : 0;
  }

  receive(id: string, action: unknown, data: unknown, send: (data?: string) => Promise<void>): void {
    const current = this.streams.get(id);
    if (action === "close") { current?.destroy(); return; }
    if (action === "data") {
      if (current && typeof data === "string" && data.length <= 100_000 && current.writableLength < 4 * 1024 * 1024) {
        current.write(Buffer.from(data, "base64"));
      } else current?.destroy();
      return;
    }
    if (action !== "open" || current || !this.port || this.streams.size >= 32) {
      current?.destroy();
      void send().catch(() => {});
      return;
    }
    const socket = connect({ host: "127.0.0.1", port: this.port });
    this.streams.set(id, socket);
    void (async () => {
      try {
        for await (const chunk of socket) {
          if (this.streams.get(id) !== socket) break;
          await send((chunk as Buffer).toString("base64"));
        }
      } finally {
        socket.destroy();
        if (this.streams.get(id) === socket) {
          this.streams.delete(id);
          await send();
        }
      }
    })().catch(() => {});
  }

  clear(): void {
    for (const socket of this.streams.values()) socket.destroy();
    this.streams.clear();
  }
}
