/** Reading the end of a file that grows: the output of a command running in the background. */
import { open } from 'node:fs/promises';

/** How much of the end of the file is read (truncateOutput trims further). */
const TAIL_BYTES = 64 * 1024;

/** The end of `file` when its size is not `knownSize` (nothing new: undefined). */
export async function tailFile(
  file: string,
  knownSize: number,
): Promise<{ tail: string; size: number; cut: boolean } | undefined> {
  const fh = await open(file, 'r');
  try {
    const { size } = await fh.stat();
    if (size === knownSize) return undefined;
    const length = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(length);
    await fh.read(buf, 0, length, size - length);
    return { tail: buf.toString('utf8'), size, cut: size > length };
  } finally {
    await fh.close();
  }
}
