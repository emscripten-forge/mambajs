/* eslint-env node, es2020 */
import {
  installPackagesToEmscriptenFS,
  removeFilesFromEmscriptenFS,
  removePackagesFromEmscriptenFS,
  saveFilesIntoEmscriptenFS,
  stripMetadata,
  untarCondaPackage,
  untarCondaPackageWithMetadata
} from '../../../packages/mambajs/src';
import {
  createEmscriptenModule,
  initUntarJSForNode
} from '../../emscripten-helpers';
import { createTarGz, MTIME, serveFiles } from '../../archive-helpers';
import { expect } from 'earl';

const PLACEHOLDER = '/home/conda/placeholder_env_padding_padding';
const WASM_HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

const decode = (data: Uint8Array) => new TextDecoder().decode(data);
const read = (FS: any, path: string) => decode(FS.readFile(path));
const isLink = (FS: any, path: string) => FS.isLink(FS.lstat(path).mode);
const mode = (FS: any, path: string) => FS.stat(path).mode & 0o7777;

// A conda package with all kinds of entries
const PACKAGE = createTarGz([
  {
    name: 'info/index.json',
    content: JSON.stringify({ name: 'edge', version: '1.0', build: '0' })
  },
  {
    name: 'info/paths.json',
    content: JSON.stringify({
      paths: [
        { _path: 'etc/conf.txt', prefix_placeholder: PLACEHOLDER },
        { _path: 'lib/libedge.so.1.0', prefix_placeholder: PLACEHOLDER }
      ]
    })
  },
  { name: 'share/readonly-dir/', typeflag: '5', mode: 0o555 },
  { name: 'share/readonly-dir/file.txt', content: 'in a read-only dir' },
  { name: 'share/empty/', typeflag: '5', mode: 0o755 },
  { name: 'bin/tool', content: '#!/bin/sh\necho tool\n', mode: 0o755 },
  { name: 'share/readonly.txt', content: 'read-only', mode: 0o444 },
  { name: 'etc/conf.txt', content: `prefix=${PLACEHOLDER}/etc\n` },
  { name: 'etc/conf-link.txt', typeflag: '2', linkname: 'conf.txt' },
  { name: 'share/hardlink.txt', typeflag: '1', linkname: 'etc/conf.txt' },
  {
    name: 'lib/libedge.so.1.0',
    content: new Uint8Array([...WASM_HEADER, ...Buffer.from(`${PLACEHOLDER}/lib`)]),
    mode: 0o755
  },
  { name: 'lib/libedge.so', typeflag: '2', linkname: 'libedge.so.1.0' }
]);

