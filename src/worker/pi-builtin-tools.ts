// Pi's built-in tools at the pinned version (pi-coding-agent@1.0.3). A session bans the ones it was not granted.
// Extension tools, including MCP tools, are never on this list, so they stay available.
export const PI_BUILTIN_TOOL_NAMES = ["read", "bash", "edit", "write", "find", "grep", "ls", "powershell"] as const;

export function excludedBuiltinTools(grantedToolNames: readonly string[]): string[] {
  return PI_BUILTIN_TOOL_NAMES.filter((name) => !grantedToolNames.includes(name));
}
