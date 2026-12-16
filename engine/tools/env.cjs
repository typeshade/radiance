// tools/env.ts for the .cjs tools: the scene store (ENGINE_STORE), engine/out, and playwright-core (PLAYWRIGHT_CORE).
const path = require('path');
const slash = (p) => p.replace(/\\/g, '/');
const ENGINE = slash(path.resolve(__dirname, '..'));
const STORE = slash(process.env.ENGINE_STORE || 'D:/poc/forest/site').replace(/\/$/, '');
const OUT = ENGINE + '/out', SITE = OUT + '/site', SITE_TEST = OUT + '/site_test', REPORT = OUT + '/report';
// playwright-core is no dependency of the engine (no install): PLAYWRIGHT_CORE names a folder that holds it
const PLAYWRIGHT_CORE = process.env.PLAYWRIGHT_CORE || 'D:/poc/vtex/node_modules/playwright-core';
const siteRoots = () => (process.env.SITE_ROOTS ? process.env.SITE_ROOTS.split(';').map((r) => path.resolve(r)) : [path.resolve(SITE)]);
module.exports = { ENGINE, STORE, OUT, SITE, SITE_TEST, REPORT, PLAYWRIGHT_CORE, siteRoots };
