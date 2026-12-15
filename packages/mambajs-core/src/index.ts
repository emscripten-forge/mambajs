import {
  fetchByteArray,
  FilesDataWithMetadata,
  initUntarJS,
  IUnpackJSAPI
} from '@emscripten-forge/untarjs';
import {
  cleanUrl,
  computePackageUrl,
  formatChannels,
  getSharedLibs,
  removeFilesFromEmscriptenFS,
  saveFilesIntoEmscriptenFS,
  untarCondaPackageWithMetadata
} from './helper';
import {
  DEFAULT_PLATFORM,
  IBootstrapData,
  IEmpackEnvMeta,
  IEmpackEnvMetaMountPoint,
  IInstalledData,
  ILock,
  ILogger,
  ISolvedPackage,
  ISolvedPackages,
  ISolvedPipPackage,
  ISolvedPipPackages,
  TSharedLibsMap
} from './types';
import { loadDynlibsFromPackage } from './dynload/dynload';

export * from './types';
export * from './helper';
export * from './parser';

export const MAMBAJS_LOCK_VERSION = '1.0.4';

/**
 * Given a lock file, get the Python version
 * @param lock representation
 * @returns The Python version as a list of numbers if it is there
 */
export function getPythonVersion(
  lock?: Pick<ILock, 'packages'>
): number[] | undefined {
  if (!lock) {
    return undefined;
  }

  return getPythonVersionFromPackages(lock.packages);
}

/**
 * Given conda packages, get the Python version
 * @param packages the packages
 * @returns The Python version as a list of numbers if it is there
 */
export function getPythonVersionFromPackages(
  packages: ILock['packages']
): number[] | undefined {
  let pythonPackage: ISolvedPackage | undefined = undefined;
  for (const pkg of Object.values(packages)) {
    if (pkg.name == 'python') {
      pythonPackage = pkg;
      break;
    }
  }

  if (pythonPackage) {
    return pythonPackage.version.split('.').map(x => parseInt(x));
  }
}

export interface IBootstrapEmpackPackedEnvironmentOptions {
  /**
   * The empack lock file
   */
  empackEnvMeta: IEmpackEnvMeta;

  /**
   * The mambajs lock file
   */
  lock?: ILock;

  /**
   * The URL (CDN or similar) from which to download packages
   */
  pkgRootUrl: string;

  /**
   * The Emscripten Module
   */
  Module: any;

  /**
   * The Python version (will be inferred from the lock file if not provided)
   */
  pythonVersion?: number[];

  /**
   * Whether to install conda-meta for packages, default to False
   */
  generateCondaMeta?: boolean;

  /**
   * The untarjs API. If not provided, one will be initialized.
   */
  untarjs?: IUnpackJSAPI;

  /**
   * The logger to use during the bootstrap.
   */
  logger?: ILogger;
}

/**
 * Bootstrap a filesystem from an empack lock file. And return the installed shared libs.
 *
 * @param options
 * @returns The installed shared libraries as a TSharedLibs
 */
export async function bootstrapEmpackPackedEnvironment(
  options: IBootstrapEmpackPackedEnvironmentOptions
): Promise<IBootstrapData> {
  const { empackEnvMeta } = options;

  if (empackEnvMeta.mounts) {
    await installMountPointToEmscriptenFS({
      mountPoints: empackEnvMeta.mounts,
      ...options
    });
  }

  const lock = options.lock ?? empackLockToMambajsLock(options);

  const installed = await installPackagesToEmscriptenFS({
    ...options,
    channels: lock.channelInfo,
    packages: {
      packages: lock.packages,
      pipPackages: lock.pipPackages
    }
  });

  return { ...installed, lock };
}

export interface IEmpackLockToMambajsLockOptions {
  /**
   * The empack lock file
   */
  empackEnvMeta: IEmpackEnvMeta;

  /**
   * The URL (CDN or similar) from which to download packages
   */
  pkgRootUrl: string;
}

/**
 * Turn an empack lock into a mambajs-compatible lock.
 *
 * @param options
 * @returns The generated lock
 */
