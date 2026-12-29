// What the code of a frame makes and goes through (docs/design/0113-the-structure-of-the-renderer.md, section 11, rule 4).
// It starts at the function that draws a frame, follows each call that TypeScript can resolve, and counts by file:
// - made: `new`, an array, an object, a function, and an array method that gives a new array.
// - loops: a loop or an array method whose number of turns is not a number in the code.
// A call through an interface or a stored function is not followed. The counts are places in the code, not times that they run.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import ts from 'typescript';
import { ENGINE } from '../env.ts';

export interface Cost { made: number; loops: number }
const GIVES = new Set(['map', 'filter', 'flatMap', 'flat', 'slice', 'concat', 'split', 'entries', 'keys', 'values', 'fromEntries', 'from', 'assign', 'toSorted']);
const TURNS = new Set(['map', 'filter', 'flatMap', 'forEach', 'reduce', 'some', 'every', 'find', 'findIndex', 'sort']);

/** roots: a file under engine/ and the name of a function in it, or of a list of functions. source: files that are no files, for a test */
export function frameCost(roots: readonly (readonly [file: string, name: string])[], source: Readonly<Record<string, string>> = {}): Record<string, Cost> {
  const options: ts.CompilerOptions = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, allowImportingTsExtensions: true, noEmit: true, skipLibCheck: true, strict: true, types: ['@webgpu/types'], lib: ['lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'] };
  const host = ts.createCompilerHost(options), read = host.readFile.bind(host), there = host.fileExists.bind(host), held = new Map(Object.entries(source).map(([f, s]) => [`${ENGINE}/${f}`, s]));
  host.readFile = (f) => held.get(f) ?? read(f); host.fileExists = (f) => held.has(f) || there(f);
  host.getSourceFile = (f, v) => { const s = host.readFile(f); return s === undefined ? undefined : ts.createSourceFile(f, s, v, true); };
  const program = ts.createProgram([...new Set(roots.map(([f]) => `${ENGINE}/${f}`))], options, host), checker = program.getTypeChecker(), out: Record<string, Cost> = {};
  /** the bodies to go through; the nodes that are counted (a function in a function is reached twice) */
  const seen = new Set<ts.Node>(), next: ts.Node[] = [], done = new Set<ts.Node>();
  const inside = (n: ts.Node): boolean => { const f = n.getSourceFile().fileName; return f.startsWith(`${ENGINE}/src/`) || held.has(f); };
  const bodyOf = (d: ts.Node | undefined): ts.Node | undefined => {
    if (!d) return undefined;
    if (ts.isVariableDeclaration(d) || ts.isPropertyDeclaration(d) || ts.isPropertyAssignment(d)) { const i = d.initializer; return i && (ts.isArrowFunction(i) || ts.isFunctionExpression(i)) ? i.body : undefined; }
    return ts.isFunctionLike(d) ? (d as ts.FunctionLikeDeclaration).body : undefined;
  };
  const follow = (d: ts.Node | undefined): void => { const b = bodyOf(d); if (b && inside(b) && !seen.has(b)) { seen.add(b); next.push(b); } };
  const fixed = (e: ts.Expression | undefined): boolean => {
    if (!e) return false; if (ts.isNumericLiteral(e) || ts.isArrayLiteralExpression(e)) return true;
    if (ts.isAsExpression(e) || ts.isParenthesizedExpression(e)) return fixed(e.expression);
    const t = checker.getTypeAtLocation(e); return t.isNumberLiteral() || checker.isTupleType(t);
  };
  const count = (n: ts.Node, c: Cost): void => {
    if (done.has(n)) return; done.add(n);
    if (ts.isNewExpression(n) || ts.isArrayLiteralExpression(n) || ts.isObjectLiteralExpression(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n)) c.made++;
    if (ts.isForInStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n)) c.loops++;
    if (ts.isForOfStatement(n) && !fixed(n.expression)) c.loops++;
    if (ts.isForStatement(n) && !(n.condition && ts.isBinaryExpression(n.condition) && (fixed(n.condition.right) || fixed(n.condition.left)))) c.loops++;
    if (ts.isNewExpression(n)) { const s = checker.getSymbolAtLocation(n.expression), k = (s && s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s)?.valueDeclaration; if (k && ts.isClassLike(k)) follow(k.members.find((m) => ts.isConstructorDeclaration(m))); }
    if (ts.isCallExpression(n)) {
      const f = n.expression, d = checker.getResolvedSignature(n)?.declaration;
      if (d && inside(d)) follow(d.parent && (ts.isVariableDeclaration(d.parent) || ts.isPropertyDeclaration(d.parent)) ? d.parent : d);
      else if (ts.isPropertyAccessExpression(f)) { if (GIVES.has(f.name.text)) c.made++; if (TURNS.has(f.name.text) && !fixed(f.expression)) c.loops++; }
    }
    if (ts.isPropertyAccessExpression(n)) for (const d of checker.getSymbolAtLocation(n.name)?.declarations ?? []) if (ts.isGetAccessor(d)) follow(d);
    ts.forEachChild(n, (k) => count(k, c));
  };
  for (const [file, name] of roots) {
    const sf = program.getSourceFile(`${ENGINE}/${file}`); if (!sf) throw new Error(`no file ${file}`); const before = next.length;
    const find = (n: ts.Node): void => { if ((ts.isFunctionDeclaration(n) || ts.isVariableDeclaration(n) || ts.isMethodDeclaration(n)) && n.name?.getText() === name) { const i = ts.isVariableDeclaration(n) ? n.initializer : undefined; if (i && !bodyOf(n)) next.push(i); else follow(n); } ts.forEachChild(n, find); };
    find(sf); if (next.length === before) throw new Error(`no function ${name} in ${file}`);
  }
  while (next.length) { const b = next.pop()!, f = relative(ENGINE, b.getSourceFile().fileName).replaceAll('\\', '/'); count(b, out[f] ??= { made: 0, loops: 0 }); }
  return Object.fromEntries(Object.entries(out).filter(([, c]) => c.made || c.loops).sort(([a], [b]) => a < b ? -1 : 1));
}

/** where a frame starts: its turn of the loop, its drawing, and the passes, which the graph calls through an interface */
export const FRAME = [['src/engine/open.ts', 'loop'], ['src/engine/open.ts', 'render'], ['src/engine/open.ts', 'PASSES'], ['src/units/steam.ts', 'record'], ['src/features/pool/pool.ts', 'record'], ['src/features/pool/pool.ts', 'recordMirror']] as const;
export const HELD = `${ENGINE}/tools/scan/frame_cost.json`;

// bun tools/scan/frame_cost.ts: writes the counts. A sum that went up is an error (a move between files changes no sum)
if (process.argv[1]?.replaceAll('\\', '/').endsWith('/scan/frame_cost.ts')) {
  const sum = (l: Record<string, Cost>): Cost => Object.values(l).reduce((a, c) => ({ made: a.made + c.made, loops: a.loops + c.loops }), { made: 0, loops: 0 });
  const now = frameCost(FRAME), n = sum(now), was = existsSync(HELD) ? JSON.parse(readFileSync(HELD, 'utf8')) as Record<string, Cost> : null, w = was && sum(was);
  if (was && w && (n.made > w.made || n.loops > w.loops)) {
    console.error('the frame makes more, or has more loops over the scene, than before:', { was: w, now: n }, Object.fromEntries(Object.entries(now).filter(([f, c]) => c.made > (was[f]?.made ?? 0) || c.loops > (was[f]?.loops ?? 0)))); process.exit(1);
  }
  writeFileSync(HELD, JSON.stringify(now, null, 2) + '\n'); console.log(n);
}
