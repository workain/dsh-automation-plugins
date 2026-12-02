import { isAbsolute, join } from 'node:path';

export function dshInstallDir() {
  const dir = process.env.DSH_INSTALL_DIR;
  if (!dir || !isAbsolute(dir)) {
    throw new Error('Set DSH_INSTALL_DIR to the absolute directory of the installed @deepseek-ai/dsh package.');
  }
  return dir;
}

export function dshInstallAnchor() {
  return join(dshInstallDir(), 'package.json');
}