export function empackLockToMambajsLock(
  options: IEmpackLockToMambajsLockOptions
): ILock {
  const { empackEnvMeta, pkgRootUrl } = options;

  const formattedChannels = formatChannels(empackEnvMeta.channels);
  const channelCache: { [url: string]: string } = {};

  const getChannel = (empackChannel: string) => {
    empackChannel = cleanUrl(empackChannel);

    if (channelCache[empackChannel]) {
      return channelCache[empackChannel];
    }

    if (formattedChannels.channels.includes(empackChannel)) {
      return empackChannel;
    }

    for (const name of Object.keys(formattedChannels.channelInfo)) {
      const mirrors = formattedChannels.channelInfo[name];
      for (const mirror of mirrors) {
        if (empackChannel.trim() === mirror.url.trim()) {
          channelCache[empackChannel] = name;
          return name;
        }
      }
    }

    console.warn(
      `Failed to detect channel from ${empackChannel} with known channels ${formattedChannels.channels}`
    );
  };

  const solvedPkgs: ISolvedPackages = {};
  const solvedPipPkgs: ISolvedPipPackages = {};
  for (const empackPkg of empackEnvMeta.packages) {
    if (empackPkg.filename.endsWith('.whl') || empackPkg.channel === 'PyPi') {
      solvedPipPkgs[empackPkg.filename] = {
        name: empackPkg.name,
        version: empackPkg.version,
        url: `${pkgRootUrl}/${empackPkg.filename}`,
        registry: 'PyPi'
      };
    } else {
      solvedPkgs[empackPkg.filename] = {
        name: empackPkg.name,
        version: empackPkg.version,
        channel: getChannel(empackPkg.channel ?? '') ?? '',
        build: empackPkg.build,
        subdir: empackPkg.subdir ? empackPkg.subdir : ''
      };
    }
  }

  return {
    lockVersion: MAMBAJS_LOCK_VERSION,
    specs: empackEnvMeta.specs ?? [],
    platform: DEFAULT_PLATFORM,
    channels: formattedChannels.channels,
    channelInfo: formattedChannels.channelInfo,
    packages: solvedPkgs,
    pipPackages: solvedPipPkgs
  };
}

export interface IInstallFilesToEnvOptions {
  /**
   * The URL (CDN or similar) from which to download packages
   */
  pkgRootUrl?: string;

  /**
   * The Emscripten Module
   */
  Module: any;

  /**
   * The Python version (will be inferred from the lock file if not provided)
   */
  pythonVersion?: number[];

  /**
   * Whether to install conda-meta for packages, default to False
   */
  generateCondaMeta?: boolean;

  /**
   * The untarjs API. If not provided, one will be initialized.
   */
  untarjs?: IUnpackJSAPI;

  /**
   * The logger to use during the bootstrap.
   */
  logger?: ILogger;
}

export interface IInstallPackagesToEnvOptions
  extends IInstallFilesToEnvOptions {
  /**
   * The lock file containing packages to install
   */
  packages: {
    packages: ISolvedPackages;
    pipPackages: ISolvedPipPackages;
  };

  /**
   * The channel from where to install the package
   */
  channels: ILock['channelInfo'];
}

export interface IInstallMountPointsToEnvOptions
  extends IInstallFilesToEnvOptions {
  /**
   * The mount points to install
   */
  mountPoints: IEmpackEnvMetaMountPoint[];
}

/**
 * Install packages into an emscripten FS.
 *
 * @param options
 * @returns The installed shared libraries as a TSharedLibs
 */
