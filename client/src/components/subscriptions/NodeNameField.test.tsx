import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { NodeNameField } from "./NodeNameField";

test("parsed remark is a faint native placeholder, never an actual input value", () => {
  const changes: string[] = [];
  const markup = renderToStaticMarkup(<NodeNameField value="" onChange={name => changes.push(name)} suggestion="香港 🇭🇰 01" multiple={false} />);
  const input = markup.match(/<input\b[^>]*>/)?.[0] || "";
  assert.match(input, /placeholder="香港 🇭🇰 01"/);
  assert.match(input, /value=""/);
  assert.match(input, /placeholder:text-muted-foreground\/60/);
  assert.match(input, /focus:placeholder:text-transparent/);
  assert.deepEqual(changes, [], "rendering a parsed remark must not fill the controlled name");
});

test("custom and existing names are retained; only explicit typing changes the value", () => {
  const changes: string[] = [];
  const field = NodeNameField({ value: "已有自定义名称", onChange: name => changes.push(name), suggestion: "另一条链接备注", multiple: false });
  const input = field.props.children[1];
  assert.equal(input.props.value, "已有自定义名称");
  assert.equal(input.props.onFocus, undefined, "focus must not clear an existing real name");
  input.props.onChange({ target: { value: "修改后的名称" } });
  assert.deepEqual(changes, ["修改后的名称"]);
  assert.match(renderToStaticMarkup(field), /value="已有自定义名称"/);
});

test("multiple nodes do not suggest the first node's remark as their shared name", () => {
  const markup = renderToStaticMarkup(<NodeNameField value="" onChange={() => {}} suggestion="不应该用作批量名称" multiple />);
  const input = markup.match(/<input\b[^>]*>/)?.[0] || "";
  assert.match(input, /placeholder="批量添加时使用每条链接自己的备注"/);
  assert.doesNotMatch(input, /不应该用作批量名称/);
  assert.match(input, /value=""/);
});
