// Write a copy of a cluster store whose index names a checksum for each file and one for itself (src/store/checksum.ts).
// The store it reads stays as it is: the copy goes to a folder that is not there yet. A store with a fault is refused
// first, so a checksum never makes damage look sound.
// usage (from engine/): bun tools/add_checksums.ts <store folder> <new folder>   (the store holds geo.json)
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { indexText } from '../src/store/checksum.ts';
import { checkGeoIndex, readGeoIndex } from '../src/store/contract.ts';
import { unfilterPage } from '../src/store/page-codec.ts';

const stop = (t: string): never => { console.log(t); process.exit(1); };
const [from, to] = process.argv.slice(2).map((p) => resolve(p));
if (!from || !to) stop('usage: bun tools/add_checksums.ts <store folder> <new folder>');
const at = join(from!, 'geo.json'); if (!existsSync(at)) stop(`${from}: no geo.json`);
if (existsSync(to!)) stop(`${to} is there already: name a new folder`);
if (to!.replace(/\\/g, '/').startsWith(from!.replace(/\\/g, '/') + '/')) stop(`${to} lies in the store it would copy`);
const g = readGeoIndex(new Uint8Array(readFileSync(at)), at);
const faults = checkGeoIndex(g, (p) => { const f = join(from!, p); return existsSync(f) ? new Uint8Array(readFileSync(f)) : null; }, (b) => unfilterPage(new Uint8Array(inflateRawSync(b))));
if (faults.length) stop(`${from}: ${faults.length} faults, no checksum written\n  ${faults.slice(0, 20).join('\n  ')}`);
cpSync(from!, to!, { recursive: true });
const text = indexText(g, (p) => new Uint8Array(readFileSync(join(to!, p))));
writeFileSync(join(to!, 'geo.json'), text);
const again = checkGeoIndex(readGeoIndex(new Uint8Array(readFileSync(join(to!, 'geo.json'))), join(to!, 'geo.json')), (p) => new Uint8Array(readFileSync(join(to!, p))), (b) => unfilterPage(new Uint8Array(inflateRawSync(b))));
if (again.length) stop(`${to}: ${again.length} faults after the copy\n  ${again.slice(0, 20).join('\n  ')}`);
console.log(`${to}: ${(text.match(/"h":"/g) ?? []).length} files with a checksum, geo.json ${readFileSync(at).length} -> ${text.length} B`);
