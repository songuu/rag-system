import { defineConfig, globalIgnores } from "eslint/config";
import { createRequire } from "node:module";
import eslintReact from "@eslint-react/eslint-plugin";

// These installed Next configs export CommonJS arrays. Load the same objects
// without Node's expensive ESM named-export discovery; rules/ignores stay unchanged.
const loadCommonJsConfig = createRequire(import.meta.url);
const nextVitals = loadCommonJsConfig("eslint-config-next/core-web-vitals");
const nextTs = loadCommonJsConfig("eslint-config-next/typescript");

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    plugins: {
      "@eslint-react": eslintReact,
    },
    rules: {
      // eslint-plugin-react 7.37.x still calls pre-ESLint-10 rule context
      // helpers in React rules. Disable legacy plugin rules and restore
      // critical React 19 / JSX safety checks via ESLint 10-native @eslint-react.
      "react/display-name": "off",
      "react/jsx-key": "off",
      "react/jsx-no-comment-textnodes": "off",
      "react/jsx-no-duplicate-props": "off",
      "react/jsx-no-target-blank": "off",
      "react/jsx-no-undef": "off",
      "react/jsx-uses-react": "off",
      "react/jsx-uses-vars": "off",
      "react/no-children-prop": "off",
      "react/no-danger-with-children": "off",
      "react/no-deprecated": "off",
      "react/no-direct-mutation-state": "off",
      "react/no-find-dom-node": "off",
      "react/no-is-mounted": "off",
      "react/no-render-return-value": "off",
      "react/no-string-refs": "off",
      "react/no-unescaped-entities": "off",
      "react/no-unknown-property": "off",
      "react/no-unsafe": "off",
      "react/prop-types": "off",
      "react/react-in-jsx-scope": "off",
      "react/require-render-return": "off",
      "@eslint-react/no-missing-key": "error",
      "@eslint-react/no-duplicate-key": "error",
      "@eslint-react/jsx-no-children-prop": "error",
      "@eslint-react/jsx-no-comment-textnodes": "error",
      "@eslint-react/dom-no-dangerously-set-innerhtml-with-children": "error",
      "@eslint-react/dom-no-void-elements-with-children": "error",
      "@eslint-react/no-direct-mutation-state": "error",
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    ".next-publication/**",
    "out/**",
    "build/**",
    // Agent-generated scratch bundles are not maintained project source.
    ".codex-tmp/**",
    // Temporary Docker build contexts contain the bundled worker and its dependencies.
    ".tmp-codex-graph-worker-*/**",
    "next-env.d.ts",
    // Runtime documents and private sessions are not source files; prune before traversal.
    "data/**",
  ]),
]);

export default eslintConfig;
