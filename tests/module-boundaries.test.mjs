import assert from "node:assert/strict";
import { isAbsolute, join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const sdk = join(root, "src/sdk");

const config = ts.getParsedCommandLineOfConfigFile(join(root, "tsconfig.json"), {}, {
  ...ts.sys,
  onUnRecoverableConfigFileDiagnostic: diagnostic => assert.fail(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")),
});
assert.ok(config, "Expected to load tsconfig.json");
assert.deepEqual(config.errors.map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, "\n")), []);

const { options } = config;
const host = ts.createCompilerHost(options, true);
host.getCurrentDirectory = () => root;
const resolutionCache = ts.createModuleResolutionCache(root, host.getCanonicalFileName, options);
const edgesByFile = new Map();

function isWithin(directory, file) {
  const path = relative(directory, file);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

function isProjectFile(file) {
  return file && isWithin(root, file) && !relative(root, file).split(sep).includes("node_modules");
}

function moduleEdges(file) {
  if (edgesByFile.has(file)) return edgesByFile.get(file);
  const source = host.getSourceFile(file, {
    languageVersion: options.target,
    impliedNodeFormat: ts.getImpliedNodeFormatForFile(file, undefined, host, options),
  });
  assert.ok(source, `Expected source file ${relative(root, file)}`);
  const edges = [];

  function visit(node) {
    let literal;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      literal = node.moduleSpecifier;
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      literal = node.moduleReference.expression;
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      literal = node.argument.literal;
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      literal = node.arguments[0];
      while (literal && ts.isParenthesizedExpression(literal)) literal = literal.expression;
    }

    if (literal && ts.isStringLiteralLike(literal)) {
      const specifier = literal.text;
      const mode = ts.getModeForUsageLocation(source, literal, options);
      const resolved = ts.resolveModuleName(specifier, file, options, host, resolutionCache, undefined, mode).resolvedModule;
      const { line } = source.getLineAndCharacterOfPosition(literal.getStart(source));
      edges.push({
        specifier, target: resolved?.resolvedFileName, packageName: resolved?.packageId?.name,
        location: `${relative(root, file)}:${line + 1}`,
      });
    }
    ts.forEachChild(node, visit);
  }

  visit(source);
  edgesByFile.set(file, edges);
  return edges;
}

function assertBoundary(roots, violationFor) {
  const visited = new Set();
  const violations = [];

  function walk(file, chain) {
    if (visited.has(file)) return;
    visited.add(file);
    for (const edge of moduleEdges(file)) {
      const next = [...chain, `${edge.location} imports ${JSON.stringify(edge.specifier)}`];
      const { specifier, target } = edge;
      const local = ts.isExternalModuleNameRelative(specifier) || specifier.startsWith("#")
        || specifier === "vain" || specifier.startsWith("vain/");
      const violation = violationFor(edge) ?? (!target && local ? "unresolved project import" : undefined);
      if (violation) {
        violations.push(`${next.join(" -> ")}: ${violation}${target ? ` (${relative(root, target)})` : ""}`);
      } else if (isProjectFile(target)) {
        walk(target, next);
      }
    }
  }

  assert.ok(roots.length, "Expected at least one boundary entry point");
  for (const file of roots) walk(file, []);
  assert.equal(violations.length, 0, `\n${violations.join("\n")}`);
}

test("SDK modules do not import Vain internals outside the SDK", () => {
  assertBoundary(config.fileNames.filter(file => isWithin(sdk, file)), ({ target }) =>
    isProjectFile(target) && !isWithin(sdk, target) ? "dependency outside the SDK" : undefined);
});

test("runtime/v1 has no reachable host, terminal, React, or Ink dependencies", () => {
  const uiPackages = ["react", "ink", "@types/react", "@types/ink"];
  assertBoundary([join(root, "src/runtime/v1.ts")], ({ specifier, target, packageName }) => {
    if (uiPackages.some(name => packageName === name || specifier === name || specifier.startsWith(`${name}/`))) {
      return "UI package dependency";
    }
    if (target && ["src/host", "src/terminal"].some(directory => isWithin(join(root, directory), target))) {
      return "host or terminal dependency";
    }
  });
});

test("generic engine does not reach the coding-turn wrapper", () => {
  const wrapper = join(root, "src/core/coding-turn.ts");
  assertBoundary([join(root, "src/runtime/engine.ts")], ({ target }) =>
    target === wrapper ? "dependency on the coding-turn wrapper" : undefined);
});
