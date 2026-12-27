import { run } from '../../src/utils/run';

const node = (script: string): [string, string[]] => [process.execPath, ['-e', script]];

describe('run', () => {
  test('returns binary output untouched and passes the input on', async () => {
    const input = Buffer.from([0, 0xff, 0x80, 10]);
    const { stdout, stderr } = await run(...node('process.stdin.pipe(process.stdout); console.error("note")'), { input });
    expect(stdout).toEqual(input);
    expect(stderr).toBe('note\n');
  });

  test('accepts more output than Node\'s default limit', async () => {
    const { stdout } = await run(...node('process.stdout.write(Buffer.alloc(3e6))'));
    expect(stdout).toHaveLength(3e6);
  });

  test('fails when the program does, unless its output is wanted anyway', async () => {
    const failing = node('console.error("why"); process.exitCode = 1');
    await expect(run(...failing)).rejects.toThrow('why');
    expect((await run(...failing, { allowFailure: true })).stderr).toBe('why\n');
    await expect(run('/no/such/program', [])).rejects.toThrow('ENOENT');
  });

  test('ends a program that takes too long, even one that ignores being asked', async () => {
    const stuck = node('process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)');
    await expect(run(...stuck, { timeout: 500 })).rejects.toThrow('Timed out after 500 ms');
  });

  test('does not crash when the program ends without reading its input', async () => {
    await run(...node('process.exit()'), { input: Buffer.alloc(5e6) });
  });
});
