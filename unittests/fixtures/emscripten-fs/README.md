# Emscripten FS test fixture

A minimal Emscripten module (empty `main`) exposing the Emscripten `FS`, used to test writing packages into a real Emscripten filesystem from Node.js (file permissions are enforced, like in a kernel).

`fsmod.js` and `fsmod.wasm` are not versioned, build them with [emsdk](https://emscripten.org/docs/getting_started/downloads.html) activated (the CI uses Emscripten 4.0.9, the version used by emscripten-forge 4x):

```sh
yarn run build:test-fixtures
```