export async function installPackagesToEmscriptenFS(
  options: IInstallPackagesToEnvOptions
): Promise<IInstalledData> {
  const { packages, pkgRootUrl, Module, generateCondaMeta } = options;
  const condaPackages = packages.packages;
  const pipPackages = packages.pipPackages;

  let untarjs: IUnpackJSAPI;
  if (options.untarjs) {
    untarjs = options.untarjs;
  } else {
    const untarjsReady = initUntarJS();
    untarjs = await untarjsReady;
  }

  const sharedLibsMap: TSharedLibsMap = {};
  const pythonVersion = options.pythonVersion
    ? options.pythonVersion
    : getPythonVersion(packages);
  const paths = {};

  const processExtractedPackage = (
    pkg: ISolvedPackage | ISolvedPipPackage,
    filename: string,
    extractedPackage: FilesDataWithMetadata
  ) => {
    sharedLibsMap[pkg.name] = getSharedLibs(extractedPackage, '');
    paths[filename] = {};
    Object.keys(extractedPackage).forEach(filen => {
      // Directory entries end with a slash
      paths[filename][filen] = `/${filen}`.replace(/\/+$/, '');
    });
    saveFilesIntoEmscriptenFS(Module.FS, extractedPackage, '');
  };

  await Promise.all(
    // Extract and install conda package
    Object.keys(condaPackages)
      .map(async filename => {
        const pkg = condaPackages[filename];
        let extractedPackage: FilesDataWithMetadata = {};

        const url = pkgRootUrl
          ? `${pkgRootUrl}/${filename}`
          : computePackageUrl(pkg, filename, options.channels);
        extractedPackage = await untarCondaPackageWithMetadata({
          url,
          untarjs,
          verbose: false,
          generateCondaMeta,
          pythonVersion
        });

        processExtractedPackage(pkg, filename, extractedPackage);
      })
      // Extract and install pip wheels
      .concat(
        Object.keys(pipPackages).map(async filename => {
          const pkg = pipPackages[filename];
          let extractedPackage: FilesDataWithMetadata = {};

          // Special case for wheels
          if (!pythonVersion) {
            const msg = 'Cannot install wheel if Python is not there';
            console.error(msg);
            throw msg;
          }

          // TODO Read record properly to know where to put each files
          const rawData = await fetchByteArray(
            pkgRootUrl ? `${pkgRootUrl}/${filename}` : pkg.url
          );
          const rawPackageData = await untarjs.extractDataWithMetadata(
            rawData,
            false
          );

          const hasCondaMeta = Object.keys(rawPackageData).find(key =>
            key.startsWith('conda-meta')
          );

          // Then it's an empacked PyPi package -> we copy it raw in the filesystem
          if (hasCondaMeta) {
            extractedPackage = rawPackageData;
          } else {
            for (const key of Object.keys(rawPackageData)) {
              extractedPackage[
                `lib/python${pythonVersion[0]}.${pythonVersion[1]}/site-packages/${key}`
              ] = rawPackageData[key];
            }
          }

          processExtractedPackage(pkg, filename, extractedPackage);
        })
      )
  );
  await waitRunDependencies(Module);

  return { sharedLibs: sharedLibsMap, paths: paths, untarjs, pythonVersion };
}

/**
 * Install mount points to an Emscripten FS
 * @param options
 */
export async function installMountPointToEmscriptenFS(
  options: IInstallMountPointsToEnvOptions
): Promise<void> {
  const { mountPoints, pkgRootUrl, Module, logger } = options;

  let untarjs: IUnpackJSAPI;
  if (options.untarjs) {
    untarjs = options.untarjs;
  } else {
    const untarjsReady = initUntarJS();
    untarjs = await untarjsReady;
  }

  await Promise.all(
    mountPoints.map(async mountPoint => {
      const url = `${pkgRootUrl}/${mountPoint.filename}`;
      logger?.log(`Extracting ${mountPoint.filename}`);
      const extractedMountPoint = await untarjs.extractWithMetadata(url);

      saveFilesIntoEmscriptenFS(Module.FS, extractedMountPoint, '');
    })
  );
}

export interface IRemovePackagesFromEnvOptions {
  /**
   * The packages which should be removed
   */
  removedPackages: {
    packages: ISolvedPackages;
    pipPackages: ISolvedPipPackages;
  };

  /**
   * The Emscripten Module
   */
  Module: any;

  /**
   * Paths where previous installed package files have been saved
   */

  paths: { [key: string]: string };

  /**
   * The logger to use during the bootstrap.
   */
  logger?: ILogger;
}

/**
 * Removing previously installed files
 *
 * @param options
 * @returns void
 */
