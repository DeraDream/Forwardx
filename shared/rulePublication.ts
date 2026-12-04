import { z } from "zod";

export const rulePublicationSchema = z.object({
  enabled: z.boolean(),
  nameOverride: z.string().trim().max(128).default(""),
  subscriptionKeys: z.array(z.string().regex(/^(client|raw):[1-9]\d*$/)).max(100).default([]),
  adoptionToken: z.string().min(1).max(2048).optional(),
}).superRefine((value, ctx) => {
  if (value.enabled && value.subscriptionKeys.length === 0) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "开启发布时请至少选择一个订阅", path: ["subscriptionKeys"] });
});
export type RulePublicationInput = z.infer<typeof rulePublicationSchema>;
export const publicationAdoptionSchema = z.object({
  nodeId: z.number().int().positive(), name: z.string().max(1024),
  subscriptionNames: z.array(z.string().max(1024)).max(2000),
  groupNames: z.array(z.string().max(1024)).max(2000),
  token: z.string().min(1).max(2048), expiresAt: z.number().int().positive(),
});
export type PublicationAdoption = z.infer<typeof publicationAdoptionSchema>;
export type PublicationTarget = { key: string; name: string; kind: "client" | "raw"; nodeCount: number };
export const emptyRulePublication = (): RulePublicationInput => ({ enabled: false, nameOverride: "", subscriptionKeys: [] });
/** Preserve the stable binding identity while panel rule IDs are remapped. */
export function remapRulePublicationSetting(key: string, value: string | null, mapRule: (id: number) => number | null) {
  if (!key.startsWith("rulePublication:v1:") || !value) return null;
  try {
    const source = JSON.parse(value);
    const config = rulePublicationSchema.parse(source);
    const bindingId = z.string().uuid().parse(source.bindingId);
    const oldId = z.number().int().positive().parse(source.ruleId);
    if (key !== `rulePublication:v1:${oldId}` || typeof source.ruleCreatedAt !== "string") return null;
    const ruleId = mapRule(oldId);
    if (!ruleId) return null;
    return { key: `rulePublication:v1:${ruleId}`, value: JSON.stringify({ ...config, bindingId, ruleId, ruleCreatedAt: source.ruleCreatedAt, membershipsPending: true, status: "pending" }) };
  } catch { return null; }
}

export function rulePublicationNodeHref(nodeId: number): string {
  if (!Number.isSafeInteger(nodeId) || nodeId < 1) throw new Error("Invalid node ID");
  return `/subscription-center?tab=nodes&focusNode=${nodeId}`;
}
