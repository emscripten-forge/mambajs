import {
  FilesData,
  FilesDataWithMetadata,
  IFileEntry,
  IFileMetadata,
  IUnpackJSAPI
} from '@emscripten-forge/untarjs';
import { parse } from 'yaml';
import {
  DEFAULT_CHANNELS,
  DEFAULT_CHANNELS_INFO,
  ILock,
  ILogger,
  ISolvedPackage,
  TSharedLibs
} from './types';

export function parseEnvYml(envYml: string) {
  const data = parse(envYml);
  const packages = data.dependencies ? data.dependencies : [];
  const prefix: string = data.name ? data.name : '/';
  const channels: Array<string> = data.channels ? data.channels : [];

  const specs: string[] = [];
  let pipSpecs: string[] = [];
  for (const pkg of packages) {
    if (typeof pkg !== 'string' && Array.isArray(pkg.pip)) {
      pipSpecs = pkg.pip;
    }
    if (typeof pkg === 'string') {
      specs.push(pkg);
    }
  }
  return { prefix, specs, pipSpecs, channels };
}

export function getParentDirectory(filePath: string): string {
  return filePath.substring(0, filePath.lastIndexOf('/'));
}

/**
 * Files, with or without their metadata
 */
export type FilesDataLike = FilesData | FilesDataWithMetadata;

function isFileEntry(value: Uint8Array | IFileEntry): value is IFileEntry {
  return !ArrayBuffer.isView(value);
}

function getFileContent(value: Uint8Array | IFileEntry): Uint8Array {
  return isFileEntry(value) ? value.data : value;
}

/**
 * Drop the files metadata
 * @param files The files with their metadata
 * @returns The files content
 */
export function stripMetadata(files: FilesDataWithMetadata): FilesData {
  const result: FilesData = {};
  for (const filename of Object.keys(files)) {
    result[filename] = files[filename].data;
  }
  return result;
}

/**
 * Create a regular file entry with default metadata, for files which are not coming from an archive
 * @param data The file content
 * @returns The file entry
 */
export function createFileEntry(data: Uint8Array): IFileEntry {
  return {
    data,
    metadata: {
      mode: 0o644,
      type: 'file',
      size: data.byteLength,
      mtime: Math.floor(Date.now() / 1000),
      uid: 0,
      gid: 0
    }
  };
}

export function getSharedLibs(
  files: FilesDataLike,
  prefix: string
): TSharedLibs {
  const sharedLibs: TSharedLibs = [];

  Object.keys(files).map(file => {
    if (
      (file.endsWith('.so') || file.includes('.so.')) &&
      checkWasmMagicNumber(getFileContent(files[file]))
    ) {
      sharedLibs.push(`${prefix}/${file}`);
    }
  });

  return sharedLibs;
}

function hasNullBytes(data: Uint8Array): boolean {
  return data.some(byte => byte === 0);
}

function replaceStringWithZeroPadding(
  input: Uint8Array,
  search: string,
  replacement: string
): Uint8Array {
  const encoder = new TextEncoder();
  const searchBytes = encoder.encode(search);
  const replacementBytes = encoder.encode(replacement);

  const searchLength = searchBytes.length;
  const replacementLength = replacementBytes.length;
  const inputLength = input.length;

  outer: for (let i = 0; i <= inputLength - searchLength; i++) {
    for (let j = 0; j < searchLength; j++) {
      if (input[i + j] !== searchBytes[j]) {
        continue outer; // exit early if mismatch
      }
    }

    // Match found, do replacement
    for (let j = 0; j < replacementLength; j++) {
      input[i + j] = replacementBytes[j];
    }

    for (let j = replacementLength; j < searchLength; j++) {
      input[i + j] = 0;
    }

    i += searchLength - 1;
  }

  return input;
}

