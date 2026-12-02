/* eslint-env node, es2020 */
import {
  createFileEntry,
  getSharedLibs,
  saveFilesIntoEmscriptenFS,
  splitPackageInfoWithMetadata,
  stripMetadata,
  untarCondaPackage,
  untarCondaPackageWithMetadata
} from '../../../packages/mambajs/src';
import {
  createEmscriptenModule,
  initUntarJSForNode
} from '../../emscripten-helpers';
import { createConda, MTIME } from '../../archive-helpers';
import { expect } from 'earl';

const WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

const decode = (data: Uint8Array) => new TextDecoder().decode(data);

// A .conda package: zip of zstd compressed pkg and info tarballs
const CONDA = createConda(
  'mod-1.0-0',
  [
    { name: 'bin/tool', content: 'tool', mode: 0o755 },
    { name: 'share/doc/', typeflag: '5', mode: 0o755 },
    { name: 'site-packages/mod/__init__.py', content: '' },
    { name: 'site-packages/mod/run.py', content: 'print(1)', mode: 0o755 },
    { name: 'site-packages/mod/alias.py', typeflag: '2', linkname: 'run.py' },
    { name: 'lib/libfoo.so.1', content: WASM, mode: 0o755 },
    { name: 'lib/libfoo.so', typeflag: '2', linkname: 'libfoo.so.1' },
    { name: 'lib/notwasm.so', content: 'not a wasm library' }
  ],
  [
    {
      name: 'info/index.json',
      content: JSON.stringify({
        name: 'mod',
        version: '1.0',
        build: '0',
        license: 'MIT'
      })
    },
    { name: 'info/paths.json', content: JSON.stringify({ paths: [] }) }
  ]
);

async function main() {
  const untarjs = await initUntarJSForNode();
  const options = {
    url: 'https://example.com/mod-1.0-0.conda',
    data: CONDA,
    untarjs,
    generateCondaMeta: true,
    pythonVersion: [3, 13]
  };

  // createFileEntry / stripMetadata
  const entry = createFileEntry(new Uint8Array([1, 2, 3]));
  expect(entry.metadata.type).toEqual('file');
  expect(entry.metadata.mode).toEqual(0o644);
  expect(entry.metadata.size).toEqual(3);
  expect(Math.abs(entry.metadata.mtime - Date.now() / 1000) < 60).toEqual(true);
  expect(stripMetadata({ a: entry })).toEqual({ a: entry.data });

  // The info tarball is split from the package files, with metadata
  const outer = await untarjs.extractDataWithMetadata(CONDA);
  const { info, pkg } = await splitPackageInfoWithMetadata(
    options.url,
    outer,
    untarjs
  );
  expect(Object.keys(info)).toEqual(['info/index.json', 'info/paths.json']);
  expect(info['info/index.json'].metadata.type).toEqual('file');
  expect(pkg['bin/tool'].metadata.mode).toEqual(0o755);

  const files = await untarCondaPackageWithMetadata(options);

  // Metadata from the pkg tarball
  expect(files['bin/tool'].metadata.mode).toEqual(0o755);
  expect(files['bin/tool'].metadata.mtime).toEqual(MTIME);
  expect(files['share/doc/'].metadata.type).toEqual('directory');

  // site-packages is moved to the Python prefix, keeping the metadata
  const sitePackages = '/lib/python3.13/site-packages/mod';
  expect(Object.keys(files).some(f => f.startsWith('site-packages'))).toEqual(
    false
  );
  expect(files[`${sitePackages}/run.py`].metadata.mode).toEqual(0o755);
  expect(files[`${sitePackages}/alias.py`].metadata.type).toEqual('symlink');
  expect(files[`${sitePackages}/alias.py`].metadata.linkTarget).toEqual(
    'run.py'
  );

  // Generated conda-meta file, with default metadata
  const condaMeta = files['conda-meta/mod-1.0-0.json'];
  expect(condaMeta.metadata.type).toEqual('file');
  expect(condaMeta.metadata.mode).toEqual(0o644);
  expect(condaMeta.metadata.size).toEqual(condaMeta.data.byteLength);
  expect(JSON.parse(decode(condaMeta.data))).toEqual({
    name: 'mod',
    version: '1.0',
    build: '0',
    license: 'MIT'
  });

  // Shared libraries: wasm libraries and their symlinks, no directories
  expect(getSharedLibs(files, '')).toEqual([
    '/lib/libfoo.so.1',
    '/lib/libfoo.so'
  ]);

  // The legacy API returns the same files and shared libraries
  const legacy = await untarCondaPackage(options);
  expect(Object.keys(legacy)).toEqual(Object.keys(files));
  expect(getSharedLibs(legacy, '')).toEqual(getSharedLibs(files, ''));
  expect(decode(legacy[`${sitePackages}/alias.py`])).toEqual('print(1)');

  // Written into an Emscripten FS
  const { FS } = await createEmscriptenModule();
  saveFilesIntoEmscriptenFS(FS, files, '');
  expect(FS.stat(`${sitePackages}/run.py`).mode & 0o777).toEqual(0o755);
  expect(FS.isLink(FS.lstat(`${sitePackages}/alias.py`).mode)).toEqual(true);
  expect(decode(FS.readFile(`${sitePackages}/alias.py`))).toEqual('print(1)');
  expect(FS.isLink(FS.lstat('/lib/libfoo.so').mode)).toEqual(true);
  expect(FS.isDir(FS.stat('/share/doc').mode)).toEqual(true);
  expect(JSON.parse(FS.readFile('/conda-meta/mod-1.0-0.json', { encoding: 'utf8' })).name).toEqual('mod');
}

main();
