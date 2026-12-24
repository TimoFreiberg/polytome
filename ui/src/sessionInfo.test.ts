import { describe, expect, it } from "vitest";
import {
  hasMcpServerError,
  mcpStatusTone,
  runtimeDiagnosticsKey,
  shouldShowToolFilterInput,
} from "./model";

describe("MCP status tone & error dot detection", () => {
  it("treats disabled servers as off (never errored)", () => {
    expect(mcpStatusTone({ enabled: false, state: "error" })).toBe("off");
    expect(mcpStatusTone({ enabled: false, state: "failed" })).toBe("off");
    expect(
      hasMcpServerError([
        { enabled: false, state: "error" },
        { enabled: false, state: "crashed" },
      ]),
    ).toBe(false);
  });

  it("treats healthy, connecting, and neutral disconnected servers as non-errored", () => {
    expect(mcpStatusTone({ enabled: true, state: "connected" })).toBe("ok");
    expect(mcpStatusTone({ enabled: true, state: "ready" })).toBe("ok");
    expect(mcpStatusTone({ enabled: true, state: "running" })).toBe("ok");
    expect(mcpStatusTone({ enabled: true, state: "connecting" })).toBe("warn");
    expect(
      mcpStatusTone({ enabled: true, state: "pending", oauth_required: true }),
    ).toBe("warn");
    expect(mcpStatusTone({ enabled: true, state: "disconnected" })).toBe("off");
    expect(
      mcpStatusTone({
        enabled: true,
        state: "disconnected",
        oauth_required: true,
      }),
    ).toBe("warn");
    expect(mcpStatusTone({ enabled: true, state: "" })).toBe("off");
    expect(
      hasMcpServerError([
        { enabled: true, state: "connected" },
        { enabled: true, state: "connecting" },
        { enabled: true, state: "disconnected" },
      ]),
    ).toBe(false);
    expect(hasMcpServerError([])).toBe(false);
    expect(hasMcpServerError(undefined)).toBe(false);
  });

  it("flags explicitly failed/errored/crashed enabled servers", () => {
    for (const state of [
      "error",
      "failed",
      "crashed",
      "error: timeout",
      "failed_to_start",
    ]) {
      expect(mcpStatusTone({ enabled: true, state })).toBe("err");
      expect(
        hasMcpServerError([
          { enabled: true, state: "connected" },
          { enabled: true, state },
        ]),
      ).toBe(true);
    }
  });
});

describe("effective-tools filter input visibility", () => {
  it("shows when tool count exceeds 8 and stays visible while a query is non-empty", () => {
    expect(shouldShowToolFilterInput(9, "")).toBe(true);
    expect(shouldShowToolFilterInput(8, "")).toBe(false);
    expect(shouldShowToolFilterInput(4, "")).toBe(false);
    expect(shouldShowToolFilterInput(4, "github")).toBe(true);
    expect(shouldShowToolFilterInput(8, " ")).toBe(true);
    expect(shouldShowToolFilterInput(1, "x")).toBe(true);
  });
});

describe("runtime diagnostics snapshot identity", () => {
  const view = {
    session_key: "local:one",
    header: { active_model: "provider/model", active_facet: "execute" },
    catalog: { catalog_revision: "rev-1" },
  };
  const key = runtimeDiagnosticsKey(view);

  it.each([
    ["session", { session_key: "local:two" }],
    ["draft", { session_key: "new:one" }],
    ["model", { header: { ...view.header, active_model: "provider/other" } }],
    ["facet", { header: { ...view.header, active_facet: "plan" } }],
    ["catalog", { catalog: { catalog_revision: "rev-2" } }],
  ] as const)("invalidates results on a %s change", (_, patch) => {
    expect(runtimeDiagnosticsKey({ ...view, ...patch })).not.toBe(key);
  });

  it("keeps the same identity across unrelated header and catalog updates", () => {
    const updated = {
      ...view,
      header: { ...view.header, title: "Renamed" },
      catalog: { ...view.catalog, skills: [] },
    };
    expect(runtimeDiagnosticsKey(updated)).toBe(key);
  });

  it("keeps separators in session keys and model names unambiguous", () => {
    const first = {
      ...view,
      session_key: "ssh:host:id",
      header: { ...view.header, active_model: "model" },
    };
    const second = {
      ...view,
      session_key: "ssh:host",
      header: { ...view.header, active_model: "id:model" },
    };
    expect(runtimeDiagnosticsKey(first)).not.toBe(runtimeDiagnosticsKey(second));
  });
});
