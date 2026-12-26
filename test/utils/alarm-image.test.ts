import { createCipheriv, createHash } from 'crypto';
import { decodeAlarmImage } from '../../src/utils/alarm-image';

const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('picture data')]);
const md5 = (value: string) => createHash('md5').update(value).digest('hex');

function encrypt(image: Buffer, code: string): Buffer {
  const key = Buffer.alloc(16);
  key.write(code);
  const cipher = createCipheriv('aes-128-cbc', key, Buffer.from('30313233343536370000000000000000', 'hex'));
  return Buffer.concat([Buffer.from('hikencodepicture'), Buffer.from(md5(md5(code))), cipher.update(image), cipher.final()]);
}

describe('decodeAlarmImage', () => {
  test('returns an unencrypted JPEG as is', () => {
    expect(decodeAlarmImage(jpeg, 'ABCDEF')).toBe(jpeg);
  });

  test('decrypts a picture with the camera\'s verification code', () => {
    expect(decodeAlarmImage(encrypt(jpeg, 'ABCDEF'), 'ABCDEF')).toEqual(jpeg);
  });

  test('returns null rather than unusable bytes', () => {
    expect(decodeAlarmImage(encrypt(jpeg, 'ABCDEF'), 'OTHER')).toBeNull();
    expect(decodeAlarmImage(encrypt(Buffer.from('not a jpeg'), 'ABCDEF'), 'ABCDEF')).toBeNull();
    expect(decodeAlarmImage(encrypt(jpeg, 'ABCDEF').subarray(0, -3), 'ABCDEF')).toBeNull();
    expect(decodeAlarmImage(Buffer.from('<html>expired</html>'), 'ABCDEF')).toBeNull();
    expect(decodeAlarmImage(Buffer.alloc(0), 'ABCDEF')).toBeNull();
  });
});
