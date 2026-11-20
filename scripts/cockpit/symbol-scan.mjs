// 符号使用范围扫描：用 TypeScript AST 找出「从某模块导入的某个导出符号」在哪些文件被使用，
// 再与 docs/invariants.json 中 type=symbol 的 allowed 前缀比对。
//
// 能识别的写法（都按「使用」算）：
//   import { approvalProof } from "@ll/durable-kernel"            及其别名 `as x` 后对 x 的引用
//   import * as k from "@ll/durable-kernel"; k.approvalProof(...)  命名空间访问
//   export { approvalProof } from "@ll/durable-kernel"             再导出（视为把能力泄露出去）
//   const { approvalProof } = await import("@ll/durable-kernel")   动态 import 解构
//   (await import("@ll/durable-kernel")).approvalProof             动态 import 属性访问
//   require("@ll/durable-kernel") 的同上两种写法
// 模块匹配：包名本身，或解析后落在该包目录下的相对路径（例如 ../../packages/durable-kernel/src/approval.js）。
// 已知局限：不跟踪把函数赋给别的变量后再跨文件传递的情况（第一次导入处仍会被报出）。
import ts from "typescript";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative, dirname, resolve, sep } from "node:path";

const toPosix = (p) => p.split(sep).join("/");

export function listSourceFiles(root, globsRoots) {
  const out = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist") continue;
      const p = join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(name) && !name.endsWith(".d.ts")) out.push(toPosix(relative(root, p)));
    }
  };
  for (const g of globsRoots) {
    // 只支持 "apps/*/src" 这种单层通配
    const parts = g.split("/");
    let dirs = [root];
    for (const part of parts) {
      const next = [];
      for (const d of dirs) {
        if (part === "*") {
          if (!existsSync(d)) continue;
          for (const n of readdirSync(d)) if (statSync(join(d, n)).isDirectory()) next.push(join(d, n));
        } else next.push(join(d, part));
      }
      dirs = next;
    }
    dirs.forEach(walk);
  }
  return [...new Set(out)].sort();
}

function moduleMatches(spec, fromFile, root, rule) {
  if (spec === rule.module || spec.startsWith(rule.module + "/")) return true;
  if (spec.startsWith(".")) {
    const abs = toPosix(relative(root, resolve(root, dirname(fromFile), spec)));
    return abs === rule.modulePath || abs.startsWith(rule.modulePath + "/");
  }
  return false;
}

/** 扫描单个文件，返回 [{line, col, kind, text}] */
export function scanFile(root, file, rule) {
  const src = readFileSync(join(root, file), "utf8");
  if (!src.includes(rule.symbol)) return [];
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const hits = [];
  const locals = new Set(); // 指向该符号的本地名
  const namespaces = new Set(); // 指向该模块的命名空间本地名
  const at = (node, kind) => {
    const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    const text = src.split("\n")[line].trim();
    hits.push({ file, line: line + 1, col: character + 1, kind, text: text.length > 160 ? text.slice(0, 157) + "…" : text });
  };
  const isTargetModuleExpr = (n) => {
    // import("x") 或 require("x")，可能被 await / 括号包裹
    while (n && (ts.isAwaitExpression(n) || ts.isParenthesizedExpression(n))) n = n.expression;
    if (!n || !ts.isCallExpression(n) || !n.arguments[0] || !ts.isStringLiteralLike(n.arguments[0])) return false;
    const isImport = n.expression.kind === ts.SyntaxKind.ImportKeyword;
    const isRequire = ts.isIdentifier(n.expression) && n.expression.text === "require";
    return (isImport || isRequire) && moduleMatches(n.arguments[0].text, file, root, rule);
  };

  // 第一遍：收集绑定
  const collect = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && moduleMatches(node.moduleSpecifier.text, file, root, rule)) {
      const b = node.importClause?.namedBindings;
      if (b && ts.isNamedImports(b)) {
        for (const el of b.elements) {
          if ((el.propertyName ?? el.name).text === rule.symbol) { locals.add(el.name.text); at(el, "import"); }
        }
      } else if (b && ts.isNamespaceImport(b)) namespaces.add(b.name.text);
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) && moduleMatches(node.moduleSpecifier.text, file, root, rule)) {
      if (!node.exportClause) at(node, "re-export *");
      else if (ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) if ((el.propertyName ?? el.name).text === rule.symbol) at(el, "re-export");
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer && isTargetModuleExpr(node.initializer)) {
      if (ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          const key = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : ts.isIdentifier(el.name) ? el.name.text : "";
          if (key === rule.symbol && ts.isIdentifier(el.name)) { locals.add(el.name.text); at(el, "dynamic-import"); }
        }
      } else if (ts.isIdentifier(node.name)) namespaces.add(node.name.text);
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === rule.symbol && isTargetModuleExpr(node.expression)) at(node, "dynamic-import");
    ts.forEachChild(node, collect);
  };
  collect(sf);

  // 第二遍：引用
  const refs = (node) => {
    if (ts.isIdentifier(node) && locals.has(node.text)) {
      const p = node.parent;
      const isDecl =
        (ts.isImportSpecifier(p)) ||
        (ts.isBindingElement(p)) ||
        (ts.isPropertyAccessExpression(p) && p.name === node) ||
        (ts.isPropertyAssignment(p) && p.name === node) ||
        (ts.isPropertySignature?.(p) && p.name === node);
      if (!isDecl) at(node, ts.isCallExpression(p) && p.expression === node ? "call" : "reference");
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === rule.symbol && ts.isIdentifier(node.expression) && namespaces.has(node.expression.text)) {
      at(node, ts.isCallExpression(node.parent) && node.parent.expression === node ? "call" : "reference");
    }
    if (ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression) && namespaces.has(node.expression.text) &&
        ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === rule.symbol) at(node, "reference");
    ts.forEachChild(node, refs);
  };
  refs(sf);
  return hits;
}

/**
 * rule: { id, symbol, module, modulePath, roots: string[], allowed: string[] }
 * 返回 { usages: [...所有命中], violations: [...不在 allowed 前缀下的命中], scannedFiles }
 */
export function scanSymbolRule(root, rule) {
  const files = listSourceFiles(root, rule.roots);
  const usages = files.flatMap((f) => scanFile(root, f, rule));
  const violations = usages.filter((u) => !rule.allowed.some((a) => u.file.startsWith(a)));
  return { usages, violations, scannedFiles: files.length };
}