export async function removePackagesFromEmscriptenFS(
  options: IRemovePackagesFromEnvOptions
): Promise<{ [key: string]: string }> {
  const { Module, paths } = options;
  const removedPackages = {
    ...options.removedPackages.packages,
    ...options.removedPackages.pipPackages
  };
  const newPath = { ...paths };

  const removedPackagesMap: { [name: string]: string } = {};
  Object.keys(removedPackages).forEach(filename => {
    const removedPkg = removedPackages[filename];
    const pkg = `${removedPkg.name}-${removedPkg.version}-${removedPkg['build'] ? removedPkg['build'] : removedPkg['registry']}`;
    removedPackagesMap[filename] = pkg;
  });

  Object.keys(removedPackages).map(filename => {
    let packages = newPath[filename];
    if (!packages) {
      // file extensions can be different after resolving packages even though a package has the same name, build and version,
      // so we need to check this and delete
      const pkgData = removedPackagesMap[filename];
      Object.keys(newPath).forEach((path: string) => {
        if (path.includes(pkgData)) {
          packages = newPath[path];
        }
      });
    }
    if (!packages) {
      throw new Error(`There are no paths for ${filename}`);
    }
    removeFilesFromEmscriptenFS(Module.FS, Object.values(packages));
    delete newPath[filename];
  });
  return newPath;
}

export interface IUpdatePackagesOptions extends IInstallFilesToEnvOptions {
  /**
   * The old lock
   */
  oldLock: ILock;

  /**
   * The new lock
   */
  newLock: ILock;

  /**
   * The Emscripten Module
   */
  Module: any;

  /**
   * Paths where previous installed package files have been saved
   */
  paths: { [key: string]: string };
}

/**
 * Update packages in an Emscripten FS, given the old and new locks
 *
 * @param options
 * @returns void
 */
export async function updatePackagesInEmscriptenFS(
  options: IUpdatePackagesOptions
): Promise<{ paths: { [key: string]: string }; sharedLibs: TSharedLibsMap }> {
  const {
    newLock,
    oldLock,
    Module,
    logger,
    untarjs,
    pythonVersion,
    pkgRootUrl
  } = options;
  const oldPaths = options.paths;

  const pipPackageDiff = computePipPackagesDiff({ oldLock, newLock });
  const condaPackageDiff = computeCondaPackagesDiff({ oldLock, newLock });

  const newPaths = await removePackagesFromEmscriptenFS({
    removedPackages: {
      pipPackages: pipPackageDiff.removedPackages,
      packages: condaPackageDiff.removedPackages
    },
    Module,
    paths: oldPaths,
    logger
  });

  const { sharedLibs, paths } = await installPackagesToEmscriptenFS({
    packages: {
      pipPackages: pipPackageDiff.newPackages,
      packages: condaPackageDiff.newPackages
    },
    channels: newLock.channelInfo,
    pkgRootUrl,
    pythonVersion,
    Module,
    untarjs,
    logger
  });

  return { paths: { ...newPaths, ...paths }, sharedLibs };
}

export function computePipPackagesDiff(options: {
  oldLock: ILock;
  newLock: ILock;
}): { removedPackages: ISolvedPipPackages; newPackages: ISolvedPipPackages } {
  const { oldLock, newLock } = options;

  const removedPackages: ISolvedPipPackages = {};
  const newPackages: ISolvedPipPackages = {};

  // First create structures we can quickly inspect
  const newInstalledPackagesMap: ISolvedPipPackages = {};
  for (const newInstalledPkg of Object.values(newLock.pipPackages)) {
    newInstalledPackagesMap[newInstalledPkg.name] = newInstalledPkg;
  }
  const oldInstalledPackagesMap: ISolvedPipPackages = {};
  for (const oldInstalledPkg of Object.values(oldLock.pipPackages)) {
    oldInstalledPackagesMap[oldInstalledPkg.name] = oldInstalledPkg;
  }

  // Compare old installed packages with new ones
  for (const filename of Object.keys(oldLock.pipPackages)) {
    const installedPkg = oldLock.pipPackages[filename];

    // Exact same build of the package already installed
    if (
      installedPkg.name in newInstalledPackagesMap &&
      installedPkg.version ===
        newInstalledPackagesMap[installedPkg.name].version
    ) {
      continue;
    }

    removedPackages[filename] = installedPkg;
  }

  // Compare new installed packages with old ones
  for (const filename of Object.keys(newLock.pipPackages)) {
    const newPkg = newLock.pipPackages[filename];

    // Exact same build of the package already installed
    if (
      newPkg.name in oldInstalledPackagesMap &&
      newPkg.version === oldInstalledPackagesMap[newPkg.name].version
    ) {
      continue;
    }

    newPackages[filename] = newPkg;
  }

  return {
    removedPackages,
    newPackages
  };
}

