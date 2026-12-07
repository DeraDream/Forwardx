import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { LandingServiceCard } from "./LandingManagement";

const base: Parameters<typeof LandingServiceCard>[0] = {
  service: {
    name: "落地服务",
    hostId: 1,
    host: { name: "测试落地", ip: "192.0.2.2", exitIp: "192.0.2.3" },
    endpoint: "198.51.100.1",
    protocol: "ss",
    port: 38892,
    status: "running",
    agentOnline: true,
    hasTrafficSamples: true,
    latestLatencyMs: 3,
    traffic: { bytesIn24h: 1024, bytesOut24h: 2048, bytesInRate: 0.5, bytesOutRate: 1024, bytesInTotal: 3072, bytesOutTotal: 4096 },
  },
  link: "ss://example@198.51.100.1:38892",
  onToggle: () => {},
  onCopyAddress: () => {},
  onCopyLink: () => {},
  actions: <button>测试操作</button>,
};
const hy2Link = `hysteria2://example-password@198.51.100.1:38892/?insecure=1&pinSHA256=${"a".repeat(64)}&obfs-password=example-obfs`;
const hy2 = { ...base, service: { ...base.service, protocol: "hy2" }, link: hy2Link };

function assertCardSections(html: string, linkLabel: string) {
  const sections = ["所属机器", "出口（公网）", linkLabel, ">链路<", ">协议<", "24H 入向", "24H 出向", "累计流量", "action-card-footer", "测试操作"];
  let last = -1;
  for (const section of sections) {
    const next = html.indexOf(section);
    assert.ok(next > last, `卡片区块顺序不正确：${section}`);
    last = next;
  }
  assert.match(html, /aria-label="运行中"/);
  assert.match(html, /192\.0\.2\.3:38892/);
}

test("SS and HY2 share the standard and compact card sections with protocol-specific links", () => {
  for (const compact of [false, true]) {
    const ss = renderToStaticMarkup(<LandingServiceCard {...base} compact={compact} />);
    const udp = renderToStaticMarkup(<LandingServiceCard {...hy2} compact={compact} />);
    for (const html of [ss, udp]) assert.ok(html.includes(compact ? "gap-2.5 p-3" : "gap-3 p-4"));
    assertCardSections(ss, "SS 链接");
    assertCardSections(udp, "HY2 直连链接");
    assert.match(ss, /测试落地 \+ SS/);
    assert.match(ss, />TCP \+ UDP</);
    assert.match(udp, /测试落地 \+ HY2/);
    assert.match(udp, />UDP</);
    assert.match(udp, /hysteria2:\/\/••••••@198\.51\.100\.1:38892/);
    assert.doesNotMatch(udp, /example-password|example-obfs/);
  }
});

test("HY2 shows landing-side traffic in the correct direction and labels TCP probe latency", () => {
  const html = renderToStaticMarkup(<LandingServiceCard {...hy2} latencyMs={999} />);
  assert.match(html, /24H 入向[\s\S]*?&lt;1 B\/s<\/span>[\s\S]*?1\.00 KB<\/div>/);
  assert.match(html, /24H 出向[\s\S]*?1\.00 KB\/s<\/span>[\s\S]*?2\.00 KB<\/div>/);
  assert.match(html, /累计流量[\s\S]*?7\.00 KB/);
  assert.match(html, /落地出口 TCP 延迟[\s\S]*?>3ms</);
  assert.doesNotMatch(html, /999ms/);
});

test("HY2 does not show unsampled traffic as zero or a stale running state while offline", () => {
  const html = renderToStaticMarkup(<LandingServiceCard {...hy2} link="" service={{
    ...hy2.service, agentOnline: false, hasTrafficSamples: false, latestLatencyMs: null, latestLatencyIsTimeout: true,
  }} />);
  assert.match(html, /aria-label="Agent 离线"/);
  assert.match(html, /<button[^>]*disabled=""[^>]*aria-label="复制 HY2 直连链接"/);
  assert.match(html, /暂不可用/);
  assert.match(html, /24H 入向[\s\S]*?未采样/);
  assert.match(html, /累计流量[\s\S]*?—/);
  assert.match(html, /落地出口 TCP 延迟[\s\S]*?超时/);
  assert.doesNotMatch(html, /aria-label="运行中"|最近采样速率/);
});
