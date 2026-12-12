const { readFileSync } = require("node:fs");
const ts = require("typescript");

const compiled = new Map();

function loadChat(file, dependency) {
  if (!compiled.has(file)) {
    const source = ts.transpileModule(readFileSync(require.resolve(`../src/chat/${file}.tsx`), "utf8"), {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
    }).outputText;
    compiled.set(file, new Function("exports", "require", source));
  }
  const exported = {};
  compiled.get(file)(exported, (name) => name === "./conversation-transcript"
    ? loadChat("conversation-transcript", dependency) : dependency(name));
  return exported;
}

// Exercise the actual cell wrapper and only the rows in the simulated render window.
function renderTranscript(props, options = {}) {
  const { data, initialNumToRender, keyExtractor, renderItem, CellRendererComponent } = props;
  const start = options.first ?? 0;
  const cells = data.slice(start, start + initialNumToRender).map((item, offset) => {
    const index = start + offset;
    const key = keyExtractor(item, index);
    const cell = CellRendererComponent({
      item, index, cellKey: key, children: renderItem({ index, item }),
      onLayout: (event) => options.onCellLayout?.(index, event),
    });
    return { ...cell, key };
  });
  return { type: "FlatList", props: { ...props, children: [props.ListHeaderComponent, ...cells] } };
}

module.exports = { loadChat, renderTranscript };