export function computeCondaPackagesDiff(options: {
  oldLock: ILock;
  newLock: ILock;
}): { removedPackages: ISolvedPackages; newPackages: ISolvedPackages } {
  const { oldLock, newLock } = options;

  const removedPackages: ISolvedPackages = {};
  const newPackages: ISolvedPackages = {};

  // First create structures we can quickly inspect
  const newInstalledPackagesMap: ISolvedPackages = {};
  for (const newInstalledPkg of Object.values(newLock.packages)) {
    newInstalledPackagesMap[newInstalledPkg.name] = newInstalledPkg;
  }
  const oldInstalledPackagesMap: ISolvedPackages = {};
  for (const oldInstalledPkg of Object.values(oldLock.packages)) {
    oldInstalledPackagesMap[oldInstalledPkg.name] = oldInstalledPkg;
  }

  // Compare old installed packages with new ones
  for (const filename of Object.keys(oldLock.packages)) {
    const installedPkg = oldLock.packages[filename];

    // Exact same build of the package already installed
    if (
      installedPkg.name in newInstalledPackagesMap &&
      installedPkg.build === newInstalledPackagesMap[installedPkg.name].build &&
      installedPkg.version ===
        newInstalledPackagesMap[installedPkg.name].version
    ) {
      continue;
    }

    removedPackages[filename] = installedPkg;
  }

  // Compare new installed packages with old ones
  for (const filename of Object.keys(newLock.packages)) {
    const newPkg = newLock.packages[filename];

    // Exact same build of the package already installed
    if (
      newPkg.name in oldInstalledPackagesMap &&
      newPkg.build === oldInstalledPackagesMap[newPkg.name].build &&
      newPkg.version === oldInstalledPackagesMap[newPkg.name].version
    ) {
      continue;
    }

    newPackages[filename] = newPkg;
  }

  return {
    removedPackages,
    newPackages
  };
}

export interface IBootstrapPythonOptions {
  /**
   * The Python version as a list e.g. [3, 11]
   */
  pythonVersion: number[];

  /**
   * The environment prefix
   */
  prefix: string;

  /**
   * The Emscripten Module
   */
  Module: any;

  /**
   * Whether to build in verbose mode, default to silent
   */
  verbose?: boolean;
}

/**
 * Bootstrap Python runtime: start the Python interpreter of a pyjs based
 * Module, once the file system holds the Python environment.
 *
 * - pyjs >= 5: `Module.startPython()`. It does nothing if Python is already
 *   running, and a program may start Python itself later (xeus-python built
 *   against pyjs >= 6 does so when the kernel is created), so calling this
 *   is harmless but not needed there.
 * - pyjs < 5: the two init phases `init_phase_1` / `init_phase_2`.
 *
 * @param options
 */
export async function bootstrapPython(options: IBootstrapPythonOptions) {
  const { Module, prefix, pythonVersion, verbose } = options;

  if (typeof Module.startPython === 'function') {
    Module.startPython({ env: { PYTHONHOME: prefix } });
    return;
  }

  // pyjs < 5
  await Module.init_phase_1(prefix, pythonVersion, verbose);
  Module.init_phase_2(prefix, pythonVersion, verbose);
}

export interface ILoadSharedLibsOptions {
  /**
   * Shared libs to load
   */
  sharedLibs: TSharedLibsMap;

