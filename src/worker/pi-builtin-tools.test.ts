import { describe, expect, it } from "vitest";
import { excludedBuiltinTools } from "./pi-builtin-tools.js";

describe("excludedBuiltinTools", () => {
  it("keeps a built-in the session was granted", () => {
    expect(excludedBuiltinTools(["read", "commit_changes"])).not.toContain("read");
  });

  it("bans a built-in the session was not granted", () => {
    expect(excludedBuiltinTools(["read"])).toContain("bash");
  });

  it("bans every built-in when the session has no built-in grants", () => {
    expect(excludedBuiltinTools(["commit_changes"])).toEqual(expect.arrayContaining(["read", "bash", "powershell"]));
  });
});
