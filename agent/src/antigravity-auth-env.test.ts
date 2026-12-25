import { describe, expect, it } from "vitest";
import { antigravityCommandEnv } from "./official-extension-service.js";

describe("Antigravity authentication environment", () => {
  it("selects the file-backed remote auth store like VS Code Remote SSH", () => {
    const env = antigravityCommandEnv({ HOME: "/home/test", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1/bus" });
    expect(env.HOME).toBe("/home/test");
    expect(env.SSH_CONNECTION).toBe("127.0.0.1 0 127.0.0.1 22");
    expect(env.SSH_CLIENT).toBe("127.0.0.1 0 22");
    expect(env.XDG_SESSION_TYPE).toBe("tty");
  });

  it("preserves an existing remote environment", () => {
    const env = antigravityCommandEnv({ SSH_CONNECTION: "a", SSH_CLIENT: "b", XDG_SESSION_TYPE: "wayland" });
    expect(env.SSH_CONNECTION).toBe("a");
    expect(env.SSH_CLIENT).toBe("b");
    expect(env.XDG_SESSION_TYPE).toBe("wayland");
  });
});
