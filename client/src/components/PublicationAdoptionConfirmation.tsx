import { useCallback } from "react";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";
import type { PublicationAdoption } from "@shared/rulePublication";

export function PublicationAdoptionDescription({ adoption, sourceName, nameOverride, sourceSaved = false }: { adoption: PublicationAdoption; sourceName: string; nameOverride: string; sourceSaved?: boolean }) {
  const nextName=nameOverride.trim()||adoption.name;
  return <div className="space-y-3">
    <p>{sourceSaved ? "转发规则已保存，但尚未接管旧节点。" : "检测到相同连接配置的已有 SS / SS2022 节点，尚未修改旧节点。"}</p>
    <div className="space-y-1 rounded-lg border bg-muted/40 p-3 text-sm">
      <p className="break-all"><span className="text-muted-foreground">已有节点：</span><strong className="text-foreground">{adoption.name}</strong> <span className="font-mono text-foreground">#{adoption.nodeId}</span></p>
      <p className="break-all"><span className="text-muted-foreground">关联规则：</span>{sourceName}</p>
      <p className="break-all"><span className="text-muted-foreground">确认后名称：</span>{nextName}</p>
      <p className="break-all"><span className="text-muted-foreground">原有分组：</span>{adoption.groupNames.length ? adoption.groupNames.join("、") : "无"}</p>
      <div><span className="text-muted-foreground">原有订阅：</span><ul className="max-h-24 overflow-y-auto break-all">{adoption.subscriptionNames.length ? adoption.subscriptionNames.map((name,index)=><li key={index}>{name}</li>) : <li>暂无</li>}</ul></div>
    </div>
    <p>确定后复用原节点 ID，保留分组、已有订阅和排序，并追加本次所选订阅；不重复新增节点。</p>
    <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-amber-700 dark:text-amber-300"><strong>这会接管原节点，而不只是添加备注。</strong>关联后，连接配置和启停由源规则维护；后续停止发布或删除源规则，会按确认提示清理该节点及其全部订阅关联。</p>
    <p>{sourceSaved ? "取消只取消本次待确认的发布，已保存的转发规则保留，旧节点不变。" : "取消则不执行本次保存，旧节点及其订阅关系保持不变。"}</p>
  </div>;
}

export function usePublicationAdoptionConfirmation() {
  const confirm=useConfirmDialog();
  return useCallback((adoption:PublicationAdoption,sourceName:string,nameOverride:string,sourceSaved=false)=>confirm({
    title:"发现已有 SS 节点，是否接管关联？",
    description:<PublicationAdoptionDescription adoption={adoption} sourceName={sourceName} nameOverride={nameOverride} sourceSaved={sourceSaved}/>,
    cancelText:"取消",confirmText:"确定关联",
  }),[confirm]);
}
