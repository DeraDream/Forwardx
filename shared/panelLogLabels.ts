// Display labels only; the wire format and stored levels remain unchanged.
export const panelLogLabels = { all: "全部", info: "信息", warn: "警告", error: "错误", log: "常规" } as const;

export function panelLogLevelLabel(level: string) {
  return Object.hasOwn(panelLogLabels, level) ? panelLogLabels[level as keyof typeof panelLogLabels] : level;
}
