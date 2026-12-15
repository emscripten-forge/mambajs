import { bootstrapPython } from "../../../packages/mambajs/src";
import { expect } from 'earl';

// What bootstrapPython calls on the Module, depending on the pyjs version the
// Module was built with.

async function test() {
  // pyjs >= 5: one synchronous startPython, python's prefix as PYTHONHOME
  {
    const calls: any[] = [];
    const Module = {
      startPython: (options: any) => calls.push(['startPython', options]),
      // (xeus-python still defines these for older loaders: not called)
      init_phase_1: async () => calls.push(['init_phase_1']),
      init_phase_2: () => calls.push(['init_phase_2'])
    };
    await bootstrapPython({ Module, prefix: '/', pythonVersion: [3, 14] });
    expect(calls).toEqual([['startPython', { env: { PYTHONHOME: '/' } }]]);
  }

  // pyjs < 5: the two init phases, in order, the first one awaited
  {
    const calls: any[] = [];
    const Module = {
      init_phase_1: async (...args: any[]) => {
        await new Promise(resolve => setTimeout(resolve, 5));
        calls.push(['init_phase_1', ...args]);
      },
      init_phase_2: (...args: any[]) => calls.push(['init_phase_2', ...args])
    };
    await bootstrapPython({
      Module,
      prefix: '/',
      pythonVersion: [3, 13],
      verbose: true
    });
    expect(calls).toEqual([
      ['init_phase_1', '/', [3, 13], true],
      ['init_phase_2', '/', [3, 13], true]
    ]);
  }
}

test();
