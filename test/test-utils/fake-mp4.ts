import { Mp4Box } from '../../src/utils/mp4-parser';

export function box(type: string, ...content: Buffer[]): Buffer {
  const data = Buffer.concat(content);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length + 8, 0);
  header.write(type, 4, 'latin1');
  return Buffer.concat([header, data]);
}

export function u32(...values: number[]): Buffer {
  const buffer = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => buffer.writeUInt32BE(value, i * 4));
  return buffer;
}

export function toBox(raw: Buffer): Mp4Box {
  return { header: raw.subarray(0, 8), length: raw.length - 8, type: raw.toString('latin1', 4, 8), data: raw.subarray(8) };
}

export const SYNC = 0x2000000;
export const NON_SYNC = 0x1010000;

/** A one-sample moof with its flags in tfhd, as ffmpeg's frag_every_frame writes it. */
export function moof(trackId: number, sampleFlags: number): Buffer {
  return box('moof',
    box('mfhd', u32(0, 1)),
    box('traf',
      box('tfhd', u32(0x020038, trackId, 512, 100, sampleFlags)),
      box('trun', u32(0x000001, 1, 0))));
}

export const ftyp = box('ftyp', Buffer.from('isom'));
export const moov = box('moov', Buffer.from('....avc1....'));
