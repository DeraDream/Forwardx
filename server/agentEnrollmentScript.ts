import fs from "node:fs";

// Bundled as a literal by esbuild so Docker/systemd deployments do not depend
// on a source scripts/ directory. tsx development reads the same source file.
declare const __FORWARDX_ENROLLMENT_SCRIPT__: string;

export function generateAgentEnrollmentScript(panelUrl: string) {
  const script = typeof __FORWARDX_ENROLLMENT_SCRIPT__ === "string"
    ? __FORWARDX_ENROLLMENT_SCRIPT__
    : fs.readFileSync(new URL("../scripts/agent-enroll.sh", import.meta.url), "utf8");
  const quoted = `'${panelUrl.replace(/'/g, "'\\''")}'`;
  return script.replace(/\r\n/g, "\n").replace("set +x\n", `set +x\nPANEL_URL_DEFAULT=${quoted}\n`);
}
