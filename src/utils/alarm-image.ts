import { createDecipheriv, createHash } from 'crypto';

const ENCRYPTED_HEADER = Buffer.from('hikencodepicture');
const KEY_HASH_LENGTH = 32;
const IV = Buffer.from([0x30, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0, 0, 0, 0, 0, 0, 0, 0]);

const md5 = (value: string) => createHash('md5').update(value).digest('hex');
const isJpeg = (data: Buffer) => data.length > 2 && data[0] === 0xff && data[1] === 0xd8;

/**
 * Returns an alarm picture as a JPEG HomeKit can show, or null if that isn't possible.
 *
 * With "Video & Picture Encryption" on (which the README asks for) EZVIZ serves alarm
 * pictures encrypted: a "hikencodepicture" header, a double MD5 of the key, then
 * AES-128-CBC data keyed by the camera's verification code.
 */
export function decodeAlarmImage(data: Buffer, verificationCode: string): Buffer | null {
  if (isJpeg(data)) {
    return data;
  }
  const bodyStart = ENCRYPTED_HEADER.length + KEY_HASH_LENGTH;
  if (!data.subarray(0, ENCRYPTED_HEADER.length).equals(ENCRYPTED_HEADER) || data.length <= bodyStart) {
    return null;
  }
  // A mismatch means the user changed the encryption password in the EZVIZ app.
  if (data.toString('latin1', ENCRYPTED_HEADER.length, bodyStart) !== md5(md5(verificationCode))) {
    return null;
  }
  try {
    const key = Buffer.alloc(16);
    key.write(verificationCode);
    const decipher = createDecipheriv('aes-128-cbc', key, IV);
    const image = Buffer.concat([decipher.update(data.subarray(bodyStart)), decipher.final()]);
    return isJpeg(image) ? image : null;
  } catch {
    return null;
  }
}
