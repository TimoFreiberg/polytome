import { defineConfig } from "vite";
import solid from "vite-plugin-solid";
import { types as t, type PluginObj } from "@babel/core";
function sourceLabels(): PluginObj {
  return {
    visitor: {
      Program(path, state) {
        const file = state.filename?.split("/src/").pop();
        if (!file || !file.endsWith(".tsx")) return;
        path.traverse({
          JSXOpeningElement(node) {
            const name = node.node.name;
            if (
              !t.isJSXIdentifier(name) ||
              !/^[a-z]/.test(name.name) ||
              !node.node.loc
            )
              return;
            node.node.attributes.push(
              t.jsxAttribute(
                t.jsxIdentifier("data-pt-source"),
                t.stringLiteral(file + ":" + node.node.loc.start.line),
              ),
            );
          },
        });
      },
    },
  };
}
export default defineConfig(({ command }) => ({
  plugins: [
    solid({
      babel: {
        plugins:
          command === "serve" || process.env.PT_GUI_FEEDBACK !== "0"
            ? [sourceLabels]
            : [],
      },
    }),
  ],
  server: { strictPort: true, port: 5173 },
  build: { target: "es2022", emptyOutDir: true },
}));
