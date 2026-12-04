import type { Request, Router } from "express";

interface AgentDownloadDependencies {
  getInstallScript: (req: Request) => Promise<string>;
  assetNames: ReadonlySet<string>;
  getAssetPath: (version: string, asset: string) => Promise<string | null>;
}

// Express 4 does not forward rejected async handlers to its error middleware.
// Keep all asynchronous work inside these catches, including install settings
// and asset downloads; public download failures must not terminate the panel.
export function registerAgentDownloadRoutes(router: Router, dependencies: AgentDownloadDependencies) {
  router.get("/api/agent/install.sh", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    try {
      res.send(await dependencies.getInstallScript(req));
    } catch (error) {
      console.warn("[Agent] install script unavailable:", error instanceof Error ? error.message : String(error));
      if (res.headersSent) { res.end(); return; }
      res.setHeader("Retry-After", "10");
      // Never interpolate an exception into executable shell output.
      res.status(503).send("echo 'ForwardX panel is temporarily unavailable. Please retry in a moment.' >&2\nexit 1\n");
    }
  });

  router.get("/api/agent/assets/:version/:asset", async (req, res) => {
    const version = String(req.params.version || "").trim().replace(/^v/i, "");
    const asset = String(req.params.asset || "").trim();
    if (!/^\d+\.\d+\.\d+$/.test(version) || !dependencies.assetNames.has(asset)) {
      res.status(404).send("Not found");
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    try {
      const filePath = await dependencies.getAssetPath(version, asset);
      if (!filePath) {
        res.setHeader("Retry-After", "10");
        res.status(503).send("Agent asset not available");
        return;
      }
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Disposition", `attachment; filename="${asset}"`);
      res.sendFile(filePath, (error) => {
        if (!error) return;
        console.warn("[Agent] asset transfer failed:", error.message);
        if (res.headersSent) { res.destroy(); return; }
        res.removeHeader("Content-Disposition");
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.status(503).send("Agent asset not available");
      });
    } catch (error) {
      console.warn("[Agent] asset lookup failed:", error instanceof Error ? error.message : String(error));
      if (res.headersSent) { res.end(); return; }
      res.setHeader("Retry-After", "10");
      res.status(503).send("Agent asset not available");
    }
  });
}
