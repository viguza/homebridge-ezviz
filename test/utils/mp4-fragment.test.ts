import { readFragmentInfo, readVideoCodec } from '../../src/utils/mp4-fragment';
import { box, moof, NON_SYNC, SYNC, toBox, u32 } from '../test-utils/fake-mp4';

describe('readFragmentInfo', () => {
  test('reads the track and keyframe flag from the tfhd defaults', () => {
    expect(readFragmentInfo(toBox(moof(1, SYNC)))).toEqual({ trackId: 1, keyframe: true });
    expect(readFragmentInfo(toBox(moof(2, NON_SYNC)))).toEqual({ trackId: 2, keyframe: false });
  });

  test('prefers the first-sample flags, then per-sample flags, over the defaults', () => {
    const withTrun = (...trun: number[]) => toBox(box('moof', box('traf',
      box('tfhd', u32(0x020020, 1, NON_SYNC)), box('trun', u32(...trun)))));
    expect(readFragmentInfo(withTrun(0x000005, 1, 0, SYNC))?.keyframe).toBe(true);
    // data offset, then duration, size and flags for the one sample
    expect(readFragmentInfo(withTrun(0x000701, 1, 0, 512, 100, SYNC))?.keyframe).toBe(true);
  });

  test('reads the video when a fragment also carries audio', () => {
    const traf = (trackId: number, flags: number) => box('traf',
      box('tfhd', u32(0x020020, trackId, flags)), box('trun', u32(0, 1)));
    expect(readFragmentInfo(toBox(box('moof', traf(1, SYNC), traf(2, SYNC))))).toEqual({ trackId: 1, keyframe: true });
    expect(readFragmentInfo(toBox(box('moof', traf(1, NON_SYNC), traf(2, SYNC)))))
      .toEqual({ trackId: 1, keyframe: false });
  });

  test('returns null for anything malformed', () => {
    expect(readFragmentInfo(toBox(box('moof')))).toBeNull();
    expect(readFragmentInfo(toBox(box('moof', u32(3, 0))))).toBeNull();
    expect(readFragmentInfo(toBox(box('moof', box('traf',
      box('tfhd', u32(0x020020, 1)), box('trun', u32(0, 1))))))).toBeNull();
    expect(readFragmentInfo(toBox(box('moof', box('traf',
      box('tfhd', u32(0x020000, 1)), box('trun', u32(0, 1))))))).toBeNull();
  });
});

describe('readVideoCodec', () => {
  test('names the codec as ffmpeg does', () => {
    expect(readVideoCodec(toBox(box('moov', Buffer.from('..avc1..'))))).toBe('h264');
    expect(readVideoCodec(toBox(box('moov', Buffer.from('..hev1..'))))).toBe('hevc');
    expect(readVideoCodec(toBox(box('moov', Buffer.from('..av01..'))))).toBeNull();
  });
});
