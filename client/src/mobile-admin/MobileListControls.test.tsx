import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MobileCategoryTabs } from './MobileCategoryTabs';
import { MobileCategory, MobileFold, MobileSections } from './MobileListControls';

test('category picker exposes every option and keeps the active selection', () => {
  const html = renderToStaticMarkup(<MobileCategory label="规则类型" value="chain" items={[{ value: 'all', label: '全部', badge: 0 }, { value: 'chain', label: '转发链', badge: 10 }]} onChange={() => {}} />);
  assert.match(html, /全部（0）/);
  assert.match(html, /value="chain" selected="">转发链（10）/);
});
test('page categories are text buttons without inline counts or a select', () => {
  const html = renderToStaticMarkup(<MobileCategoryTabs label="订阅分类" value="nodes" items={[{value:'nodes',label:'节点列表',shortLabel:'节点',badge:9}]} onChange={()=>{}}/>);
  assert.match(html,/aria-label="节点列表" aria-pressed="true"/);
  assert.match(html,/<span>节点<\/span>/);
  assert.doesNotMatch(html,/（9）|<select/);
});
test('advanced controls stay inline outside mobile admin; mobile disclosure starts closed', () => {
  assert.equal(renderToStaticMarkup(<MobileFold enabled={false} label="筛选"><button>设置</button></MobileFold>), '<button>设置</button>');
  assert.match(renderToStaticMarkup(<MobileFold enabled label="筛选">设置</MobileFold>), /<details class=/);
  assert.match(renderToStaticMarkup(<MobileSections value="host" options={[{value:'host',label:'落地机'}]} onChange={()=>{}}/>), /aria-pressed="true"/);
});