  /**
   * The environment prefix
   */
  prefix: string;

  /**
   * The Emscripten Module
   */
  Module: any;

  /**
   * The logger to use.
   */
  logger?: ILogger;
}

/**
 * @deprecated Use loadSharedLibs instead
 */
export const loadShareLibs = loadSharedLibs;

export async function loadSharedLibs(
  options: ILoadSharedLibsOptions
): Promise<void[]> {
  const { sharedLibs, prefix, Module } = options;

  const sharedLibsLoad: Promise<void>[] = [];

  for (const pkgName of Object.keys(sharedLibs)) {
    const packageShareLibs = sharedLibs[pkgName];

    if (packageShareLibs.length > 0) {
      sharedLibsLoad.push(
        loadDynlibsFromPackage(prefix, pkgName, packageShareLibs, Module)
      );
    }
  }

  return await Promise.all(sharedLibsLoad);
}

export async function waitRunDependencies(Module: any): Promise<void> {
  const promise = new Promise<void>(r => {
    Module.monitorRunDependencies = n => {
      if (n === 0) {
        r();
      }
    };
  });
  Module.addRunDependency('dummy');
  Module.removeRunDependency('dummy');
  return promise;
}

export function showPipPackagesList(
  installedPackages: ISolvedPipPackages,
  logger: ILogger | undefined
) {
  if (Object.keys(installedPackages).length) {
    const sortedPackages = sort(installedPackages);

    const columnWidth = 30;

    logger?.log(
      `${'Name'.padEnd(columnWidth)}${'Version'.padEnd(columnWidth)}`
    );

    logger?.log('─'.repeat(2 * columnWidth));

    for (const [, pkg] of sortedPackages) {
      logger?.log(
        `${pkg.name.padEnd(columnWidth)}${pkg.version.padEnd(columnWidth)}`
      );
    }
  }
}

export function showPackagesList(
  installedPackages: {
    packages: ISolvedPackages;
    pipPackages: ISolvedPipPackages;
  },
  logger: ILogger | undefined
) {
  const merged = {
    ...installedPackages.packages,
    ...installedPackages.pipPackages
  };

  if (Object.keys(merged).length && logger !== undefined) {
    const sortedPackages = sort(merged);

    const header = ['Name', 'Version', 'Build', 'Channel'];
    const rows: string[][] = [];
    for (const [, pkg] of sortedPackages) {
      const buildString = pkg['build'] || 'none';
      const repoName = pkg['channel'] ?? pkg['registry'] ?? '';
      rows.push([pkg.name ?? '', pkg.version ?? '', buildString, repoName]);
    }
    showTable(logger, header, rows);
  }
}

