/* eslint-env node, es2020 */
import type { IUnpackJSAPI } from '@emscripten-forge/untarjs';
import * as fs from 'fs';
import * as nodeModule from 'module';
import * as path from 'path';

// The repository root (this file is compiled into unittests/testlib/...)
function findRoot(dir: string): string {
  while (!fs.existsSync(path.join(dir, 'lerna.json'))) {
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error('Cannot find the repository root');
    }
    dir = parent;
  }
  return dir;
}

const ROOT = findRoot(__dirname);
const UNTARJS_LIB = path.join(
  ROOT,
  'node_modules',
  '@emscripten-forge',
  'untarjs',
  'lib'
);
const EMSCRIPTEN_FS_FIXTURE = path.join(
  ROOT,
  'unittests',
  'fixtures',
  'emscripten-fs',
  'fsmod.js'
);

let hooksRegistered = false;

/**
 * Make the untarjs lib (bundler-oriented ESM: extensionless imports and `.wasm` import) loadable by Node
 */
function registerUntarjsHooks(): void {
  if (hooksRegistered) {
    return;
  }
  const registerHooks = (nodeModule as any).registerHooks;
  if (!registerHooks) {
    throw new Error('These tests require Node.js >= 22.15 (module.registerHooks)');
  }
  registerHooks({
    resolve(specifier: string, context: any, nextResolve: any) {
      if (
        context.parentURL?.includes('/@emscripten-forge/untarjs/lib/') &&
        specifier.startsWith('.') &&
        !/\.(m?js|cjs|wasm|json)$/.test(specifier)
      ) {
        specifier += '.js';
      }
      return nextResolve(specifier, context);
    },
    load(url: string, context: any, nextLoad: any) {
      if (!url.includes('/@emscripten-forge/untarjs/lib/')) {
        return nextLoad(url, context);
      }
      if (url.endsWith('.wasm')) {
        return {
          format: 'module',
          source: 'export default "unpack.wasm";',
          shortCircuit: true
        };
      }
      if (url.endsWith('.js') && !url.endsWith('/unpack.js')) {
        return {
          format: 'module',
          source: fs.readFileSync(new URL(url)),
          shortCircuit: true
        };
      }
      return nextLoad(url, context);
    }
  });
  hooksRegistered = true;
}

/**
 * Initialize untarjs in Node.js
 */
export async function initUntarJSForNode(): Promise<IUnpackJSAPI> {
  registerUntarjsHooks();
  // Use a real dynamic import (TypeScript would turn `import()` into `require()` in CommonJS)
  const dynamicImport = new Function('url', 'return import(url)');
  const { initUntarJS } = await dynamicImport(
    `file://${path.join(UNTARJS_LIB, 'index.js')}`
  );
  return initUntarJS(() => path.join(UNTARJS_LIB, 'unpack.wasm'));
}

/**
 * Create an Emscripten Module with a fresh in-memory filesystem (see fixtures/emscripten-fs)
 */
export async function createEmscriptenModule(): Promise<any> {
  if (!fs.existsSync(EMSCRIPTEN_FS_FIXTURE)) {
    throw new Error(
      `${EMSCRIPTEN_FS_FIXTURE} does not exist, build it with \`yarn run build:test-fixtures\` (requires emsdk)`
    );
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const factory = require(EMSCRIPTEN_FS_FIXTURE);
  return factory();
}