async function main() {
  const untarjs = await initUntarJSForNode();
  const options = {
    url: 'edge-1.0-0.tar.gz',
    data: PACKAGE,
    untarjs,
    relocatePrefix: '/'
  };

  // Extraction: metadata, relocation, symlinks and hardlinks
  const files = await untarCondaPackageWithMetadata(options);

  expect(files['bin/tool'].metadata.mode).toEqual(0o755);
  expect(files['bin/tool'].metadata.mtime).toEqual(MTIME);
  expect(files['share/empty/'].metadata.type).toEqual('directory');
  expect(files['etc/conf-link.txt'].metadata.type).toEqual('symlink');
  expect(files['etc/conf-link.txt'].metadata.linkTarget).toEqual('conf.txt');
  expect(decode(files['etc/conf.txt'].data)).toEqual('prefix=/etc\n');
  expect(files['etc/conf.txt'].metadata.size).toEqual('prefix=/etc\n'.length);
  // Symlinks and hardlinks get the relocated content of their target
  expect(decode(files['etc/conf-link.txt'].data)).toEqual('prefix=/etc\n');
  expect(decode(files['share/hardlink.txt'].data)).toEqual('prefix=/etc\n');

  // The legacy API returns the same content
  const legacy = await untarCondaPackage(options);
  expect(Object.keys(legacy)).toEqual(Object.keys(files));
  for (const [filename, data] of Object.entries(stripMetadata(files))) {
    expect(decode(legacy[filename])).toEqual(decode(data));
  }

  // Writing into an Emscripten FS (permissions are enforced)
  const { FS } = await createEmscriptenModule();
  expect(FS.ignorePermissions).toEqual(false);
  saveFilesIntoEmscriptenFS(FS, files, '');

  expect(read(FS, '/share/readonly-dir/file.txt')).toEqual('in a read-only dir');
  expect(FS.isDir(FS.stat('/share/empty').mode)).toEqual(true);
  expect(mode(FS, '/bin/tool')).toEqual(0o755);
  expect(mode(FS, '/share/readonly.txt')).toEqual(0o444);
  expect(FS.stat('/bin/tool').mtime.getTime()).toEqual(MTIME * 1000);
  expect(isLink(FS, '/etc/conf-link.txt')).toEqual(true);
  expect(FS.readlink('/etc/conf-link.txt')).toEqual('conf.txt');
  expect(read(FS, '/etc/conf-link.txt')).toEqual('prefix=/etc\n');
  expect(isLink(FS, '/share/hardlink.txt')).toEqual(false);
  expect(read(FS, '/share/hardlink.txt')).toEqual('prefix=/etc\n');
  expect(isLink(FS, '/lib/libedge.so')).toEqual(true);
  expect(Buffer.from(FS.readFile('/lib/libedge.so'))).toEqual(
    Buffer.from(files['lib/libedge.so.1.0'].data)
  );

  // Overwriting: read-only file, symlink replaced by a file (without writing
  // through the symlink), file replaced by a symlink
  const update = await untarCondaPackageWithMetadata({
    url: 'update-1.0-0.tar.gz',
    untarjs,
    data: createTarGz([
      { name: 'share/readonly.txt', content: 'read-only v2', mode: 0o444 },
      { name: 'etc/conf-link.txt', content: 'regular file' },
      { name: 'bin/tool', typeflag: '2', linkname: 'tool2' },
      { name: 'bin/tool2', content: 'tool2', mode: 0o755 }
    ])
  });
  saveFilesIntoEmscriptenFS(FS, update, '');

  expect(read(FS, '/share/readonly.txt')).toEqual('read-only v2');
  expect(isLink(FS, '/etc/conf-link.txt')).toEqual(false);
  expect(read(FS, '/etc/conf-link.txt')).toEqual('regular file');
  expect(read(FS, '/etc/conf.txt')).toEqual('prefix=/etc\n');
  expect(isLink(FS, '/bin/tool')).toEqual(true);
  expect(read(FS, '/bin/tool')).toEqual('tool2');

  // Files without metadata are still supported
  saveFilesIntoEmscriptenFS(FS, { 'legacy/a.txt': new TextEncoder().encode('legacy') }, '');
  expect(read(FS, '/legacy/a.txt')).toEqual('legacy');

  // Removing files removes symlinks, even when their target was removed first
  const FS2 = (await createEmscriptenModule()).FS;
  saveFilesIntoEmscriptenFS(FS2, files, '');
  removeFilesFromEmscriptenFS(
    FS2,
    Object.keys(files)
      .filter(filename => files[filename].metadata.type !== 'directory')
      .map(filename => `/${filename}`)
  );
  expect(FS2.analyzePath('/lib/libedge.so', true).exists).toEqual(false);
  expect(FS2.analyzePath('/etc', true).exists).toEqual(false);

  // Installing and removing packages
  const Module = await createEmscriptenModule();
  const packages = {
    'edge-1.0-0.tar.gz': {
      name: 'edge',
      version: '1.0',
      build: '0',
      subdir: 'noarch',
      channel: 'local'
    }
  };
  const restoreFetch = serveFiles({ 'edge-1.0-0.tar.gz': PACKAGE });
  try {
    const installed = await installPackagesToEmscriptenFS({
      packages: { packages, pipPackages: {} },
      channels: {},
      pkgRootUrl: 'http://localhost',
      Module,
      untarjs
    });

    const paths = installed.paths['edge-1.0-0.tar.gz'];
    expect(paths['share/empty/']).toEqual('/share/empty');
    expect(paths['lib/libedge.so']).toEqual('/lib/libedge.so');
    expect(installed.sharedLibs['edge']).toEqual([
      '/lib/libedge.so.1.0',
      '/lib/libedge.so'
    ]);
    expect(isLink(Module.FS, '/lib/libedge.so')).toEqual(true);
    expect(mode(Module.FS, '/bin/tool')).toEqual(0o755);

    await removePackagesFromEmscriptenFS({
      removedPackages: { packages, pipPackages: {} },
      Module,
      paths: installed.paths as any
    });
    // Nothing is left behind, including empty directories shipped by the package
    for (const path of ['/lib', '/etc', '/bin', '/share']) {
      expect(Module.FS.analyzePath(path, true).exists).toEqual(false);
    }
  } finally {
    restoreFetch();
  }
}

main();