export function showEnvironmentDiff(
  installedPackages: {
    packages: ISolvedPackages;
    pipPackages: ISolvedPipPackages;
  },
  newPackages: {
    packages: ISolvedPackages;
    pipPackages: ISolvedPipPackages;
  },
  logger: ILogger | undefined
) {
  const mergedNewPackages = {
    ...newPackages.packages,
    ...newPackages.pipPackages
  };
  const mergedInstalledPackages = {
    ...installedPackages.packages,
    ...installedPackages.pipPackages
  };

  if (Object.keys(mergedNewPackages).length) {
    const previousInstall = new Map<
      string,
      ISolvedPackage | ISolvedPipPackage
    >();
    for (const name of Object.keys(mergedInstalledPackages)) {
      previousInstall.set(
        mergedInstalledPackages[name].name,
        mergedInstalledPackages[name]
      );
    }
    const newInstall = new Map<string, ISolvedPackage | ISolvedPipPackage>();
    for (const name of Object.keys(mergedNewPackages)) {
      newInstall.set(mergedNewPackages[name].name, mergedNewPackages[name]);
    }

    const sortedPackages = sort(mergedNewPackages);

    // First column includes space for symbols like '+'
    const header = ['  Name', 'Version', 'Build', 'Channel'];
    const rows: string[][] = [];

    for (const [, pkg] of sortedPackages) {
      const prevPkg = previousInstall.get(pkg.name);

      // Not listing untouched packages
      if (
        prevPkg &&
        prevPkg.version === pkg.version &&
        prevPkg['build'] === pkg['build']
      ) {
        continue;
      }

      let prefix = '';
      let versionDiff: string;
      let buildStringDiff: string;
      let channelDiff: string;

      if (!prevPkg) {
        prefix = '\x1b[0;32m+';
        versionDiff = pkg.version;
        buildStringDiff = pkg['build'] || 'none';
        channelDiff = pkg['channel'] || pkg['registry'] || '';
      } else {
        const oldChannel = prevPkg['channel'] ?? prevPkg['registry'] ?? '';
        const newChannel = pkg['channel'] ?? pkg['registry'] ?? '';

        prefix = '\x1b[38;5;208m~';
        versionDiff = `${prevPkg.version} -> ${pkg.version}`;
        buildStringDiff = `${prevPkg['build'] || 'none'} -> ${pkg['build'] || 'none'}`;
        channelDiff =
          oldChannel === newChannel
            ? oldChannel || ''
            : `${oldChannel} -> ${newChannel}`;
      }

      rows.push([
        `${prefix} ${pkg.name}\x1b[0m`,
        versionDiff,
        buildStringDiff,
        channelDiff
      ]);
    }

    // Displaying removed packages
    for (const [name, pkg] of previousInstall) {
      if (!newInstall.has(name)) {
        const build = pkg['build'] || 'none';
        const channel = pkg['channel'] ?? pkg['registry'] ?? '';
        rows.push([
          `\x1b[0;31m- ${pkg.name}\x1b[0m`,
          pkg.version ?? '',
          build,
          channel
        ]);
      }
    }

    if (rows.length < 1) {
      logger?.log('All requested packages already installed.');
    } else {
      if (logger) {
        showTable(logger, header, rows, false);
      }
    }
  }
}

export function sort(installed: {
  [key: string]: ISolvedPackage | ISolvedPipPackage;
}): Map<string, ISolvedPackage | ISolvedPipPackage> {
  const sorted = Object.entries(installed).sort((a, b) => {
    const packageA: any = a[1];
    const packageB: any = b[1];
    return packageA.name.localeCompare(packageB.name);
  });

  return new Map(sorted);
}

export function packageNameFromSpec(spec: string): string | null {
  const match = spec.match(/^([A-Za-z0-9._-]+)/);
  return match ? match[1] : null;
}

/**
 * Show table which is a grid of rows and columns, including a single header row,
 * with each column sized to fit its longest item ignoring ANSI color sequences.
 * There are two spaces between columns and at the start and end of each row.
 * If the caller handles the start spacer, such as to add + symbols, pass false
 * for addSpacerAtStart.
 */
function showTable(
  logger: ILogger,
  header: string[],
  rows: string[][],
  addSpacerAtStart: boolean = true
) {
  const spacer = '  ';

  rows.unshift(header); // Add header to rows.

  // Cope with rows of different lengths.
  const columnCount = Math.max(...rows.map(row => row.length));

  // Function for string length ignoring ANSI color escape sequences.
  const regex = /\x1b\[[^m]*m/g;
  const lengthWithoutColors = (str: string | undefined) =>
    (str ?? '').replace(regex, '').length;

  const columnWidths = rows.reduce(
    (acc, row) =>
      acc.map((accItem, i) => Math.max(accItem, lengthWithoutColors(row[i]))),
    Array(columnCount).fill(0)
  );

  const totalWidth =
    columnWidths.reduce((acc, value) => acc + value, 0) +
    spacer.length * (addSpacerAtStart ? columnCount + 1 : columnCount);

  const start = addSpacerAtStart ? spacer : '';
  rows.forEach((row, rowIndex) => {
    const line =
      start +
      row
        .map((item, i) =>
          i < columnCount - 1
            ? item + ' '.repeat(columnWidths[i] - lengthWithoutColors(item))
            : item
        )
        .join(spacer);
    logger.log(line);
    if (rowIndex == 0) {
      logger.log('-'.repeat(totalWidth));
    }
  });
}
