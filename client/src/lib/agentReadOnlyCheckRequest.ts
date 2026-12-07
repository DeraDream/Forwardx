import type { AgentExecutionTargetKind } from "@shared/agentExecutionEvents";
import type { ReadOnlyCheckPreset } from "@shared/agentReadOnlyChecks";

export function buildAgentReadOnlyCheckRequest(
  { kind, id }: { kind: AgentExecutionTargetKind; id: number },
  sourceId: number,
  preset: ReadOnlyCheckPreset,
) {
  // UI targets also have a display name. The wire schema accepts only the resource identity.
  return { target: { kind, id }, sourceId, preset };
}

export function agentReadOnlyCheckStartError(code?: string) {
  switch (code) {
    case "BAD_REQUEST": return "检查请求未通过校验，未启动检查。请刷新面板后重试。";
    case "NOT_FOUND": return "规则或服务已不存在，或你无权执行该检查。";
    case "FORBIDDEN":
    case "UNAUTHORIZED": return "没有执行检查的权限，请确认已用管理员账户登录。";
    case "CONFLICT": return "这台主机已有检查正在执行，请等它结束后再试。";
    case "TOO_MANY_REQUESTS": return "面板当前执行的检查较多，请稍后再试。";
    default: return "未能确认检查已启动，请稍后重试。";
  }
}