function replaceString(
  data: Uint8Array,
  search: string,
  replacement: string
): Uint8Array {
  const encoder = new TextEncoder();
  const searchBytes = encoder.encode(search);
  const replacementBytes = encoder.encode(replacement);

  const searchLen = searchBytes.length;
  const replacementLen = replacementBytes.length;

  // Estimate output size: assume worst-case every byte is a match
  const estimatedMaxSize =
    data.length +
    Math.max(
      0,
      (replacementLen - searchLen) * Math.floor(data.length / searchLen)
    );
  const output = new Uint8Array(estimatedMaxSize);

  let i = 0;
  let j = 0;

  while (i <= data.length - searchLen) {
    let matched = true;
    for (let k = 0; k < searchLen; k++) {
      if (data[i + k] !== searchBytes[k]) {
        matched = false;
        break;
      }
    }

    if (matched) {
      output.set(replacementBytes, j);
      j += replacementLen;
      i += searchLen;
    } else {
      output[j++] = data[i++];
    }
  }

  // Copy any trailing unmatched bytes
  while (i < data.length) {
    output[j++] = data[i++];
  }

  return output.subarray(0, j);
}

export function checkWasmMagicNumber(uint8Array: Uint8Array): boolean {
  const WASM_MAGIC_NUMBER = [0x00, 0x61, 0x73, 0x6d];

  return (
    uint8Array[0] === WASM_MAGIC_NUMBER[0] &&
    uint8Array[1] === WASM_MAGIC_NUMBER[1] &&
    uint8Array[2] === WASM_MAGIC_NUMBER[2] &&
    uint8Array[3] === WASM_MAGIC_NUMBER[3]
  );
}

export function isCondaMeta(files: FilesDataLike): boolean {
  let isCondaMetaFile = false;
  Object.keys(files).forEach(filename => {
    const regexp = 'conda-meta';
    if (filename.match(regexp)) {
      isCondaMetaFile = true;
    }
  });
  return isCondaMetaFile;
}

// Emscripten (musl) open flags
const O_WRONLY = 1;
const O_CREAT = 64;
const O_TRUNC = 512;
const O_NOFOLLOW = 131072;

function ensureDirectory(FS: any, dir: string): void {
  if (dir && !FS.analyzePath(dir).exists) {
    FS.mkdirTree(dir);
  }
}

/**
 * Remove the node at path if it exists and is not a directory, so that it can be replaced
 */
function removeExistingNode(FS: any, path: string): boolean {
  const pathInfo = FS.analyzePath(path, true);
  if (!pathInfo.exists || FS.isDir(pathInfo.object.mode)) {
    return false;
  }
  FS.unlink(path);
  return true;
}

function writeFile(FS: any, path: string, data: Uint8Array): void {
  // Do not follow symlinks: writing through an existing symlink would overwrite its target
  const opts = { flags: O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW };
  try {
    FS.writeFile(path, data, opts);
  } catch (error) {
    // The path exists but cannot be written (symlink, or read-only file): replace it
    if (!removeExistingNode(FS, path)) {
      throw error;
    }
    FS.writeFile(path, data, opts);
  }
}

function applyMetadata(FS: any, path: string, metadata: IFileMetadata): void {
  // Archives without permissions (e.g. some zip files) report a mode without any read bit,
  // keep the default mode for those as they would not be readable otherwise
  if (metadata.mode & 0o444) {
    FS.chmod(path, metadata.mode);
  }
  if (metadata.mtime > 0) {
    // Emscripten timestamps are in milliseconds
    const mtime = metadata.mtime * 1000;
    FS.utime(path, mtime, mtime);
  }
}

/**
 * Write files into an Emscripten FS.
 *
 * If the files come with their metadata (see `untarCondaPackageWithMetadata`):
 * - symlinks are created as symlinks
 * - directories are created (their permissions are not applied, so that their content can be written)
 * - files permissions and modification times are applied
 *
 * @param FS The Emscripten FS
 * @param files The files to write
 * @param prefix The prefix the files paths are relative to
 */
