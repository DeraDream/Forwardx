import { z } from "zod";
import { adminProcedure, router } from "../_core/trpc";
import * as db from "../db";
import { getRulePublication, resolvePublicationMaterial, retryRulePublication, checkRulePublicationAdoption, pendingRulePublicationAdoption, confirmRulePublicationAdoption, cancelRulePublicationAdoption, detachRulePublication, type PublicationNodeState } from "../rulePublication";
import { requestSublinkPublication } from "../sublinkService";
import { type PublicationTarget } from "../../shared/rulePublication";
import { chainRangeForEdit, chainRangeInput } from "./chainRuleRange";

const publicationSourceInput=z.object({
  ruleId:z.number().int().positive().optional(),hostId:z.number().nullable().optional(),
  forwardGroupId:z.number().nullable().optional(),tunnelId:z.number().nullable().optional(),
  ...chainRangeInput,
  targetRuleId:z.number().nullable().optional(),targetLandingServiceId:z.number().nullable().optional(),
  sourcePort:z.number().int().min(0).max(65535),
});

export const rulePublicationsRouter = router({
  options: adminProcedure.query(() => requestSublinkPublication<PublicationTarget[]>("options")),
  createSubscription: adminProcedure.input(z.object({ name: z.string().trim().min(1).max(128), kind: z.enum(["client", "raw"]) }))
    .mutation(({ input }) => requestSublinkPublication<PublicationTarget>("create-subscription", input)),
  get: adminProcedure.input(z.object({ ruleId: z.number().int().positive() })).query(async ({ input }) => {
    const record = await getRulePublication(input.ruleId);
    if (!record) return null;
    const node = await requestSublinkPublication<PublicationNodeState>("state", undefined, input.ruleId, record.bindingId);
    return { ...record, status: record.enabled && !node && record.status === "synced" ? "pending" as const : record.status, nodeId: node?.nodeId, subscriptionKeys: !record.membershipsPending && node ? node.subscriptionKeys : record.subscriptionKeys };
  }),
  detach: adminProcedure.input(z.object({ ruleId: z.number().int().positive(), nodeId: z.number().int().positive() })).mutation(({ input }) => detachRulePublication(input.ruleId, input.nodeId)),
  retry: adminProcedure.input(z.object({ ruleId: z.number().int().positive() })).mutation(async ({ input }) => {
    return retryRulePublication(input.ruleId);
  }),
  checkAdoption:adminProcedure.input(publicationSourceInput.extend({
    name:z.string().trim().min(1).max(128),nameOverride:z.string().trim().max(128),
    subscriptionKeys:z.array(z.string().regex(/^(client|raw):[1-9]\d*$/)).max(100),
  })).query(async({input})=>{
    const original=input.ruleId?await db.getForwardRuleById(input.ruleId):null;
    const range = chainRangeForEdit(input, original ?? {}, Number((input.forwardGroupId === undefined ? original?.forwardGroupId : input.forwardGroupId) || 0));
    const decision=await checkRulePublicationAdoption({...original,...input,...range},input);
    return decision.adoption;
  }),
  pendingAdoption:adminProcedure.input(z.object({ruleId:z.number().int().positive()})).query(({input})=>pendingRulePublicationAdoption(input.ruleId)),
  confirmAdoption:adminProcedure.input(z.object({ruleId:z.number().int().positive(),token:z.string().min(1).max(2048)})).mutation(({input})=>confirmRulePublicationAdoption(input.ruleId,input.token)),
  cancelAdoption:adminProcedure.input(z.object({ruleId:z.number().int().positive()})).mutation(({input})=>cancelRulePublicationAdoption(input.ruleId)),
  preview: adminProcedure.input(publicationSourceInput).query(async ({ input }) => {
    const original = input.ruleId ? await db.getForwardRuleById(input.ruleId) : null;
    const range = chainRangeForEdit(input, original ?? {}, Number((input.forwardGroupId === undefined ? original?.forwardGroupId : input.forwardGroupId) || 0));
    const material = await resolvePublicationMaterial({ ...original, ...input, ...range, name: "预览节点" }, "", true);
    // Do not expose a password/URI through the preview endpoint.
    return { entry: material.entry, port: material.port, method: material.method, serviceName: material.serviceName, ruleKind: material.ruleKind };
  }),
});
