// Fails if inline event-handler attributes (onclick="…", onchange="…", …) creep back into the markup.
// Events are delegated instead — see src/actions.js. Part of `npm run lint`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = ['index.html', ...fs.readdirSync(path.join(root, 'src')).filter((f) => f.endsWith('.js')).map((f) => 'src/' + f)];
const INLINE = /\s(on(?:click|dblclick|change|input|blur|focus|keydown|keyup|keypress|mousedown|mouseup|mouseover|mouseout|submit|load|error))\s*=/gi;
let bad = 0;
for (const f of files) {
  if (f === 'src/actions.js') continue; // its comments mention the old form
  fs.readFileSync(path.join(root, f), 'utf8').split('\n').forEach((line, i) => {
    for (const m of line.matchAll(INLINE)) { bad++; console.error(`${f}:${i + 1}: inline handler ${m[1]}= — use data-action / data-on-* and delegate() instead`); }
  });
}
if (bad) { console.error(`\n${bad} inline handler(s) found.`); process.exit(1); }
console.log('No inline event handlers.');