export function saveFilesIntoEmscriptenFS(
  FS: any,
  files: FilesDataLike,
  prefix: string
): void {
  try {
    Object.keys(files).forEach(filename => {
      const value = files[filename];
      const path = `${prefix}/${filename}`;

      if (!isFileEntry(value)) {
        ensureDirectory(FS, getParentDirectory(path));
        FS.writeFile(path, value);
        return;
      }

      const { data, metadata } = value;

      if (metadata.type === 'directory') {
        ensureDirectory(FS, path);
        return;
      }

      ensureDirectory(FS, getParentDirectory(path));

      if (metadata.type === 'symlink' && metadata.linkTarget) {
        try {
          FS.symlink(metadata.linkTarget, path);
        } catch (error) {
          if (!removeExistingNode(FS, path)) {
            throw error;
          }
          FS.symlink(metadata.linkTarget, path);
        }
        return;
      }

      writeFile(FS, path, data);
      applyMetadata(FS, path, metadata);
    });
  } catch (error: any) {
    throw new Error(error?.message);
  }
}

/**
 * Recursive function that removes parent directories if they are empty
 */
function removeParentDirIfEmpty(FS: any, path: string) {
  const pathInfo = FS.analyzePath(path);

  if (!pathInfo.exists) {
    return;
  }

  // only contains . and ..
  if (FS.readdir(path).length === 2) {
    FS.rmdir(path);

    removeParentDirIfEmpty(FS, pathInfo.parentPath);
  }
}

export function removeFilesFromEmscriptenFS(FS: any, paths: string[]): void {
  try {
    const pwd = FS.cwd();
    FS.chdir('/');
    paths.forEach(path => {
      // Do not follow symlinks: remove the link itself, even if its target was already removed
      const pathInfo = FS.analyzePath(path, true);

      if (pathInfo.exists) {
        if (FS.isDir(pathInfo.object.mode)) {
          // Directories which are not empty yet are removed with the last file
          // they contain (see removeParentDirIfEmpty)
          if (FS.readdir(path).length !== 2) {
            return;
          }
          FS.rmdir(path);
        } else {
          FS.unlink(path);
        }

        removeParentDirIfEmpty(FS, pathInfo.parentPath);
      }
    });
    FS.chdir(pwd);
  } catch (error: any) {
    throw new Error(error?.message);
  }
}

export interface IUntarCondaPackageOptions {
  /**
   * The URL to the package
   */
  url: string;

  /**
   * The data of the package
   */
  data?: Uint8Array;

  /**
   * The current untarjs instance
   */
  untarjs: IUnpackJSAPI;

  /**
   * Whether the functino will be verbose or not
   */
  verbose?: boolean;

  /**
   * Whether or not to generate conda-meta files
   */
  generateCondaMeta?: boolean;

  /**
   * The prefix for relocation
   */
  relocatePrefix?: string;

  /**
   * The environment Python version, if it is there
   */
  pythonVersion?: number[];
}

/**
 * Untar conda or empacked package, given a URL to it. This will also do prefix relocation.
 * @param options The functino options
 * @returns the files to install
 */
export async function untarCondaPackage(
  options: IUntarCondaPackageOptions
): Promise<FilesData> {
  return stripMetadata(await untarCondaPackageWithMetadata(options));
}

/**
 * Untar conda or empacked package, given a URL to it, keeping the files metadata
 * (permissions, modification time, symlinks). This will also do prefix relocation.
 * @param options The function options
 * @returns the files to install, with their metadata
 */
