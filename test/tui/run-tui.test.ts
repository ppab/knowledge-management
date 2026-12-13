import { PassThrough } from 'node:stream';
import { expect, it } from 'vitest';
import { loadScope } from '../../src/application/vault/vault.js';
import { validation } from '../../src/domain/errors.js';
import { runTui } from '../../src/interfaces/tui/tui.js';
import { fixture, type Fixture } from '../fakes/index.js';
import { fakeEditor, FakeStdin, FakeStdout, settle } from './harness.js';

/** A terminal input that is a real stream, for what depends on Node's flowing and paused states. */
class StreamStdin extends PassThrough {
  isTTY = true;
  readonly rawMode: boolean[] = [];
  setRawMode = (on: boolean): void => {
    this.rawMode.push(on);
  };
  ref = (): void => undefined;
  unref = (): void => undefined;
}

/** The real render loop: `harness.tsx` mirrors it, so this is where the loop itself is proven. */
const session = (
  f: Fixture,
  setupIn?: string,
  splash: 'none' | 'still' | 'moving' = 'none',
  stdin: FakeStdin | StreamStdin = new FakeStdin(),
  editor = fakeEditor(),
) => {
  const watched: (readonly string[])[] = [];
  const stdout = new FakeStdout(80, 24);
  stdout.isTTY = splash === 'moving';
  const loads = { count: 0 };

  const running = runTui({
    deps: f.deps,
    editor,
    watcher: {
      watch: (roots) => {
        watched.push(roots);
        return Promise.resolve(() => Promise.resolve());
      },
    },
    plugins: [],
    ...(setupIn === undefined ? { scope: f.scopeOf('/vault') } : { setupIn }),
    loadScope: () => {
      loads.count += 1;
      return loadScope(
        f.deps,
        setupIn === undefined ? { cwd: '/vault', vaults: ['/vault', '/work'] } : { cwd: setupIn },
      );
    },
    cwd: setupIn ?? '/vault',
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    env: {
      ...(splash !== 'moving' && { NO_COLOR: '1' }),
      ...(splash === 'none' && { OFL_NO_SPLASH: '1' }),
    },
  });

  /** Waits for the render number `pass` to listen, then sends the keys. */
  const press = async (pass: number, ...keys: string[]) => {
    await expect.poll(() => stdin.rawMode.filter((on) => on).length).toBe(pass);
    for (const key of ['', ...keys]) {
      if (key !== '') stdin.write(key);
      await new Promise((resolve) => setTimeout(resolve, 60));
      await settle();
    }
  };

  return { editor, watched, stdin, stdout, loads, running, press };
};

it('reloads after an edit on the config screen, and only then', async () => {
  const f = fixture();
  f.addVault('/work', 'work');
  f.fs.files.set('e.md', '---\nid: E\ntitle: Entry\n---\n\nbody\n');
  const { editor, watched, loads, running, press } = session(f);

  await press(1, '\r', 'o'); // the entry, from its own screen
  await expect.poll(() => editor.calls.length).toBe(1);
  await press(2, ' ', ',', 'o');
  await expect.poll(() => editor.calls.length).toBe(2);
  await press(3, ' ', 'q');
  expect((await running).ok).toBe(true);

  expect(editor.calls.map((c) => c.file)).toEqual(['/vault/e.md', '/vault/.ofl/config.yaml']);
  expect(loads.count).toBe(1);
  // What the reload found is what the next pass runs on.
  expect(watched).toEqual([['/vault'], ['/vault'], ['/vault', '/work']]);
});

it('lets go of the terminal before the editor opens, every time', async () => {
  const f = fixture();
  f.fs.files.set('e.md', '---\nid: E\ntitle: Entry\n---\n\nbody\n');
  // Bun stops reading the terminal on `pause`; without it, it takes keys meant for the editor.
  const events: string[] = [];
  const stdin = new StreamStdin();
  stdin.on('pause', () => events.push('pause'));
  const editor = fakeEditor(() => {
    events.push('editor');
  });
  const { running, press } = session(f, undefined, 'none', stdin, editor);

  await press(1, '\r', 'o');
  await expect.poll(() => editor.calls.length).toBe(1);
  await press(2, 'o');
  await expect.poll(() => editor.calls.length).toBe(2);
  await press(3, '\u0003');
  expect((await running).ok).toBe(true);
  expect(events).toEqual(['pause', 'editor', 'pause', 'editor']);
});

