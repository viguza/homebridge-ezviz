import {
  ImageDecryptError,
  decryptEzvizImage,
  encryptEzvizImage,
  isEncryptedImage,
  isJpeg,
} from '../../src/utils/image-decrypt';

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(5000, 7), Buffer.from([0xff, 0xd9])]);

describe('EZVIZ alarm picture decryption', () => {
  test('round-trips an encrypted picture with the right verification code', () => {
    const encrypted = encryptEzvizImage(JPEG, 'ABCDEF');
    expect(isEncryptedImage(encrypted)).toBe(true);
    expect(isJpeg(encrypted)).toBe(false);
    const plain = decryptEzvizImage(encrypted, 'ABCDEF');
    expect(plain.equals(JPEG)).toBe(true);
    expect(isJpeg(plain)).toBe(true);
  });

  test('a plain JPEG is returned unchanged', () => {
    expect(decryptEzvizImage(JPEG, 'ABCDEF')).toBe(JPEG);
  });

  test('a wrong verification code throws ImageDecryptError', () => {
    const encrypted = encryptEzvizImage(JPEG, 'ABCDEF');
    expect(() => decryptEzvizImage(encrypted, 'WRONG1')).toThrow(ImageDecryptError);
  });

  test('a corrupted payload throws ImageDecryptError', () => {
    const encrypted = encryptEzvizImage(JPEG, 'ABCDEF');
    const corrupted = encrypted.subarray(0, encrypted.length - 5);
    expect(() => decryptEzvizImage(corrupted, 'ABCDEF')).toThrow(ImageDecryptError);
  });
});