export async function untarCondaPackageWithMetadata(
  options: IUntarCondaPackageOptions
): Promise<FilesDataWithMetadata> {
  const {
    url,
    data,
    untarjs,
    verbose,
    generateCondaMeta,
    relocatePrefix,
    pythonVersion
  } = options;

  let extractedFiles: FilesDataWithMetadata;
  if (data) {
    extractedFiles = await untarjs.extractDataWithMetadata(data);
  } else {
    extractedFiles = await untarjs.extractWithMetadata(url);
  }

  const { info, pkg } = await splitPackageInfoWithMetadata(
    url,
    extractedFiles,
    untarjs
  );

  resolveHardlinks(pkg);

  // Prefix relocation
  if (info['info/paths.json']) {
    const paths = JSON.parse(
      new TextDecoder('utf-8').decode(info['info/paths.json'].data)
    );
    // Relocated content, by original content. Symlinks share the content of their target,
    // this is used to give them the relocated content of their target
    const relocated = new Map<Uint8Array, Uint8Array>();
    for (const filedesc of paths['paths']) {
      const entry = pkg[filedesc['_path']];
      // If it doesn't need to be relocated, or if the file has
      // been filtered out from the package, bail early
      if (!filedesc['prefix_placeholder'] || !entry) {
        continue;
      }

      const prefixPlaceholder = filedesc['prefix_placeholder'].endsWith('/')
        ? filedesc['prefix_placeholder']
        : `${filedesc['prefix_placeholder']}/`;

      // TextDecoder cannot decode the null bytes (zero-padding), so we cannot do the zero-padding
      // for any file that will be text decoded (.json, .py etc)
      // We only do the zero-padding on detected binary files. Is there a better way to detect them?
      const original = entry.data;
      const content = hasNullBytes(original)
        ? replaceStringWithZeroPadding(
            original,
            prefixPlaceholder,
            relocatePrefix || ''
          )
        : replaceString(original, prefixPlaceholder, relocatePrefix || '');
      relocated.set(original, content);
    }

    for (const filename of Object.keys(pkg)) {
      const content = relocated.get(pkg[filename].data);
      if (content) {
        pkg[filename] = {
          data: content,
          metadata: { ...pkg[filename].metadata, size: content.byteLength }
        };
      }
    }
  }

  // Fix site-packages prefix
  if (pythonVersion) {
    for (const file of Object.keys(pkg)) {
      if (file.startsWith('site-packages')) {
        pkg[`/lib/python${pythonVersion[0]}.${pythonVersion[1]}/${file}`] =
          pkg[file];
        delete pkg[file];
      }
    }
  }

  if (generateCondaMeta) {
    const condaMeta = getCondaMetaFile(stripMetadata(info), !!verbose);
    const condaMetaFiles: FilesDataWithMetadata = {};
    for (const filename of Object.keys(condaMeta)) {
      condaMetaFiles[filename] = createFileEntry(condaMeta[filename]);
    }

    return {
      ...pkg,
      ...condaMetaFiles
    };
  }

  return pkg;
}

/**
 * Give hardlinks the content of the file they link to (when it is in the package),
 * the Emscripten FS does not support hardlinks
 * @param files The package files, with their paths in the archive
 */
function resolveHardlinks(files: FilesDataWithMetadata): void {
  for (const filename of Object.keys(files)) {
    const { metadata } = files[filename];
    if (metadata.type !== 'hardlink' || !metadata.linkTarget) {
      continue;
    }

    const target = files[metadata.linkTarget];
    if (target && target.metadata.type === 'file') {
      files[filename] = {
        data: target.data,
        metadata: { ...metadata, size: target.data.byteLength }
      };
    }
  }
}

async function splitPackageInfoGeneric<T>(
  filename: string,
  files: { [filename: string]: T },
  getContent: (value: T) => Uint8Array,
  extract: (data: Uint8Array) => Promise<{ [filename: string]: T }>
): Promise<{
  info: { [filename: string]: T };
  pkg: { [filename: string]: T };
}> {
  let info: { [filename: string]: T } = {};
  let pkg: { [filename: string]: T } = {};

  // For .conda files, extract info and pkg separately
  if (filename.toLowerCase().endsWith('.conda')) {
    let condaPackage: Uint8Array = new Uint8Array();
    let packageInfo: Uint8Array = new Uint8Array();

    Object.keys(files).map(file => {
      if (file.startsWith('pkg-')) {
        condaPackage = getContent(files[file]);
      } else if (file.startsWith('info-')) {
        packageInfo = getContent(files[file]);
      }
    });

    if (
      (condaPackage && condaPackage.byteLength === 0) ||
      (packageInfo && packageInfo.byteLength === 0)
    ) {
      throw new Error(`Invalid .conda package ${filename}`);
    }

    pkg = await extract(condaPackage);
    info = await extract(packageInfo);
  } else {
    // For tar.gz packages, extract everything from the info directory
    Object.keys(files).map(file => {
      if (file.startsWith('info/')) {
        info[file] = files[file];
      } else {
        pkg[file] = files[file];
      }
    });
  }

  return { info, pkg };
}

/**
 * Split package info from actual package files
 * @param filename The original filename
 * @param files The package files
 * @param untarjs The current untarjs instance
 * @returns Splitted files between info and actual package files
 */
