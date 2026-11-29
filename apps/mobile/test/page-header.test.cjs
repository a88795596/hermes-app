const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const test = require("node:test");
const ts = require("typescript");

function mountHeader(props) {
  const values = [];
  let cursor = 0;
  const exports = {};
  const jsx = (type, props) => ({ type, props });
  const source = ts.transpileModule(readFileSync(require.resolve("../src/ui/page-header.tsx"), "utf8"), {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
  }).outputText;
  new Function("exports", "require", source)(exports, (name) => {
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
    if (name === "react") return {
      useState(initial) {
        const index = cursor++;
        if (!(index in values)) values[index] = initial;
        return [values[index], (value) => { values[index] = value; }];
      },
    };
    if (name === "react-native") return { StyleSheet: { create: (styles) => styles }, Text: "Text", View: "View" };
    if (name === "./theme") return { useTheme: () => ({ colors: {}, styles: {} }) };
    throw new Error(`Unexpected dependency: ${name}`);
  });
  return () => { cursor = 0; return exports.PageHeader(props); };
}

function find(node, predicate) {
  if (Array.isArray(node)) return node.map((child) => find(child, predicate)).find(Boolean);
  if (!node?.props) return;
  if (predicate(node)) return node;
  return find(node.props.children, predicate);
}
const flatten = (style) => Object.assign({}, ...[style].flat(Infinity));

test("左右操作宽度变化时标题保持页面居中，长标题单行且保留完整无障碍名称", () => {
  const title = "一个需要截尾显示的很长页面标题";
  const leading = { type: "Control", props: { name: "返回" } };
  const trailing = { type: "Control", props: { name: "保存中…" } };
  const render = mountHeader({ title, leading, trailing });
  const side = (child) => find(render(), (node) => node.props.children === child && node.props.onLayout);
  const titleArea = () => find(render(), (node) => {
    const style = flatten(node.props.style);
    return typeof style.left === "number" && typeof style.right === "number";
  });
  const measure = (child, width) => side(child).props.onLayout({ nativeEvent: { layout: { width } } });

  for (const [left, right] of [[48, 104], [88, 48], [0, 0]]) {
    measure(leading, left);
    measure(trailing, right);
    const { left: insetLeft, right: insetRight } = flatten(titleArea().props.style);
    assert.equal(insetLeft, Math.max(48, left, right) + 32);
    assert.equal(insetLeft, insetRight, "较宽一侧需要在两边留出同样的空间");
  }
  const label = find(render(), (node) => node.type === "Text" && node.props.accessibilityRole === "header");
  assert.equal(label.props.children, title);
  assert.equal(label.props.accessibilityLabel, title);
  assert.equal(label.props.numberOfLines, 1);
  assert.equal(flatten(label.props.style).textAlign, "center");
});

test("会话标题或档案别名与状态紧邻，两侧操作不等宽时整组仍居中", () => {
  const alias = { type: "ProfileTitle", props: { children: "研究助手" } };
  const subtitle = { type: "ConversationStatus", props: {} };
  const leading = { type: "Control", props: { name: "返回" } };
  const trailing = { type: "Control", props: { name: "模型设置" } };
  for (const title of [alias, "研究会话"]) {
    const props = { title, subtitle, leading, trailing };
    const render = mountHeader(props);
    const side = (control) => find(render(), (node) => node.props.children === control && node.props.onLayout);
    for (const [left, right] of [[48, 112], [96, 48]]) {
      for (const [control, width] of [[leading, left], [trailing, right]]) {
        const container = side(control);
        const style = flatten(container.props.style);
        assert.ok(style.minWidth >= 44 && style.minHeight >= 44, "两侧操作保留触摸区域");
        container.props.onLayout({ nativeEvent: { layout: { width } } });
      }
      const header = render();
      const group = find(header, (node) => Array.isArray(node.props.children) && node.props.children.includes(subtitle));
      const [heading, status] = group.props.children;
      if (title === alias) assert.equal(heading, alias);
      else assert.equal(heading.props.accessibilityLabel, title);
      assert.equal(status, subtitle);
      const style = flatten(group.props.style);
      assert.equal(style.flexDirection ?? "column", "column");
      assert.equal(style.gap, 4);
      assert.equal(style.flex, 1);
      assert.equal(header.props.children[1], group, "居中组位于两个操作之间");
      assert.equal(left + style.marginStart, Math.max(left, right));
      assert.equal(right + style.marginEnd, left + style.marginStart);
    }
    props.subtitle = false;
    const hidden = render();
    assert.equal(find(hidden, (node) => node === subtitle), undefined);
    assert.equal(flatten(hidden.props.style).minHeight, 56);
    const titleArea = hidden.props.children[1];
    const hiddenStyle = flatten(titleArea.props.style);
    assert.equal(hiddenStyle.position, "absolute");
    assert.equal(hiddenStyle.left, hiddenStyle.right);
    assert.ok(find(titleArea, (node) => node === alias || node.props.accessibilityLabel === title));
    assert.ok(side(leading) && side(trailing));
  }
});
