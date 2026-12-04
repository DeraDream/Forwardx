import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import type { RulePublicationInput } from "@shared/rulePublication";
import { usePublicationAdoptionConfirmation } from "@/components/PublicationAdoptionConfirmation";

/** Handles a race/random-port collision discovered after the source was saved.
 * Never retries a rule create; only the pending publication is confirmed/cancelled.
 */
export function usePendingPublicationAdoption() {
  const utils=trpc.useUtils();
  const ask=usePublicationAdoptionConfirmation();
  const [busy,setBusy]=useState(false);
  const busyRef=useRef(false);
  const confirm=trpc.rulePublications.confirmAdoption.useMutation();
  const cancel=trpc.rulePublications.cancelAdoption.useMutation();
  const resolve=useCallback(async(ruleId:number):Promise<{previous:RulePublicationInput;next:RulePublicationInput}|undefined>=>{
    if (busyRef.current) return;
    busyRef.current=true;
    setBusy(true);
    try {
      const pending=await utils.rulePublications.pendingAdoption.fetch({ruleId},{staleTime:0});
      if (!pending){toast.info("关联状态已变化，请刷新或重新保存规则；不会自动接管旧节点");return;}
      if (!await ask(pending.adoption,pending.sourceName,pending.nameOverride,true)) {
        const result=await cancel.mutateAsync({ruleId});
        toast.info(result.cancelled ? "已取消本次待确认的发布，旧节点未修改，转发规则保留" : "关联状态已变化，请刷新查看");
        return result.cancelled ? {previous:pending.publication,next:{...pending.publication,enabled:false}} : undefined;
      }
      const result=await confirm.mutateAsync({ruleId,token:pending.adoption.token});
      if (result.status==="synced") toast.success("已确认关联原 SS 节点，原订阅关系已保留");
      else toast.warning(result.error || "关联未完成，请刷新后重新确认；不会自动接管旧节点");
      if (result.status==="synced") return {previous:pending.publication,next:{enabled:result.enabled,nameOverride:result.nameOverride,subscriptionKeys:result.subscriptionKeys}};
    } catch(error){toast.error(error instanceof Error ? error.message : "关联未完成，请重新确认");}
    finally {busyRef.current=false;setBusy(false);void utils.rulePublications.get.invalidate();}
  },[utils,ask,confirm,cancel]);
  return {resolve,busy};
}
