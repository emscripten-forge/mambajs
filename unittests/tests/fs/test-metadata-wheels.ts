/* eslint-env node, es2020 */
import {
  installMountPointToEmscriptenFS,
  installPackagesToEmscriptenFS,
  removePackagesFromEmscriptenFS,
  saveFilesIntoEmscriptenFS
} from '../../../packages/mambajs/src';
import {
  createEmscriptenModule,
  initUntarJSForNode
} from '../../emscripten-helpers';
import { createTarGz, createZip, MTIME, serveFiles } from '../../archive-helpers';
import { expect } from 'earl';

const decode = (data: Uint8Array) => new TextDecoder().decode(data);
const mode = (FS: any, path: string) => FS.stat(path).mode & 0o7777;

const WHEEL = 'mod-1.0-py3-none-any.whl';
const MOUNT = 'mount.tar.gz';

async function main() {
  const untarjs = await initUntarJSForNode();
  const restoreFetch = serveFiles({
    [WHEEL]: createZip([
      { name: 'mod/', directory: true, mode: 0o755 },
      { name: 'mod/__init__.py', content: 'x = 1\n', mode: 0o644, deflate: true },
      { name: 'mod/cli.py', content: 'print("cli")\n', mode: 0o755 },
      { name: 'mod-1.0.dist-info/RECORD', content: 'mod/__init__.py,,\n', mode: 0o644 }
    ]),
    [MOUNT]: createTarGz([
      { name: 'data/', typeflag: '5', mode: 0o755 },
      { name: 'data/bin/run', content: 'run', mode: 0o755 },
      { name: 'data/link', typeflag: '2', linkname: 'bin/run' }
    ])
  });

  try {
    // Wheels are installed into site-packages with their metadata
    const Module = await createEmscriptenModule();
    const { FS } = Module;
    const pipPackages = {
      [WHEEL]: {
        name: 'mod',
        version: '1.0',
        url: `https://example.com/${WHEEL}`,
        registry: 'PyPi'
      }
    };
    const installed = await installPackagesToEmscriptenFS({
      packages: { packages: {}, pipPackages },
      channels: {},
      pythonVersion: [3, 13],
      Module,
      untarjs
    });

    const sitePackages = '/lib/python3.13/site-packages';
    expect(decode(FS.readFile(`${sitePackages}/mod/__init__.py`))).toEqual('x = 1\n');
    expect(mode(FS, `${sitePackages}/mod/cli.py`)).toEqual(0o755);
    expect(mode(FS, `${sitePackages}/mod/__init__.py`)).toEqual(0o644);
    expect(FS.stat(`${sitePackages}/mod/cli.py`).mtime.getTime()).toEqual(
      new Date(2023, 10, 14, 22, 13, 20).getTime()
    );
    expect(installed.paths[WHEEL]['lib/python3.13/site-packages/mod/']).toEqual(
      `${sitePackages}/mod`
    );
    expect(installed.sharedLibs['mod']).toEqual([]);

    await removePackagesFromEmscriptenFS({
      removedPackages: { packages: {}, pipPackages },
      Module,
      paths: installed.paths as any
    });
    expect(FS.analyzePath('/lib', true).exists).toEqual(false);

    // Mount points are installed with their metadata
    await installMountPointToEmscriptenFS({
      mountPoints: [{ name: 'mount', filename: MOUNT }],
      pkgRootUrl: 'https://example.com',
      Module,
      untarjs
    });
    expect(mode(FS, '/data/bin/run')).toEqual(0o755);
    expect(FS.stat('/data/bin/run').mtime.getTime()).toEqual(MTIME * 1000);
    expect(FS.isLink(FS.lstat('/data/link').mode)).toEqual(true);
    expect(decode(FS.readFile('/data/link'))).toEqual('run');
  } finally {
    restoreFetch();
  }

  // Zip entries without permissions are kept readable (permissions are enforced in the FS)
  const files = await untarjs.extractDataWithMetadata(
    createZip([
      { name: 'unix-no-permissions.py', content: 'a', mode: 0 },
      { name: 'ms-dos.py', content: 'b' }
    ])
  );
  expect(files['unix-no-permissions.py'].metadata.mode).toEqual(0);
  const { FS } = await createEmscriptenModule();
  expect(FS.ignorePermissions).toEqual(false);
  saveFilesIntoEmscriptenFS(FS, files, '/site');
  expect(decode(FS.readFile('/site/unix-no-permissions.py'))).toEqual('a');
  expect(mode(FS, '/site/unix-no-permissions.py')).toEqual(0o666);
  expect(decode(FS.readFile('/site/ms-dos.py'))).toEqual('b');
}

main();
