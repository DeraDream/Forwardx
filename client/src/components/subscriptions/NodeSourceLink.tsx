import { ExternalLink } from "lucide-react";
import { Link } from "wouter";
import { topologyRuleHref } from "@/pages/topologyRuleLink";

export type NodeForwardSource = { ForwardRuleID?: number | null; ForwardRuleName?: string; ForwardRuleKind?: string; ForwardGroupName?: string };
export function NodeSourceLink({ node }: { node: NodeForwardSource }) {
  if (!Number.isSafeInteger(node.ForwardRuleID) || Number(node.ForwardRuleID) < 1) return <span className="text-xs text-muted-foreground">手动添加</span>;
  return <Link href={topologyRuleHref(Number(node.ForwardRuleID))} className="inline-flex max-w-full items-center gap-1 text-xs text-primary hover:underline" title="前往关联转发规则编辑"><span className="truncate">{node.ForwardRuleKind === "chain" ? "转发链" : "端口转发"} · {node.ForwardGroupName ? `${node.ForwardGroupName} / ` : ""}{node.ForwardRuleName || `规则 #${node.ForwardRuleID}`}</span><ExternalLink className="size-3 shrink-0" /></Link>;
}
