/* eslint-env node, es2020 */
import * as zlib from 'zlib';

/**
 * Helpers creating archives in tests: tar (optionally compressed), zip (wheels) and .conda packages
 */

export const MTIME = 1700000000;

export interface ITarEntry {
  name: string;
  content?: string | Uint8Array;
  mode?: number;
  // 0: file, 1: hardlink, 2: symlink, 5: directory
  typeflag?: '0' | '1' | '2' | '5';
  linkname?: string;
}

export function createTar(entries: ITarEntry[]): Buffer {
  const octal = (value: number, length: number) =>
    `${value.toString(8).padStart(length - 1, '0')}\0`;
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const content = Buffer.from(entry.content ?? '');
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, 100, 'utf8');
    header.write(octal(entry.mode ?? 0o644, 8), 100, 8, 'ascii');
    header.write(octal(0, 8), 108, 8, 'ascii');
    header.write(octal(0, 8), 116, 8, 'ascii');
    header.write(octal(content.length, 12), 124, 12, 'ascii');
    header.write(octal(MTIME, 12), 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header.write(entry.typeflag ?? '0', 156, 1, 'ascii');
    header.write(entry.linkname ?? '', 157, 100, 'utf8');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(
      header,
      content,
      Buffer.alloc((512 - (content.length % 512)) % 512)
    );
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

export function createTarGz(entries: ITarEntry[]): Uint8Array {
  return new Uint8Array(zlib.gzipSync(createTar(entries)));
}

export interface IZipEntry {
  name: string;
  content?: string | Uint8Array;
  // Unix permissions, stored in the external attributes. Not set: no Unix attributes (MS-DOS zip)
  mode?: number;
  directory?: boolean;
  deflate?: boolean;
}

export function createZip(entries: IZipEntry[]): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  // 2023-11-14 22:13:20, in MS-DOS format
  const dosTime = (22 << 11) | (13 << 5) | (20 >> 1);
  const dosDate = ((2023 - 1980) << 9) | (11 << 5) | 14;

  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const content = Buffer.from(entry.content ?? '');
    const data = entry.deflate ? zlib.deflateRawSync(content) : content;
    const crc = zlib.crc32(content);
    const method = entry.deflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, data);

    const unix = entry.mode !== undefined;
    const fileType = entry.directory ? 0o040000 : 0o100000;
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    // Version made by: Unix (3) or MS-DOS (0)
    central.writeUInt16LE(((unix ? 3 : 0) << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(name.length, 28);
    const external = unix
      ? ((fileType | (entry.mode as number)) << 16) >>> 0
      : entry.directory
        ? 0x10
        : 0;
    central.writeUInt32LE(external, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);

    offset += local.length + name.length + data.length;
  }

  const central = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(
    Buffer.concat([...localParts, central, end])
  );
}

/**
 * Create a .conda package: a zip containing zstd-compressed pkg and info tarballs
 */
export function createConda(
  name: string,
  pkg: ITarEntry[],
  info: ITarEntry[]
): Uint8Array {
  const zstd = (entries: ITarEntry[]) =>
    new Uint8Array((zlib as any).zstdCompressSync(createTar(entries)));
  return createZip([
    { name: 'metadata.json', content: '{"conda_pkg_format_version": 2}' },
    { name: `pkg-${name}.tar.zst`, content: zstd(pkg) },
    { name: `info-${name}.tar.zst`, content: zstd(info) }
  ]);
}

/**
 * Replace the global fetch by one serving the given files, by URL basename
 */
export function serveFiles(files: { [filename: string]: Uint8Array }): () => void {
  const fetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    const filename = url.split('/').pop() as string;
    if (!files[filename]) {
      return new Response(null, { status: 404 });
    }
    return new Response(files[filename]);
  }) as any;
  return () => {
    globalThis.fetch = fetch;
  };
}
