import { describe, expect, test } from 'bun:test';
import { auditSite, codeGraph, parseHeaders } from './audit.ts';

const enc = (s: string) => new TextEncoder().encode(s);
const site = (o: Record<string, string | Uint8Array>) => new Map(Object.entries(o).map(([k, v]) => [k, typeof v === 'string' ? enc(v) : v]));

describe('audit', () => {
  test('follows script tags, static and dynamic imports and re-exports', () => {
    const s = site({
      'index.html': '<script type="module" src="./app.js"></script>',
      'app.js': "import { a } from './lib/a.js';\nimport './side.js';\nconst d = () => import('./diag.js');",
      'lib/a.js': "export * from '../b.js'; export const a = 1;",
      'b.js': 'export const b = 2;',
      'side.js': '', 'diag.js': '',
    });
    const g = codeGraph(s);
    expect(g.reached.sort()).toEqual(['app.js', 'b.js', 'diag.js', 'index.html', 'lib/a.js', 'side.js']);
    expect(g.missing).toEqual([]);
  });

  test('names what is missing, of the wrong size, orphaned, test-only or cached for good without a hash', () => {
    const cat = { format: 2, assets: { t: { kind: 'plant', files: [{ p: 't/base.0123456789.bin', n: 3 }, { p: 't/gone.0123456789.bin', n: 1 }], materials: [] } } };
    const s = site({
      'index.html': '<script src="m.js"></script>', 'm.js': "import './x.js'; /*TEST_ONLY*/",
      'assets/catalog.json': JSON.stringify(cat), 'assets/t/base.0123456789.bin': new Uint8Array(4),
      'assets/t/plain.bin': new Uint8Array(1), 'stray.txt': 'x',
      '_headers': '/assets/*\n  Cache-Control: public, max-age=31556952, immutable\n',
    });
    const r = auditSite(s, { catalog: 'assets/catalog.json', scenes: [], testMarker: 'TEST_ONLY' });
    const errs = r.findings.filter((f) => f.level === 'error').map((f) => f.what).join('\n');
    expect(errs).toMatch(/x\.js, which is not in the site/);
    expect(errs).toMatch(/base\.0123456789\.bin is 4 bytes; its record says 3/);
    expect(errs).toMatch(/gone\.0123456789\.bin is named but not in the site/);
    expect(errs).toMatch(/m\.js ships test-only code/);
    expect(errs).toMatch(/covers files without a hash: assets\/catalog\.json/);
    expect(r.orphans).toContain('stray.txt');
    expect(r.orphans).toContain('assets/t/plain.bin');
  });

  test('parses _headers', () => {
    expect(parseHeaders('/a/*\n  X: 1\n  Y: 2\n\n/b\n  Z: 3')).toEqual([{ pattern: '/a/*', headers: ['X: 1', 'Y: 2'] }, { pattern: '/b', headers: ['Z: 3'] }]);
  });
});
