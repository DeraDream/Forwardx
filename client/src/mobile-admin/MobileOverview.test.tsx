import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { Router } from 'wouter';
import { MobileOverview } from './MobileOverview';

const base = { inbound: '55 GB', outbound: '445 GB', trend: [], trendStatus: '暂无流量记录', formatBytes: String, used: '—', billed: '未开启', cost: '—', reminders: null, breakdown: null };
const render = (hosts?: number, online?: number) => renderToStaticMarkup(<Router ssrPath="/"><MobileOverview {...base} hosts={hosts} online={online}/></Router>);

test('overview distinguishes missing stats, empty inventory, and offline hosts', () => {
  assert.match(render(), /暂无主机状态/);
  assert.match(render(0, 0), /尚未添加主机/);
  assert.match(render(16, 16), /所有主机在线/);
  const html = render(16, 15);
  for (const text of ['1 台主机离线', 'href="/hosts"', 'href="/rules"', '55 GB', '445 GB', '暂无流量记录']) assert.ok(html.includes(text), text);
});
