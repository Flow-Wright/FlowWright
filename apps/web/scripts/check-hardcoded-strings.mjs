// Syntactic scan for hard-coded translatable strings in migrated .tsx scopes,
// parsed with @babel/parser (a stable single-file parse; TypeScript 7 no longer
// ships the classic synchronous compiler API from its package root).
import { parse } from "@babel/parser";
import { readFile, readdir } from "node:fs/promises";
import { resolve, relative } from "node:path";

const root = resolve(new URL("../", import.meta.url).pathname);
async function collectTsx(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await collectTsx(path)));
    else if (entry.isFile() && entry.name.endsWith(".tsx"))
      files.push(relative(root, path));
  }
  return files;
}
const scopes = (await collectTsx(resolve(root, "src"))).sort();
const translatedAttributes = new Set([
  "alt",
  "aria-label",
  "placeholder",
  "title",
]);
const translatedCalls = new Set([
  "alert",
  "confirm",
  "notify",
  "success",
  "error",
  "info",
]);
const hasWords = (text) => /[A-Za-z]{2}/.test(text.replace(/FlowWright/g, ""));

// A no-substitution template is a TemplateLiteral with no interpolations; its
// text is the single cooked quasi. Returns the literal string or null.
const literalText = (node) => {
  if (!node) return null;
  if (node.type === "StringLiteral") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0)
    return node.quasis[0]?.value.cooked ?? "";
  return null;
};

// Generic syntactic walk: recurse into any child that is itself an AST node.
const walk = (node, visit) => {
  visit(node);
  for (const key in node) {
    if (key === "loc" || key === "start" || key === "end" || key === "range")
      continue;
    const child = node[key];
    if (Array.isArray(child)) {
      for (const c of child)
        if (c && typeof c.type === "string") walk(c, visit);
    } else if (child && typeof child.type === "string") {
      walk(child, visit);
    }
  }
};

const violations = [];
for (const scope of scopes) {
  const file = resolve(root, scope);
  const sourceText = await readFile(file, "utf8");
  const lines = sourceText.split(/\r?\n/);
  const ast = parse(sourceText, {
    sourceType: "module",
    plugins: ["typescript", "jsx"],
  });
  const ignored = (node) => {
    const start = node.loc.start.line - 1;
    return [lines[start], lines[start - 1]].some((line) =>
      /i18n-ignore\s+--\s+\S/.test(line ?? "")
    );
  };
  const report = (node, text, kind) => {
    if (!hasWords(text) || ignored(node)) return;
    violations.push(
      `${relative(root, file)}:${node.loc.start.line}:${
        node.loc.start.column + 1
      } ${kind}: ${JSON.stringify(text.trim())}`
    );
  };
  const visit = (node) => {
    if (node.type === "JSXText") report(node, node.value, "JSX text");
    if (node.type === "JSXExpressionContainer") {
      const text = literalText(node.expression);
      if (text !== null) report(node, text, "JSX expression");
    }
    if (
      node.type === "JSXAttribute" &&
      translatedAttributes.has(node.name.name) &&
      node.value &&
      node.value.type === "StringLiteral"
    )
      report(node, node.value.value, "attribute");
    if (node.type === "CallExpression" && node.arguments.length > 0) {
      const callee =
        node.callee.type === "MemberExpression" &&
        !node.callee.computed &&
        node.callee.property.type === "Identifier"
          ? node.callee.property.name
          : node.callee.type === "Identifier"
          ? node.callee.name
          : "";
      // Store-style notify(severity, message) uses its second argument; browser
      // dialogs and convenience methods such as success(message) use the first.
      const argument = node.arguments[callee === "notify" ? 1 : 0];
      const text = translatedCalls.has(callee) ? literalText(argument) : null;
      if (text !== null) report(argument, text, "user message");
    }
  };
  walk(ast.program, visit);
}

if (violations.length > 0) {
  console.error(
    `Hard-coded translatable strings found in migrated scopes:\n${violations.join(
      "\n"
    )}`
  );
  process.exitCode = 1;
} else {
  console.log(
    `No hard-coded translatable strings in ${scopes.length} migrated scopes`
  );
}
