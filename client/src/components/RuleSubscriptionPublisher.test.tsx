import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { httpBatchLink } from "@trpc/client";
import superjson from "superjson";
import { trpc } from "@/lib/trpc";
import { RuleSubscriptionPublisher } from "./RuleSubscriptionPublisher";
import { ConfirmDialogProvider } from "@/components/ui/confirm-dialog";
import { emptyRulePublication } from "@shared/rulePublication";

function render(expanded: boolean, custom = "", extra: { status?: string; error?: string; conflictNodeIds?: number[]; awaitingAdoption?:boolean } = {}) {
  const queryClient = new QueryClient();
  const client = trpc.createClient({ links: [httpBatchLink({ url: "http://127.0.0.1/unused", transformer: superjson })] });
  const source = { ruleId:extra.awaitingAdoption?42:undefined,hostId: 1, targetLandingServiceId: 1, sourcePort: 20001 };
  queryClient.setQueryData(getQueryKey(trpc.rulePublications.preview, source, "query"), { entry: "entry.example.com", port: 20001, method: "aes-256-gcm", serviceName: "日本落地", ruleKind: "port" });
  const changes: unknown[] = [];
  const markup = renderToStaticMarkup(<trpc.Provider client={client} queryClient={queryClient}><QueryClientProvider client={queryClient}><ConfirmDialogProvider><RuleSubscriptionPublisher value={{ ...emptyRulePublication(), nameOverride: custom }} onChange={value => changes.push(value)} expanded={expanded} onExpandedChange={() => {}} ruleName="香港中转 01" source={source} onRetryLoad={() => {}} {...extra} /></ConfirmDialogProvider></QueryClientProvider></trpc.Provider>);
  queryClient.clear();
  assert.deepEqual(changes, [], "rendering a preview must not mutate form state");
  return markup;
}

test("publication section is collapsed independently of its publish switch", () => {
  const markup = render(false);
  assert.match(markup, /发布到订阅/); assert.match(markup, /aria-expanded="false"/);
  assert.match(markup, /aria-checked="false"/); assert.doesNotMatch(markup, /发布预览|新建订阅名称/);
});

test("expanded publisher uses an empty real name, shows the forwarding endpoint and never requests manual SS input", () => {
  const markup = render(true);
  assert.match(markup, /placeholder="香港中转 01"/); assert.match(markup, /value=""/);
  assert.match(markup, /focus:placeholder:text-transparent/); assert.match(markup, /entry.example.com/); assert.match(markup, /20001/);
  assert.match(markup, /日本落地/); assert.doesNotMatch(markup, /原始节点链接|手动提供|type="password"/);
  assert.doesNotMatch(markup, /<form/);
});

test("SS identity conflicts expose actionable node links, not silent duplicate creation", () => {
  const markup = render(true, "", { status: "error", error: "相同 SS 配置存在重复，请先整理", conflictNodeIds: [12, 42] });
  assert.match(markup, /相同 SS 配置存在重复/);
  assert.match(markup, /\/subscription-center\?tab=nodes&amp;focusNode=12/);
  assert.match(markup, /\/subscription-center\?tab=nodes&amp;focusNode=42/);
});

test("unconfirmed takeovers have an explicit confirmation action instead of automatic retry",()=>{
  const markup=render(true,"",{status:"error",error:"请先确认接管关联",awaitingAdoption:true});
  assert.match(markup,/确认关联已有节点/);assert.match(markup,/取消不改旧节点/);
  assert.doesNotMatch(markup,/重试已保存的发布配置/);
});

test("a real custom publication name is retained", () => {
  assert.match(render(true, "我的独立名称"), /value="我的独立名称"/);
});
