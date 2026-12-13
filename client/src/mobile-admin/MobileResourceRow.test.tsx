import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MobileResourceRow } from './MobileResourceRow';

test('collapsed resource row exposes summary and switch, not detail actions', () => {
  const html = renderToStaticMarkup(<MobileResourceRow name="转发链 A" subtitle="主机 A → 主机 B" controls={<button role="switch" aria-checked>启用</button>}>删除资源</MobileResourceRow>);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /主机 A → 主机 B/);
  assert.match(html, /<\/button><button role="switch"/);
  assert.doesNotMatch(html, /删除资源/);
});