it('reloads after a setting is written, on the same screen with the outcome', async () => {
  const f = fixture();
  f.addVault('/work', 'work');
  const { watched, stdin, stdout, loads, running, press } = session(f);

  await press(1, ' ', ',', '\r', '2', '\r');
  await expect.poll(() => watched.length).toBe(2);
  await press(1, ' ', 'q');
  expect((await running).ok).toBe(true);
  expect(stdin.rawMode).toEqual([true, false]); // the terminal was kept throughout
  // Without a terminal Ink writes only the last frame of each render.
  expect(stdout.frames.join('')).toContain('Config · monitor2');
  expect(stdout.frames.join('')).toContain('Saved vault.name');

  expect(f.vaults.get('/vault')?.name).toBe('monitor2');
  expect(loads.count).toBe(1);
  expect(watched).toEqual([['/vault'], ['/vault', '/work']]);
});

it('makes a vault and carries on with it, after a single splash', async () => {
  const f = fixture();
  const { watched, stdout, loads, running, press } = session(f, '/fresh', 'still');

  await press(2, 'x'); // the splash was the first
  await press(2, ...Array.from({ length: 7 }, () => '\r'));
  await press(3, 'c', 'h', 'i', '\r', '\r');
  await expect.poll(() => f.vaults.size).toBe(2);
  await press(3, ' ', 'q');
  expect(await running).toEqual({ ok: true, value: undefined });

  expect(f.vaults.get('/fresh')?.name).toBe('freshx');
  expect(watched).toEqual([['/fresh']]); // nothing is watched before there is a vault
  expect(loads.count).toBe(1);
  expect(stdout.frames.join('').split('openform.link')).toHaveLength(2);
  expect(stdout.frames.join('')).toContain('freshx');
});

it('ends well when making the vault is cancelled', async () => {
  const f = fixture();
  const { watched, loads, running, press } = session(f, '/fresh');
  await press(1, '\r', 'q');
  expect(await running).toEqual({ ok: true, value: undefined });
  expect(f.vaults.has('/fresh')).toBe(false);
  expect({ watched, loads }).toEqual({ watched: [], loads: { count: 0 } });
});

it('cancels with Ctrl-C while typing', async () => {
  const f = fixture();
  const { running, press } = session(f, '/fresh');
  await press(1, 'a', '\u0003');
  expect(await running).toEqual({ ok: true, value: undefined });
  expect(f.vaults.has('/fresh')).toBe(false);
});

it.each([undefined, '/fresh'])('quits with Ctrl-C during the splash (setup in %s)', async (dir) => {
  const f = fixture();
  const { stdin, watched, running } = session(f, dir, 'moving');
  await expect.poll(() => stdin.rawMode).toEqual([true]);
  stdin.write('\u0003');
  expect(await running).toEqual({ ok: true, value: undefined });
  expect(stdin.rawMode.filter((on) => on)).toHaveLength(1); // nothing was rendered after it
  expect(watched).toEqual([]);
});

it('gives the new vault its status, and why when it cannot be opened', async () => {
  const f = fixture();
  const steps = Array.from({ length: 7 }, () => '\r');
  const opened = session(f, '/fresh');
  await opened.press(1, ...steps);
  await opened.press(2, '\u0003');
  await opened.running;
  expect(opened.stdout.frames.join('')).toContain('Created vault "fresh" · git repository');

  const broken = fixture();
  broken.configFailures.vaults.set('/fresh', validation('bad'));
  const { running, press } = session(broken, '/fresh');
  await press(1, ...steps);
  expect(await running).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
});
