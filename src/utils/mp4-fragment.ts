import { Mp4Box } from './mp4-parser.js';

export interface FragmentInfo {
  trackId: number;
  /** Whether the fragment's first sample can be decoded on its own. */
  keyframe: boolean;
}

const TFHD_BASE_DATA_OFFSET = 0x01;
const TFHD_SAMPLE_DESCRIPTION_INDEX = 0x02;
const TFHD_DEFAULT_DURATION = 0x08;
const TFHD_DEFAULT_SIZE = 0x10;
const TFHD_DEFAULT_FLAGS = 0x20;
const TRUN_DATA_OFFSET = 0x001;
const TRUN_FIRST_SAMPLE_FLAGS = 0x004;
const TRUN_SAMPLE_DURATION = 0x100;
const TRUN_SAMPLE_SIZE = 0x200;
const TRUN_SAMPLE_FLAGS = 0x400;
const SAMPLE_IS_NON_SYNC = 0x10000;

/** Payload of the first direct child box of the given type, or null. */
function findBox(data: Buffer, type: string): Buffer | null {
  let offset = 0;
  while (offset + 8 <= data.length) {
    const size = data.readUInt32BE(offset);
    if (size < 8) {
      return null;
    }
    if (data.toString('latin1', offset + 4, offset + 8) === type) {
      return data.subarray(offset + 8, offset + size);
    }
    offset += size;
  }
  return null;
}

/**
 * Reads which track a moof's first fragment belongs to and whether it starts on a keyframe.
 * In a moof with both, ffmpeg writes the video (mapped first) before the audio.
 * Returns null if the box doesn't have the expected structure.
 */
export function readFragmentInfo(moof: Mp4Box): FragmentInfo | null {
  const traf = findBox(moof.data, 'traf');
  const tfhd = traf && findBox(traf, 'tfhd');
  const trun = traf && findBox(traf, 'trun');
  if (!tfhd || !trun || tfhd.length < 8 || trun.length < 8) {
    return null;
  }

  const tfhdFlags = tfhd.readUInt32BE(0) & 0xffffff;
  const trackId = tfhd.readUInt32BE(4);
  const trunFlags = trun.readUInt32BE(0) & 0xffffff;

  let source: Buffer;
  let offset: number;
  if (trunFlags & TRUN_FIRST_SAMPLE_FLAGS) {
    source = trun;
    offset = 8 + (trunFlags & TRUN_DATA_OFFSET ? 4 : 0);
  } else if (trunFlags & TRUN_SAMPLE_FLAGS) {
    source = trun;
    offset = 8 + (trunFlags & TRUN_DATA_OFFSET ? 4 : 0)
      + (trunFlags & TRUN_SAMPLE_DURATION ? 4 : 0)
      + (trunFlags & TRUN_SAMPLE_SIZE ? 4 : 0);
  } else if (tfhdFlags & TFHD_DEFAULT_FLAGS) {
    source = tfhd;
    offset = 8 + (tfhdFlags & TFHD_BASE_DATA_OFFSET ? 8 : 0)
      + (tfhdFlags & TFHD_SAMPLE_DESCRIPTION_INDEX ? 4 : 0)
      + (tfhdFlags & TFHD_DEFAULT_DURATION ? 4 : 0)
      + (tfhdFlags & TFHD_DEFAULT_SIZE ? 4 : 0);
  } else {
    return null;
  }
  if (offset + 4 > source.length) {
    return null;
  }
  return { trackId, keyframe: (source.readUInt32BE(offset) & SAMPLE_IS_NON_SYNC) === 0 };
}

/** Video codec named by an init segment's sample entry, in ffmpeg's naming. */
export function readVideoCodec(moov: Mp4Box): string | null {
  if (moov.data.includes('avc1')) {
    return 'h264';
  }
  return moov.data.includes('hev1') || moov.data.includes('hvc1') ? 'hevc' : null;
}
