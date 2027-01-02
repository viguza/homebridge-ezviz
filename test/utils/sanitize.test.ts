import { redactCredentials } from '../../src/utils/sanitize';

describe('redactCredentials', () => {
  test('masks username and password embedded in an RTSP URL', () => {
    const url = 'rtsp://admin:s3cr3t@192.168.1.172:554/Streaming/Channels/1/';
    expect(redactCredentials(url)).toBe('rtsp://***:***@192.168.1.172:554/Streaming/Channels/1/');
  });

  test('masks a credentialed URL embedded inside a full ffmpeg command line', () => {
    const command = '-rtsp_transport tcp -timeout 5000000 -i rtsp://admin:s3cr3t@192.168.1.172:554/Streaming/Channels/1/ -vframes 1 -f mjpeg -';
    expect(redactCredentials(command)).toBe(
      '-rtsp_transport tcp -timeout 5000000 -i rtsp://***:***@192.168.1.172:554/Streaming/Channels/1/ -vframes 1 -f mjpeg -',
    );
    expect(redactCredentials(command)).not.toContain('s3cr3t');
  });

  test('fully masks a password containing @', () => {
    expect(redactCredentials('rtsp://admin:ab@cd@1.2.3.4/x')).toBe('rtsp://***:***@1.2.3.4/x');
  });

  test('fully masks a password containing /', () => {
    const result = redactCredentials('-i rtsp://admin:ab/cd@1.2.3.4/x -f mjpeg');
    expect(result).toBe('-i rtsp://***:***@1.2.3.4/x -f mjpeg');
  });

  test('masks live view encryption keys', () => {
    expect(redactCredentials('-srtp_out_suite AES_CM_128 -srtp_out_params c2VjcmV0+/== srtp://10.0.0.2:5000'))
      .toBe('-srtp_out_suite AES_CM_128 -srtp_out_params *** srtp://10.0.0.2:5000');
  });

  test('leaves a URL with no embedded credentials unchanged', () => {
    const url = 'rtsp://192.168.1.172:554/Streaming/Channels/1/';
    expect(redactCredentials(url)).toBe(url);
  });

  test('leaves plain text with no URL unchanged', () => {
    expect(redactCredentials('ffmpeg exited with code 1')).toBe('ffmpeg exited with code 1');
  });
});
