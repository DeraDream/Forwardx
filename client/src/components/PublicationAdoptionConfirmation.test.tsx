import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { PublicationAdoptionDescription } from "./PublicationAdoptionConfirmation";

const adoption={nodeId:2,name:"旧手动节点 <香港>",groupNames:["历史分组"],subscriptionNames:["客户端订阅 · 旧订阅"],token:"opaque-confirmation-proof",expiresAt:2000000000};

test("takeover preview identifies old node and discloses ownership/lifecycle changes without exposing the proof",()=>{
 const markup=renderToStaticMarkup(<PublicationAdoptionDescription adoption={adoption} sourceName="香港转发" nameOverride=""/>);
 assert.match(markup,/旧手动节点 &lt;香港&gt;/);assert.match(markup,/#2/);assert.match(markup,/历史分组|旧订阅/);
 assert.match(markup,/尚未修改旧节点/);assert.match(markup,/这会接管原节点/);assert.match(markup,/全部订阅关联/);
 assert.match(markup,/取消则不执行本次保存/);assert.doesNotMatch(markup,/opaque-confirmation-proof/);
});

test("takeover confirmation shows an explicit name override and distinguishes a previously saved source",()=>{
 const markup=renderToStaticMarkup(<PublicationAdoptionDescription adoption={adoption} sourceName="香港转发" nameOverride="指定的新名称" sourceSaved/>);
 assert.match(markup,/指定的新名称/);assert.match(markup,/转发规则已保存，但尚未接管旧节点/);
 assert.match(markup,/取消只取消本次待确认的发布/);assert.doesNotMatch(markup,/取消则不执行本次保存/);
});
