export type ExtensionToolId = keyof typeof extensionTools;

/** Only package identity and public VS Code entrypoints belong here. */
export const extensionTools = {
  codex: {
    publisher: "OpenAI", name: "chatgpt", sidebarViewId: "chatgpt.sidebarView", label: "Codex",
  },
  claude: {
    publisher: "Anthropic", name: "claude-code", sidebarViewId: "claudeVSCodeSidebar", label: "Claude Code",
  },
  antigravity: {
    publisher: "google", name: "google-antigravity", sidebarViewId: "antigravity.panel", label: "Antigravity",
  },
} as const;

export function extensionToolId(value: unknown): ExtensionToolId {
  if (value === undefined || value === "codex") return "codex";
  if (value === "claude" || value === "antigravity") return value;
  throw new Error("不支持的 Coding Agent 工具");
}
