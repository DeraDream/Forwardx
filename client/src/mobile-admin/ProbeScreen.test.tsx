import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ActionSlot } from './layoutContext';
import { LinkTestProbeView, parseLinkTestMessage } from '@/components/LinkTestLatencySummary';

const render = (isTesting:boolean,latency?:number) => renderToStaticMarkup(<ActionSlot.Provider value={null}><LinkTestProbeView parsed={parseLinkTestMessage(null)} plannedSegments={[{from:'入口',to:'出口'}]} isTesting={isTesting} isSuccess={latency!==undefined} fallbackLatencyMs={latency}/></ActionSlot.Provider>);
test('mobile diagnostic list distinguishes waiting, running, and measured results',()=>{
  const waiting=render(false);assert.match(waiting,/路径探测结果/);assert.match(waiting,/等待探测/);assert.doesNotMatch(waiting,/探测中/);
  assert.match(render(true),/探测中/);assert.match(render(false,42),/42 ms/);
});
