import { Menu, Tray, nativeImage, screen } from 'electron';
import type { NativeImage } from 'electron';
import * as path from 'node:path';

import { buildTrayMenuTemplate } from './tray-status';
import type { TrayStatus } from './tray-status';

/** resources 目录下的图标文件（构建产物，见 scripts/build-icons.mjs）。 */
const ICON_DIR = 'icon';
export const APP_ICON_FILE = 'kp-icon-512.png';
const TRAY_ICON = 'kp-tray-template.png';
const TRAY_ICON_2X = 'kp-tray-template@2x.png';
const TRAY_ICON_WIN = 'kp-tray-windows-16.png';

/**
 * 选择托盘图标文件：macOS 用模板图（黑色 + alpha，系统按菜单栏明暗自动着色，
 * Retina 屏取 @2x）；Windows 用彩色小图；其它平台回退到 32px 应用图标。
 */
export function trayIconPath(resourcesDir: string, platform: NodeJS.Platform, retina: boolean): string {
  if (platform === 'darwin') {
    return path.join(resourcesDir, ICON_DIR, retina ? TRAY_ICON_2X : TRAY_ICON);
  }
  if (platform === 'win32') {
    return path.join(resourcesDir, ICON_DIR, TRAY_ICON_WIN);
  }
  return path.join(resourcesDir, ICON_DIR, 'kp-icon-32.png');
}

/** 客户端应用图标（窗口 / Dock / 打包用）。 */
export function appIconPath(resourcesDir: string): string {
  return path.join(resourcesDir, ICON_DIR, APP_ICON_FILE);
}

/** 程序内生成的兜底托盘图（18x18 点阵）：资源文件缺失时保证菜单栏图标不缺席。 */
function fallbackTrayImage(): NativeImage {
  const size = 18;
  const buf = Buffer.alloc(size * size * 4);
  const cx = 6.5, cy = 9, rOuter = 6.2, rInner = 4.1;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dx = x - cx, dy = y - cy;
      const d2 = dx * dx + dy * dy;
      const inRing = d2 <= rOuter * rOuter && d2 >= rInner * rInner;
      const inShaft = x >= 12 && x <= 15 && y >= 8 && y <= 10;
      const inArrow = x >= 14 && x <= 17 && y >= 5 && y <= 13 && Math.abs(y - 9) <= x - 13;
      const o = (y * size + x) * 4;
      const hit = inRing || inShaft || inArrow;
      buf[o] = 0;
      buf[o + 1] = 0;
      buf[o + 2] = 0;
      buf[o + 3] = hit ? 255 : 0;
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

/** 读取托盘图标；macOS 标记 template image。文件缺失时用程序内点阵兜底。 */
export function loadTrayIcon(resourcesDir: string, platform: NodeJS.Platform, retina: boolean): NativeImage {
  let image = nativeImage.createFromPath(trayIconPath(resourcesDir, platform, retina));
  if (image.isEmpty()) image = fallbackTrayImage();
  if (platform === 'darwin') image.setTemplateImage(true);
  return image;
}

/** 当前主显示器是否 Retina（菜单栏 @2x 需要）。调用时机在 app ready 之后。 */
export function isRetinaDisplay(): boolean {
  try {
    return screen.getPrimaryDisplay().scaleFactor >= 2;
  } catch {
    return false;
  }
}

/** 创建系统托盘（任务栏/菜单栏图标）并挂上状态菜单。 */
export function createTray(resourcesDir: string, status: TrayStatus, showWindow: () => void, quit: () => void): Tray | null {
  const image = loadTrayIcon(resourcesDir, process.platform, isRetinaDisplay());
  if (image.isEmpty()) return null;
  const tray = new Tray(image);
  tray.setToolTip('PoC Tool');
  tray.setContextMenu(Menu.buildFromTemplate(buildTrayMenuTemplate(status, { showWindow, quit })));
  tray.on('click', showWindow);
  return tray;
}

/** 刷新托盘菜单（流量与开关状态变化时调用）。 */
export function refreshTrayMenu(tray: Tray | null, status: TrayStatus, showWindow: () => void, quit: () => void): void {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate(buildTrayMenuTemplate(status, { showWindow, quit })));
}