export async function splitPackageInfo(
  filename: string,
  files: FilesData,
  untarjs: IUnpackJSAPI
): Promise<{ info: FilesData; pkg: FilesData }> {
  return splitPackageInfoGeneric(
    filename,
    files,
    content => content,
    data => untarjs.extractData(data)
  );
}

/**
 * Split package info from actual package files, keeping the files metadata
 * @param filename The original filename
 * @param files The package files
 * @param untarjs The current untarjs instance
 * @returns Splitted files between info and actual package files
 */
export async function splitPackageInfoWithMetadata(
  filename: string,
  files: FilesDataWithMetadata,
  untarjs: IUnpackJSAPI
): Promise<{ info: FilesDataWithMetadata; pkg: FilesDataWithMetadata }> {
  return splitPackageInfoGeneric(
    filename,
    files,
    entry => entry.data,
    data => untarjs.extractDataWithMetadata(data)
  );
}

/**
 * Given a conda package, get the generated conda meta files
 * @param files The conda package files
 * @param verbose Whether to be verbose or not
 * @returns The generated conda-meta files
 */
export function getCondaMetaFile(
  files: FilesData,
  verbose: boolean
): FilesData {
  let infoData: Uint8Array = new Uint8Array();
  const isCondaMetaFile = isCondaMeta(files);
  if (!isCondaMetaFile) {
    if (verbose) {
      console.log(`Creating conda-meta json`);
    }

    Object.keys(files).map(filename => {
      const regexp = 'index.json';

      if (filename.match(regexp)) {
        infoData = files[filename];
      }
    });
    if (infoData.byteLength !== 0) {
      const info = new TextDecoder('utf-8').decode(infoData);
      try {
        const condaPackageInfo = JSON.parse(info);
        const path = `conda-meta/${condaPackageInfo.name}-${condaPackageInfo.version}-${condaPackageInfo.build}.json`;

        const pkgCondaMeta = {
          name: condaPackageInfo.name,
          version: condaPackageInfo.version,
          build: condaPackageInfo.build,
          license: condaPackageInfo.license
        };

        if (verbose) {
          console.log(
            `Creating conda-meta file for ${condaPackageInfo.name}-${condaPackageInfo.version}-${condaPackageInfo.build} package`
          );
        }

        const json = JSON.stringify(pkgCondaMeta);
        const condaMetaFile = new TextEncoder().encode(json);

        return { [path]: condaMetaFile };
      } catch (error: any) {
        throw new Error(error?.message);
      }
    } else if (verbose) {
      console.log(
        'There is no info folder, imposibly to create a conda meta json file'
      );
      return {};
    }
  } else {
    let condaMetaFileData: Uint8Array = new Uint8Array();
    let path = '';
    Object.keys(files).forEach(filename => {
      const regexp = 'conda-meta';
      if (filename.match(regexp)) {
        condaMetaFileData = files[filename];
        path = filename;
      }
    });

    if (verbose) {
      console.log(`Saving conda-meta file ${path}`);
    }

    const json = JSON.stringify(condaMetaFileData);
    const condaMetaFile = new TextEncoder().encode(json);
    return { [path]: condaMetaFile };
  }

  return {};
}

