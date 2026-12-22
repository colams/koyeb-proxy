import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
fs.cpSync(path.join(root, 'src', 'renderer'), path.join(root, 'dist', 'renderer'), { recursive: true });
console.log('copied renderer → dist/renderer');
