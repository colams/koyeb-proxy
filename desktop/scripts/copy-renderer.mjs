import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
fs.cpSync(path.join(root, 'src', 'renderer'), path.join(root, 'dist', 'renderer'), { recursive: true });
console.log('copied renderer → dist/renderer');
// 图标资源（app icon / 托盘图）也复制到 dist，main 进程从 __dirname/resources/icon 读取。
fs.cpSync(path.join(root, 'resources', 'icon'), path.join(root, 'dist', 'resources', 'icon'), { recursive: true });
console.log('copied resources/icon → dist/resources/icon');