export function formatChannels(
  channels?: string[],
  logger?: ILogger
): Pick<ILock, 'channelInfo' | 'channels'> {
  if (!logger) {
    logger = console;
  }

  if (!channels || !channels.length) {
    throw new Error('No channels specified');
  }

  const formattedChannels: Pick<ILock, 'channelInfo' | 'channels'> = {
    channelInfo: {},
    channels: []
  };

  // Returns the default channel name if it's a default one, otherwise null
  const getDefaultChannel = (
    urlOrName: string
  ): {
    name: string;
    channel: ILock['channelInfo'][keyof ILock['channelInfo']];
  } | null => {
    // Check if it's a known channel alias
    if (Object.keys(DEFAULT_CHANNELS_INFO).includes(urlOrName)) {
      return {
        name: urlOrName,
        channel: DEFAULT_CHANNELS_INFO[urlOrName]
      };
    }

    // If it's a url, check if it matches a default channel mirror
    for (const name of Object.keys(DEFAULT_CHANNELS_INFO)) {
      const mirrors = DEFAULT_CHANNELS_INFO[name];
      for (const mirror of mirrors) {
        if (urlOrName.trim() === mirror.url.trim()) {
          return {
            name,
            channel: mirrors
          };
        }
      }
    }

    return null;
  };

  const pushChannel = (channel: string) => {
    // Cleanup trailing url slash
    channel = cleanUrl(channel);

    // If it's nodefaults, ignore. Since we don't inject default anaconda channels anyway.
    if (channel === 'nodefaults') {
      return;
    }

    // If it's defaults, push all default channels
    if (channel === 'defaults') {
      DEFAULT_CHANNELS.forEach(pushChannel);
      return;
    }

    if (channel === 'emscripten-forge') {
      logger.warn(
        'emscripten-forge channel alias is deprecated. Please use https://prefix.dev/emscripten-forge-3x explicitely.'
      );
      channel = 'https://prefix.dev/emscripten-forge-3x';
    }

    if (channel === 'https://prefix.dev/emscripten-forge') {
      const error =
        'https://prefix.dev/emscripten-forge channel does not exist. Please use https://prefix.dev/emscripten-forge/4x or https://prefix.dev/emscripten-forge/6x explicitely.';
      logger.error(error);
      throw new Error(error);
    }

    // If it's one of the default channels and it's not included yet, add it
    const asDefaultChannel = getDefaultChannel(channel);
    if (
      asDefaultChannel &&
      !formattedChannels.channels.includes(asDefaultChannel.name)
    ) {
      formattedChannels.channels.push(asDefaultChannel.name);
      formattedChannels.channelInfo[asDefaultChannel.name] =
        asDefaultChannel.channel;
      return;
    }

    // Otherwise, add it if it's not included yet
    if (!formattedChannels.channels.includes(channel)) {
      formattedChannels.channels.push(channel);
      formattedChannels.channelInfo[channel] = [
        { url: channel, protocol: 'https' }
      ];
      return;
    }
  };

  channels?.forEach(pushChannel);

  return formattedChannels;
}

export function computePackageChannel(
  pkg: ISolvedPackage,
  formattedChannels: Pick<ILock, 'channelInfo' | 'channels'>
) {
  if (formattedChannels.channels.includes(cleanUrl(pkg.channel))) {
    return cleanUrl(pkg.channel);
  }

  for (const channel of Object.keys(formattedChannels.channelInfo)) {
    for (const mirror of formattedChannels.channelInfo[channel]) {
      if (mirror.url === cleanUrl(pkg.channel)) {
        return channel;
      }
    }
  }

  throw new Error(
    `Failed to detect channel from ${pkg.name} (${pkg.channel}), with known channels ${formattedChannels.channels}`
  );
}

export function computePackageUrl(
  pkg: ISolvedPackage,
  filename: string,
  channels: ILock['channelInfo']
) {
  if (!channels[pkg.channel]) {
    throw new Error(
      `Unknown conda channel ${pkg.channel} for package ${pkg.name}. Known channels are ["${Object.keys(channels).join('", "')}"]`
    );
  }

  return join(channels[pkg.channel][0].url, pkg.subdir ?? '', filename);
}

export function join(...parts: string[]) {
  return parts
    .map((part, i) => {
      if (i === 0) {
        return part.replace(/\/+$/, ''); // trim trailing slashes
      } else {
        return part.replace(/^\/+|\/+$/g, ''); // trim leading/trailing slashes
      }
    })
    .filter(Boolean)
    .join('/');
}

export function cleanUrl(url: string): string {
  return url.replace(/[\/\s]+$/, '');
}

export function computeLockId(envDef: string): string {
  const trimmed = envDef.trim();
  const seed = 0;
  let h1 = 0xdeadbeef ^ seed,
    h2 = 0x41c6ce57 ^ seed;
  for (let i = 0, ch; i < trimmed.length; i++) {
    ch = trimmed.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);

  return (
    BigInt(4294967296) * BigInt(2097151 & h2) +
    BigInt(h1 >>> 0)
  ).toString();
}
