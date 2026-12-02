/* eslint-env node, es2020 */
import {
  ILock,
  installPackagesToEmscriptenFS,
  removePackagesFromEmscriptenFS,
  updatePackagesInEmscriptenFS
} from '../../../packages/mambajs/src';
import {
  createEmscriptenModule,
  initUntarJSForNode
} from '../../emscripten-helpers';
import { createTarGz, serveFiles } from '../../archive-helpers';
import { expect } from 'earl';

const read = (FS: any, path: string) =>
  new TextDecoder().decode(FS.readFile(path));
const exists = (FS: any, path: string) => FS.analyzePath(path, true).exists;

const lock = (packages: ILock['packages']): ILock => ({
  lockVersion: '1.0.4',
  platform: 'emscripten-wasm32',
  specs: [],
  channels: [],
  channelInfo: {},
  packages,
  pipPackages: {}
});

const pkg = (name: string, version: string) => ({
  name,
  version,
  build: '0',
  subdir: 'noarch',
  channel: 'local'
});

async function main() {
  const untarjs = await initUntarJSForNode();
  const restoreFetch = serveFiles({
    'tool-1.0-0.tar.gz': createTarGz([
      { name: 'share/common/', typeflag: '5' },
      { name: 'share/common/v1-only.txt', content: 'v1 only' },
      { name: 'bin/tool', content: 'v1', mode: 0o755 },
      { name: 'bin/tool-link', typeflag: '2', linkname: 'tool' }
    ]),
    'tool-2.0-0.tar.gz': createTarGz([
      { name: 'bin/tool', content: 'v2', mode: 0o750 },
      { name: 'bin/tool-link', typeflag: '2', linkname: 'tool' }
    ]),
    // Another package using the same directory
    'other-1.0-0.tar.gz': createTarGz([
      { name: 'share/common/other.txt', content: 'other' }
    ])
  });

  try {
    const Module = await createEmscriptenModule();
    const { FS } = Module;
    const oldLock = lock({
      'tool-1.0-0.tar.gz': pkg('tool', '1.0'),
      'other-1.0-0.tar.gz': pkg('other', '1.0')
    });
    const newLock = lock({
      'tool-2.0-0.tar.gz': pkg('tool', '2.0'),
      'other-1.0-0.tar.gz': pkg('other', '1.0')
    });

    const installed = await installPackagesToEmscriptenFS({
      packages: { packages: oldLock.packages, pipPackages: {} },
      channels: {},
      pkgRootUrl: 'https://example.com',
      Module,
      untarjs
    });
    expect(read(FS, '/bin/tool-link')).toEqual('v1');

    // tool 1.0 is replaced by 2.0, its directory is kept as other files are in it
    const updated = await updatePackagesInEmscriptenFS({
      oldLock,
      newLock,
      Module,
      paths: installed.paths as any,
      pkgRootUrl: 'https://example.com',
      untarjs
    });

    expect(Object.keys(updated.paths).sort()).toEqual([
      'other-1.0-0.tar.gz',
      'tool-2.0-0.tar.gz'
    ]);
    expect(exists(FS, '/share/common/v1-only.txt')).toEqual(false);
    expect(read(FS, '/share/common/other.txt')).toEqual('other');
    expect(read(FS, '/bin/tool')).toEqual('v2');
    expect(FS.stat('/bin/tool').mode & 0o777).toEqual(0o750);
    expect(FS.isLink(FS.lstat('/bin/tool-link').mode)).toEqual(true);
    expect(read(FS, '/bin/tool-link')).toEqual('v2');

    // Removing everything leaves nothing behind
    await removePackagesFromEmscriptenFS({
      removedPackages: { packages: newLock.packages, pipPackages: {} },
      Module,
      paths: updated.paths as any
    });
    expect(exists(FS, '/share')).toEqual(false);
    expect(exists(FS, '/bin')).toEqual(false);
  } finally {
    restoreFetch();
  }
}

main();
