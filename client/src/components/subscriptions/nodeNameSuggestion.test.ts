import assert from "node:assert/strict";
import test from "node:test";
import { nodeNameSuggestion, splitNodeLinks } from "./nodeNameSuggestion";

const ss = "ss://YWVzLTI1Ni1nY206cGFzcw==@example.com:8388";

test("node remarks are decoded once, preserving Chinese, emoji, plus signs and fragment text", () => {
  for (const scheme of ["ss", "vless", "trojan", "hysteria", "hysteria2", "hy2", "tuic"]) {
    const link = `${scheme}://credentials@example.com:8388#${encodeURIComponent("香港 🇭🇰 + 中转#01")}`;
    assert.equal(nodeNameSuggestion(link), "香港 🇭🇰 + 中转#01", scheme);
  }
  assert.equal(nodeNameSuggestion(`${ss}#香港+HK#01`), "香港+HK#01");
  assert.equal(nodeNameSuggestion(`${ss}#Tokyo%2520Node`), "Tokyo%20Node");
  assert.equal(nodeNameSuggestion(`  ${ss}#${encodeURIComponent("测试节点")}  `), "测试节点");
});

test("VMess ps and SSR remarks are read from UTF-8 standard or URL-safe base64", () => {
  const payload = JSON.stringify({ v: "2", ps: "香港 VMess 🐈", add: "example.com", port: "443" });
  for (const encoding of ["base64", "base64url"] as const) {
    assert.equal(nodeNameSuggestion(`vmess://${Buffer.from(payload).toString(encoding)}`), "香港 VMess 🐈");
  }
  const remark = Buffer.from("日本 SSR").toString("base64url");
  const ssr = Buffer.from(`example.com:8388:origin:aes-256-cfb:plain:cGFzcw/?remarks=${remark}`).toString("base64url");
  assert.equal(nodeNameSuggestion(`ssr://${ssr}`), "日本 SSR");
});

test("missing or partially pasted remarks never crash or create a fake name", () => {
  for (const value of ["", "not a URI #remark", ss, `${ss}#`, "vmess://!invalid", "vmess://e30=", "ssr://!invalid"]) assert.equal(nodeNameSuggestion(value), "", value);
  assert.equal(nodeNameSuggestion(`${ss}#bad%`), "bad%");
  assert.equal(nodeNameSuggestion(`${ss}#%E9%A6`), "%E9%A6");
  const notAName = Buffer.from(JSON.stringify({ ps: { unexpected: "object" } })).toString("base64");
  assert.equal(nodeNameSuggestion(`vmess://${notAName}`), "");
});

test("node splitting preserves commas within remarks and transport parameters", () => {
  const first = `${ss}?plugin=v2ray-plugin&alpn=h2,http/1.1#香港, 中转`;
  const second = "trojan://password@example.org:443#日本";
  assert.deepEqual(splitNodeLinks(first), [first]);
  assert.deepEqual(splitNodeLinks(`\n ${first}\r\n\n ${second} \n`), [first, second]);
  assert.deepEqual(splitNodeLinks(`${first}, ${second}`), [first, second]);
  assert.deepEqual(splitNodeLinks(" \r\n "), []);
});
