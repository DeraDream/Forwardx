import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MobileEditorFlow, EditorStep, EditorFooter, EditorNavigation, EditorReview } from './MobileEditorFlow';

function form(enabled:boolean) {
  return renderToStaticMarkup(<MobileEditorFlow enabled={enabled} steps={['配置','确认']}><EditorNavigation/><EditorStep index={0}><input defaultValue="草稿"/></EditorStep><EditorStep index={1}>选项</EditorStep><EditorReview values={[]}/><EditorFooter><button>提交</button></EditorFooter></MobileEditorFlow>);
}
test('phone editor starts on configuration and cannot submit from the navigation button',()=>{
  const html=form(true);
  assert.match(html,/aria-current="step"/);assert.match(html,/hidden="" aria-label="确认"/);assert.match(html,/下一步：确认/);assert.doesNotMatch(html,/提交/);
});
test('desktop keeps the existing fields and submit button with no step navigation',()=>{
  const html=form(false);assert.match(html,/草稿/);assert.match(html,/提交/);assert.doesNotMatch(html,/编辑步骤|hidden|保存前确认/);
});
