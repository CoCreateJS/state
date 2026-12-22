const fs = require('node:fs');
const path = require('node:path');

const clientSource = fs.readFileSync(path.join(__dirname, '../src/client.js'), 'utf8');
const startMarker = 'const ids =';
const endMarker = 'const { localStorage, sessionStorage } = globalThis;';
const start = clientSource.indexOf(startMarker);
const end = clientSource.indexOf(endMarker, start);
if (start < 0 || end < 0) throw new Error('Could not locate createState implementation in src/client.js');

const factorySource = clientSource.slice(start, end).trim();

function loadCreateState() {
    const source = factorySource.replace('export function createState', 'function createState');
    return new Function('getData', 'setData', 'queryElements', `${source}\nreturn createState;`)(undefined, undefined, undefined);
}

module.exports = { factorySource, loadCreateState };
