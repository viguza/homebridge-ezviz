import crypto from 'crypto';

/**
 * EZVIZ alarm pictures are encrypted when "Video & Picture Encryption" is on (which this
 * plugin's README requires). Encrypted files start with this 16-byte magic, followed by a
 * 32-byte hex MD5(MD5(verification code)), then the AES-128-CBC encrypted JPEG.
 * Same scheme as pyEzviz's decrypt_image.
 */
const MAGIC = Buffer.from('hikencodepicture', 'ascii');
const HEADER_LENGTH = 48;
const IV = Buffer.from([48, 49, 50, 51, 52, 53, 54, 55, 0, 0, 0, 0, 0, 0, 0, 0]); // "01234567" + 8 zero bytes

export class ImageDecryptError extends Error {}

export function isEncryptedImage(data: Buffer): boolean {
  return data.length >= HEADER_LENGTH && data.subarray(0, MAGIC.length).equals(MAGIC);
}

export function isJpeg(data: Buffer): boolean {
  return data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
}

function keyFromCode(code: string): Buffer {
  const key = Buffer.alloc(16, 0);
  Buffer.from(code, 'utf8').copy(key, 0, 0, 16);
  return key;
}

function codeHash(code: string): string {
  const inner = crypto.createHash('md5').update(code, 'utf8').digest('hex');
  return crypto.createHash('md5').update(inner, 'utf8').digest('hex');
}

/**
 * Returns the plain image. Data without the EZVIZ magic is returned unchanged.
 * Throws ImageDecryptError when the verification code does not match or the data is corrupt.
 */
export function decryptEzvizImage(data: Buffer, code: string): Buffer {
  if (!isEncryptedImage(data)) {
    return data;
  }
  const fileHash = data.subarray(MAGIC.length, HEADER_LENGTH).toString('ascii');
  if (fileHash !== codeHash(code)) {
    throw new ImageDecryptError('verification code does not match the encrypted picture');
  }
  try {
    const decipher = crypto.createDecipheriv('aes-128-cbc', keyFromCode(code), IV);
    return Buffer.concat([decipher.update(data.subarray(HEADER_LENGTH)), decipher.final()]);
  } catch (error) {
    throw new ImageDecryptError(`picture decryption failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Test helper / reference: encrypts a picture the way EZVIZ does. */
export function encryptEzvizImage(plain: Buffer, code: string): Buffer {
  const cipher = crypto.createCipheriv('aes-128-cbc', keyFromCode(code), IV);
  return Buffer.concat([MAGIC, Buffer.from(codeHash(code), 'ascii'), cipher.update(plain), cipher.final()]);
}
