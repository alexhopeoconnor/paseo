import { describe, expect, it } from "vitest";
import { resolveFilePanelCatalogStatus } from "./panels";

describe("file panel catalog status", () => {
  it("waits for server info before treating a host catalog as complete", () => {
    expect(resolveFilePanelCatalogStatus({ serverInfo: null, catalogStatus: "ready" })).toBe(
      "loading",
    );
  });

  it("treats hosts without plugin support as a complete empty catalog", () => {
    expect(
      resolveFilePanelCatalogStatus({
        serverInfo: { features: { plugins: false } },
        catalogStatus: "loading",
      }),
    ).toBe("ready");
  });

  it("keeps a capable host's loading, ready and error status instead of hiding it", () => {
    for (const catalogStatus of ["loading", "ready", "error"] as const) {
      expect(
        resolveFilePanelCatalogStatus({
          serverInfo: { features: { plugins: true } },
          catalogStatus,
        }),
      ).toBe(catalogStatus);
    }
  });
});
