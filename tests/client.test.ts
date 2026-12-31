import { expect, test } from 'bun:test';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Account } from '../src/account.ts';
import { SpacemoltClient } from '../src/client.ts';
import { MemoryCredentialStore } from '../src/auth/credentials.ts';
import { FileCredentialStore } from '../src/auth/file-store.ts';
import type { WelcomeFrame } from '../src/protocol.ts';
import { mockFactory, MockSocket } from './mock-socket.ts';
import { requireValue } from './require-value.ts';
import { gameState, player } from './fixtures.ts';

function welcomePayload(): WelcomeFrame['payload'] {
  return {
    version: '0.452.0',
    release_date: '2026-06-20',
    release_notes: [],
    tick_rate: 5,
    current_tick: 1,
    server_time: 1,
    game_info: '',
    website: '',
    help_text: '',
    terms: '',
  };
}

/** Auto-respond to welcome/login/get_status so an account connects+auths. */
function autoServe(socket: MockSocket, username: string): void {
  socket.serverSend({ type: 'welcome', payload: welcomePayload() });
  socket.onClientSend = (frame, s) => {
    if (frame.action === 'login') {
      s.serverSend({ type: 'logged_in', request_id: frame.request_id, payload: { player: { username } } });
    } else if (frame.action === 'get_status') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: {
          result: 'ok',
          structuredContent: gameState({ player: player({ id: `plr_${username}`, username }) }),
        },
      });
    }
  };
}

/** A factory that auto-serves every socket and records when each one was created. */
function servedFactory() {
  const sockets: MockSocket[] = [];
  const openedAt: number[] = [];
  const factory = (url: string): MockSocket => {
    const socket = new MockSocket(url);
    sockets.push(socket);
    openedAt.push(performance.now());
    queueMicrotask(() => autoServe(socket, 'pilot'));
    return socket;
  };
  return { factory, sockets, openedAt };
}

// --- credential stores ---

test('MemoryCredentialStore put/get/list/remove', async () => {
  const store = new MemoryCredentialStore();
  await store.put({ id: 'a', credentials: { kind: 'login', username: 'a', password: 'pw' } });
  expect((await store.get('a'))?.credentials.kind).toBe('login');
  expect((await store.list()).length).toBe(1);
  await store.remove('a');
  expect(await store.get('a')).toBeUndefined();
});

test('FileCredentialStore round-trips through disk', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'smolt-'));
  const path = join(dir, 'creds.json');
  const store = new FileCredentialStore(path);
  await store.put({
    id: 'Nova',
    credentials: { kind: 'login', username: 'Nova', password: 'secret' },
    playerId: 'plr_1',
  });
  // a fresh instance reads what the first wrote
  const reopened = new FileCredentialStore(path);
  const got = await reopened.get('Nova');
  expect(got?.playerId).toBe('plr_1');
  const onDisk = JSON.parse(await readFile(path, 'utf-8'));
  expect(onDisk.version).toBe(1);
  expect(onDisk.accounts.Nova.credentials.password).toBe('secret');
  if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600);
});

test('FileCredentialStore treats only a missing file as an empty store', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'smolt-'));
  const missing = new FileCredentialStore(join(dir, 'missing.json'));
  expect(await missing.list()).toEqual([]);

  const malformedPath = join(dir, 'malformed.json');
  await writeFile(malformedPath, '{not json');
  expect(new FileCredentialStore(malformedPath).list()).rejects.toThrow();

  const invalidAccountPath = join(dir, 'invalid-account.json');
  await writeFile(
    invalidAccountPath,
    JSON.stringify({ version: 1, accounts: { Nova: { id: 'Other', credentials: { kind: 'login' } } } }),
  );
  expect(new FileCredentialStore(invalidAccountPath).list()).rejects.toThrow('Invalid account "Nova"');
});

test('addToken persists a login token under the requested id', async () => {
  const store = new MemoryCredentialStore();
  const client = new SpacemoltClient({ store });
  expect(await client.addToken('Nova', 'token-value')).toBe('Nova');
  expect(await store.get('Nova')).toEqual({
    id: 'Nova',
    credentials: { kind: 'login_token', token: 'token-value' },
  });
});

test('register connects, persists generated credentials, and reports the account', async () => {
  const { factory, sockets } = mockFactory();
  const store = new MemoryCredentialStore();
  const client = new SpacemoltClient({ store, webSocketFactory: factory, seedState: false });
  const registering = client.register({ username: 'Nova', empire: 'solarian', registration_code: 'code' });
  const socket = requireValue(sockets[0]);
  socket.serverSend({ type: 'welcome', payload: welcomePayload() });
  socket.onClientSend = (frame, server) => {
    if (frame.action !== 'register') return;
    server.serverSend({ type: 'registered', payload: { password: 'generated-secret', player_id: 'plr_1' } });
    server.serverSend({ type: 'logged_in', payload: { player: { username: 'Nova' } } });
  };

  const { account, result } = await registering;
  expect(account).toBe(requireValue(client.account('Nova')));
  expect(result.password).toBe('generated-secret');
  expect(await store.get('Nova')).toEqual({
    id: 'Nova',
    credentials: { kind: 'login', username: 'Nova', password: 'generated-secret' },
    playerId: 'plr_1',
  });
});

test('register removes and closes an account when registration fails', async () => {
  const { factory, sockets } = mockFactory();
  const client = new SpacemoltClient({ webSocketFactory: factory, seedState: false });
  const registering = client.register({ username: 'Nova', empire: 'solarian', registration_code: 'bad' });
  const socket = requireValue(sockets[0]);
  socket.serverSend({ type: 'welcome', payload: welcomePayload() });
  socket.onClientSend = (frame, server) => {
    if (frame.action === 'register') {
      server.serverSend({
        type: 'error',
        request_id: frame.request_id,
        payload: { code: 'invalid_registration_code', message: 'bad code' },
      });
    }
  };

  await expect(registering).rejects.toMatchObject({ code: 'invalid_registration_code' });
  expect(client.account('Nova')).toBeUndefined();
  expect(await client.credentialStore.get('Nova')).toBeUndefined();
});

// --- multi-account client ---

test('connect authenticates a stored account and captures player id', async () => {
  const { factory, sockets } = mockFactory();
  const store = new MemoryCredentialStore();
  const client = new SpacemoltClient({ webSocketFactory: factory, store });
  await client.addLogin('Nova', 'pw');

  const connectP = client.connect('Nova');
  // the account's socket is created synchronously inside connect()
  await Promise.resolve();
  autoServe(requireValue(sockets[0]), 'Nova');
  const account = await connectP;

  expect(account.authenticated).toBe(true);
  expect(client.account('Nova')).toBe(account);
  expect((await store.get('Nova'))?.playerId).toBe('plr_Nova');
});

test('connectAll connects every stored account', async () => {
  const { factory, sockets } = mockFactory();
  const client = new SpacemoltClient({ webSocketFactory: factory, connectStaggerMs: 0 });
  await client.addLogin('Nova', 'pw');
  await client.addLogin('Rex', 'pw');

  const allP = client.connectAll();
  // serve each socket as it is created
  for (const name of ['Nova', 'Rex']) {
    // wait for the next socket to appear
    while (sockets.length < (name === 'Nova' ? 1 : 2)) await new Promise((r) => setTimeout(r, 1));
    autoServe(requireValue(sockets[name === 'Nova' ? 0 : 1]), name);
  }
  const accounts = await allP;
  expect(accounts.length).toBe(2);
  expect(client.ids().sort()).toEqual(['Nova', 'Rex']);
});

test('connectAll/connectOwned report each account via onConnect as it finishes, not just at the end', async () => {
  const { factory, sockets } = mockFactory();
  const client = new SpacemoltClient({
    webSocketFactory: factory,
    connectStaggerMs: 0,
    connectBatchSize: 1,
    connectBatchWaitMs: 200, // large relative to a single connect, so Nova finishing
    // well before Rex proves onConnect fired incrementally, not only once the
    // whole batch (which would take >= 200ms here) settles.
  });
  await client.addLogin('Nova', 'pw');
  await client.addLogin('Rex', 'pw');

  const seen: string[] = [];
  const allP = client.connectAll({ onConnect: (account) => seen.push(requireValue(account.id)) });

  while (sockets.length < 1) await new Promise((r) => setTimeout(r, 1));
  autoServe(requireValue(sockets[0]), 'Nova');
  // Give Nova's connect a moment to settle, well before Rex's batch-wait delay
  // (200ms) elapses — proving onConnect already fired for it.
  await new Promise((r) => setTimeout(r, 20));
  expect(seen).toEqual(['Nova']);

  while (sockets.length < 2) await new Promise((r) => setTimeout(r, 1));
  autoServe(requireValue(sockets[1]), 'Rex');
  await allP;
  expect(seen).toEqual(['Nova', 'Rex']);
});

test('connectIds does not pause between batches at or under connectBatchSize', async () => {
  const { factory, sockets } = mockFactory();
  const client = new SpacemoltClient({
    webSocketFactory: factory,
    connectStaggerMs: 5,
    connectBatchSize: 3,
    connectBatchWaitMs: 1000, // would dominate the timing below if ever triggered
  });
  await client.addLogin('A', 'pw');
  await client.addLogin('B', 'pw');
  await client.addLogin('C', 'pw');

  const start = Date.now();
  const allP = client.connectAll();
  for (let i = 0; i < 3; i++) {
    while (sockets.length < i + 1) await new Promise((r) => setTimeout(r, 1));
    autoServe(requireValue(sockets[i]), `acct${i}`);
  }
  await allP;
  expect(Date.now() - start).toBeLessThan(500); // well under the batch pause
});

test('connectIds measures the batch window from the oldest start, not the latest one', async () => {
  const { factory, openedAt } = servedFactory();
  const client = new SpacemoltClient({
    webSocketFactory: factory,
    connectStaggerMs: 80,
    connectBatchSize: 2,
    connectBatchWaitMs: 250,
  });
  await client.addLogin('A', 'pw');
  await client.addLogin('B', 'pw');
  await client.addLogin('C', 'pw');
  await client.connectAll();

  const [a, b, c] = openedAt;
  expect(openedAt).toHaveLength(3);
  expect(requireValue(b) - requireValue(a)).toBeGreaterThanOrEqual(60); // the 80ms stagger
  // Oldest-start window: C opens at A+250. Latest-start window: B+250 = A+330.
  // Stagger alone: B+80 = A+160.
  const gap = requireValue(c) - requireValue(a);
  expect(gap).toBeGreaterThanOrEqual(230);
  expect(gap).toBeLessThan(295);
});

test('connectAll retries a rejected handshake instead of aborting the rest of the fleet', async () => {
  const sockets: MockSocket[] = [];
  let created = 0;
  const factory = (url: string): MockSocket => {
    created++;
    // Nova's first connection attempt fails to open — simulates a 429 on the
    // WS upgrade from the per-IP connection cap (e.g. a large fleet burst).
    const s = new MockSocket(url, { failToOpen: created === 1 });
    sockets.push(s);
    return s;
  };

  const client = new SpacemoltClient({
    webSocketFactory: factory,
    connectStaggerMs: 0,
    connectRetry: { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 2 },
  });
  await client.addLogin('Nova', 'pw');
  await client.addLogin('Rex', 'pw');

  const allP = client.connectAll();

  // socket 0 is Nova's failed attempt (nothing to serve); socket 1 is Nova's
  // retry; socket 2 is Rex's (only attempted after Nova finally succeeds,
  // since connectIds awaits each id in turn).
  while (sockets.length < 2) await new Promise((r) => setTimeout(r, 1));
  autoServe(requireValue(sockets[1]), 'Nova');
  while (sockets.length < 3) await new Promise((r) => setTimeout(r, 1));
  autoServe(requireValue(sockets[2]), 'Rex');

  const accounts = await allP;
  expect(accounts.length).toBe(2);
  expect(accounts.every((a) => a.authenticated)).toBe(true);
  expect(created).toBe(3); // Nova's failed attempt + Nova's retry + Rex
});

test('connect() honors retry_after when a 4003 close arrives before auth completes', async () => {
  const sockets: MockSocket[] = [];
  let created = 0;
  const factory = (url: string): MockSocket => {
    created++;
    const s = new MockSocket(url);
    sockets.push(s);
    if (created === 1) {
      // Let the WS upgrade complete normally, then simulate the server
      // closing with the connection-rate-limit code shortly after — matches
      // the documented gameserver behavior (v0.471.4): the handshake
      // succeeds, then the connection is closed with 4003 (instead of
      // hanging) while waiting for `welcome`.
      setTimeout(() => s.close(4003, 'retry_after=1'), 0);
    }
    return s;
  };

  const client = new SpacemoltClient({
    webSocketFactory: factory,
    connectStaggerMs: 0,
    // A large fallback so honoring the 1s retry_after hint is unambiguous.
    connectRetry: { maxRetries: 2, baseDelayMs: 5000, maxDelayMs: 5000 },
  });
  await client.addLogin('Nova', 'pw');

  const start = Date.now();
  const connectP = client.connect('Nova');
  while (sockets.length < 2) await new Promise((r) => setTimeout(r, 5));
  autoServe(requireValue(sockets[1]), 'Nova');
  const account = await connectP;
  const elapsed = Date.now() - start;

  expect(account.authenticated).toBe(true);
  expect(elapsed).toBeGreaterThanOrEqual(900); // honored the ~1000ms hint (some timer jitter tolerated)
  expect(elapsed).toBeLessThan(3000); // ...not the 5000ms fallback
}, 6000);

test('connect gives up after connectRetry is exhausted and does not leak a stale account', async () => {
  const factory = (url: string): MockSocket => new MockSocket(url, { failToOpen: true });
  const client = new SpacemoltClient({
    webSocketFactory: factory,
    connectRetry: { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 2 },
  });
  await client.addLogin('Nova', 'pw');

  await expect(client.connect('Nova')).rejects.toBeDefined();
  expect(client.account('Nova')).toBeUndefined();
  expect(client.ids()).toEqual([]);
});

test('connectRetry: false fails fast on a rejected handshake', async () => {
  const factory = (url: string): MockSocket => new MockSocket(url, { failToOpen: true });
  const client = new SpacemoltClient({ webSocketFactory: factory, connectRetry: false });
  await client.addLogin('Nova', 'pw');

  await expect(client.connect('Nova')).rejects.toBeDefined();
});

test('connectAll tolerates one account failing to connect', async () => {
  const sockets: MockSocket[] = [];
  let created = 0;
  const factory = (url: string): MockSocket => {
    created++;
    // The 2nd account ("Bad", by addLogin order) can never open its socket — a
    // permanent failure (bad/blocked credentials, a game-side-deleted account).
    // With connectRetry disabled it fails fast, and connectIds must skip it
    // rather than aborting the whole fleet.
    const s = new MockSocket(url, { failToOpen: created === 2 });
    sockets.push(s);
    return s;
  };
  const client = new SpacemoltClient({
    webSocketFactory: factory,
    connectStaggerMs: 0,
    connectRetry: false,
  });
  await client.addLogin('Nova', 'pw');
  await client.addLogin('Bad', 'pw');
  await client.addLogin('Rex', 'pw');

  const originalWarn = console.warn;
  const warnings: unknown[][] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };

  try {
    const allP = client.connectAll();
    // connectIds awaits each id in turn: socket 0 = Nova, socket 1 = Bad
    // (fails to open, skipped), socket 2 = Rex.
    while (sockets.length < 1) await new Promise((r) => setTimeout(r, 1));
    autoServe(requireValue(sockets[0]), 'Nova');
    while (sockets.length < 3) await new Promise((r) => setTimeout(r, 1));
    autoServe(requireValue(sockets[2]), 'Rex');

    const accounts = await allP;
    expect(accounts.length).toBe(2);
    expect(client.ids().sort()).toEqual(['Nova', 'Rex']);
    expect(client.account('Bad')).toBeUndefined();
    expect(warnings.length).toBe(1);
    expect(String(warnings[0]?.[0])).toContain('Bad');
  } finally {
    console.warn = originalWarn;
  }
});

test('remove closes and forgets an account', async () => {
  const { factory, sockets } = mockFactory();
  const client = new SpacemoltClient({ webSocketFactory: factory });
  await client.addLogin('Nova', 'pw');
  const connectP = client.connect('Nova');
  await Promise.resolve();
  autoServe(requireValue(sockets[0]), 'Nova');
  await connectP;

  await client.remove('Nova');
  expect(client.account('Nova')).toBeUndefined();
  expect(await client.credentialStore.get('Nova')).toBeUndefined();
});

// --- client-driven reconnect (a mass disconnect, e.g. a game-server restart) ---

test('reconnects after a shared disconnect share the start budget of the initial connects', async () => {
  // Regression test for a real incident: a game-server restart closed every
  // connected account's socket near-simultaneously. Each account used to
  // reconnect on its own independent timer with no coordination. Reconnects
  // must go through the same sliding window as the initial connect, and that
  // window must not reset when the connect queue empties.
  const { factory, sockets, openedAt } = servedFactory();
  const client = new SpacemoltClient({
    webSocketFactory: factory,
    connectStaggerMs: 80,
    connectBatchSize: 2,
    connectBatchWaitMs: 250,
  });
  await client.addLogin('A', 'pw');
  await client.addLogin('B', 'pw');
  await client.connectAll();

  // Close both at once — the same event a mass disconnect would cause.
  for (const socket of [...sockets]) socket.close(1006, 'abnormal');
  while (sockets.length < 4) await Bun.sleep(5);

  const [a, b, r1, r2] = openedAt;
  expect(requireValue(b) - requireValue(a)).toBeGreaterThanOrEqual(60);
  // Oldest-start window: the first reconnect opens at A+250. A reset budget
  // opens it at B+80 = A+160; a latest-start window at B+250 = A+330.
  const first = requireValue(r1) - requireValue(a);
  expect(first).toBeGreaterThanOrEqual(230);
  expect(first).toBeLessThan(295);
  // The second waits for B's slot (B+250 = A+330) and the 80ms stagger, not another full window.
  const second = requireValue(r2) - requireValue(r1);
  expect(second).toBeGreaterThanOrEqual(50);
  expect(second).toBeLessThan(160);
  client.closeAll();
}, 5000);

test('onAccountConnected fires only once; onAccountReconnected fires after, with the SAME Account instance', async () => {
  // Reconnection is in place (Account.reconnectOnce), not a new instance —
  // anything holding a direct reference (e.g. a running loop) must keep
  // working transparently across a reconnect.
  const { factory, sockets } = mockFactory();
  const client = new SpacemoltClient({ webSocketFactory: factory, connectStaggerMs: 0 });
  await client.addLogin('Nova', 'pw');

  const connectedAccounts: Account[] = [];
  const reconnectedAccounts: Account[] = [];
  client.onAccountConnected((account) => connectedAccounts.push(account));
  client.onAccountReconnected((account) => reconnectedAccounts.push(account));

  const connectP = client.connect('Nova');
  await Promise.resolve();
  autoServe(requireValue(sockets[0]), 'Nova');
  const firstAccount = await connectP;
  expect(connectedAccounts).toEqual([firstAccount]);

  requireValue(sockets[0]).close(1006, 'abnormal');
  while (sockets.length < 2) await new Promise((r) => setTimeout(r, 2));
  autoServe(requireValue(sockets[1]), 'Nova');

  while (reconnectedAccounts.length < 1) await new Promise((r) => setTimeout(r, 2));
  expect(reconnectedAccounts[0]).toBe(firstAccount);
  // onAccountConnected does NOT fire again — no new instance appeared.
  expect(connectedAccounts).toEqual([firstAccount]);
  expect(client.account('Nova')).toBe(firstAccount);
}, 5000);

test('a socket dropping mid-reconnect does not spawn a parallel reconnect chain', async () => {
  // Regression: handleAccountDisconnected must not enqueue a second reconnect
  // chain when the reconnect socket itself drops again before completing —
  // that drop should surface as a retry inside the one already-running
  // withConnectRetry loop, not spawn a duplicate one racing it.
  const { factory, sockets } = mockFactory();
  const client = new SpacemoltClient({
    webSocketFactory: factory,
    connectStaggerMs: 0,
    connectRetry: { baseDelayMs: 1, maxDelayMs: 5, maxRetries: 5 },
  });
  await client.addLogin('Nova', 'pw');

  const reconnectedAccounts: Account[] = [];
  client.onAccountReconnected((account) => reconnectedAccounts.push(account));

  const connectP = client.connect('Nova');
  await Promise.resolve();
  autoServe(requireValue(sockets[0]), 'Nova');
  const account = await connectP;

  requireValue(sockets[0]).close(1006, 'abnormal');
  while (sockets.length < 2) await new Promise((r) => setTimeout(r, 2));

  // Let the reconnect socket's own async "open" fire, then drop it before
  // ever serving a welcome frame — a second disconnect before auth
  // completes. This must be absorbed as a retry within the reconnect
  // attempt already running, not spawn a second, parallel one.
  await new Promise((r) => setTimeout(r, 5));
  requireValue(sockets[1]).close(1006, 'abnormal');

  // The retry (from the one reconnect chain already running) creates a
  // third socket after its backoff delay — serve it properly.
  while (sockets.length < 3) await new Promise((r) => setTimeout(r, 2));
  autoServe(requireValue(sockets[2]), 'Nova');

  while (reconnectedAccounts.length < 1) await new Promise((r) => setTimeout(r, 2));
  // Give a (buggy) duplicate chain time to also run its course before
  // asserting there wasn't one.
  await new Promise((r) => setTimeout(r, 30));
  expect(reconnectedAccounts).toEqual([account]);
  expect(sockets.length).toBe(3);
  expect(client.account('Nova')).toBe(account);
}, 5000);

test('onAccountDisconnected fires on session_replaced and does not attempt reconnection', async () => {
  const { factory, sockets } = mockFactory();
  const client = new SpacemoltClient({ webSocketFactory: factory, connectStaggerMs: 0 });
  await client.addLogin('Nova', 'pw');

  const disconnects: Array<{ id: string; code: number | undefined }> = [];
  client.onAccountDisconnected((id, err) => disconnects.push({ id, code: err.code }));

  const connectP = client.connect('Nova');
  await Promise.resolve();
  autoServe(requireValue(sockets[0]), 'Nova');
  await connectP;

  requireValue(sockets[0]).close(4001, 'session_replaced');
  while (disconnects.length < 1) await new Promise((r) => setTimeout(r, 2));
  expect(disconnects).toEqual([{ id: 'Nova', code: 4001 }]);

  // give any (incorrect) reconnect attempt a chance to create a socket
  await new Promise((r) => setTimeout(r, 20));
  expect(sockets.length).toBe(1);
  expect(client.account('Nova')).toBeUndefined();
}, 5000);

test('a close during market restore retries the connection, but a refused station drops only that book', async () => {
  const sockets: MockSocket[] = [];
  const client = new SpacemoltClient({
    seedState: false,
    connectStaggerMs: 0,
    connectRetry: { maxRetries: 1, baseDelayMs: 1 },
    webSocketFactory: (url) => {
      const socket = new MockSocket(url);
      sockets.push(socket);
      queueMicrotask(() => socket.serverSend({ type: 'welcome', payload: welcomePayload() }));
      socket.onClientSend = ({ action, payload, request_id }, s) => {
        if (action === 'login') {
          s.serverSend({ type: 'logged_in', request_id, payload: {} });
        } else if (s === sockets[1]) {
          s.close(1006, 'lost during resubscribe');
        } else if (s === sockets[2] && payload?.base_id === 'mars') {
          s.serverSend({ type: 'error', request_id, payload: { code: 'no_market', message: 'No market' } });
        } else {
          const structuredContent = { base_id: payload?.base_id, items: [] };
          s.serverSend({ type: 'result', request_id, payload: { result: 'ok', structuredContent } });
        }
      };
      return socket;
    },
  });
  await client.addLogin('Nova', 'pw');
  const account = await client.connect('Nova');
  await account.subscribeMarket('mars');
  await account.subscribeMarket('venus');
  const restored = new Promise<Account>((resolve) => client.onAccountReconnected(resolve));
  requireValue(sockets[0]).close(1006, 'restart');
  expect(await restored).toBe(account);
  expect(account.authenticated).toBe(true);
  expect(sockets).toHaveLength(3);
  expect(account.market('mars')).toBeUndefined();
  expect(account.market('venus')).toBeDefined();
  expect(sockets[2]?.sent.map((frame) => frame.payload?.base_id)).toEqual([undefined, 'mars', 'venus']);
  client.closeAll();
});

test('a reconnect restores the battle feed with its categories and drops battles that ended meanwhile', async () => {
  const sockets: MockSocket[] = [];
  const client = new SpacemoltClient({
    seedState: false,
    connectStaggerMs: 0,
    connectRetry: { maxRetries: 1, baseDelayMs: 1 },
    webSocketFactory: (url) => {
      const socket = new MockSocket(url);
      sockets.push(socket);
      queueMicrotask(() => socket.serverSend({ type: 'welcome', payload: welcomePayload() }));
      socket.onClientSend = ({ action, request_id }, s) => {
        if (action === 'login') {
          s.serverSend({ type: 'logged_in', request_id, payload: {} });
        } else if (s === sockets[1]) {
          s.close(1006, 'lost during resubscribe');
        } else if (s === sockets[3]) {
          s.serverSend({ type: 'error', request_id, payload: { code: 'refused', message: 'No' } });
        } else {
          const active = [{ battle_id: s === sockets[0] ? 'before' : 'after' }];
          s.serverSend({ type: 'result', request_id, payload: { result: 'ok', structuredContent: { active } } });
        }
      };
      return socket;
    },
  });
  await client.addLogin('Nova', 'pw');
  const account = await client.connect('Nova');
  await account.subscribeBattles(['arena']);

  // The first new socket closes during the restore, so the next one restores it.
  let restored = new Promise<Account>((resolve) => client.onAccountReconnected(resolve));
  requireValue(sockets[0]).close(1006, 'restart');
  await restored;
  expect(sockets).toHaveLength(3);
  expect(sockets[2]?.sent.at(-1)?.payload).toEqual({ categories: ['arena'] });
  expect(account.battles()?.map((battle) => battle.battle_id)).toEqual(['after']);

  // A refused feed must not look active.
  // A real close is a task of its own, so let the first reconnect settle.
  await new Promise((r) => setTimeout(r, 0));
  restored = new Promise<Account>((resolve) => client.onAccountReconnected(resolve));
  requireValue(sockets[2]).close(1006, 'restart');
  await restored;
  expect(account.authenticated).toBe(true);
  expect(account.battlesSubscribed).toBe(false);
  client.closeAll();
});

test('a market subscription active before a disconnect is restored on the reconnected account', async () => {
  const { factory, sockets } = mockFactory();
  const client = new SpacemoltClient({ webSocketFactory: factory, connectStaggerMs: 0 });
  await client.addLogin('Nova', 'pw');

  const connectP = client.connect('Nova');
  await Promise.resolve();
  autoServe(requireValue(sockets[0]), 'Nova');
  const account = await connectP;

  requireValue(sockets[0]).onClientSend = (frame, s) => {
    if (frame.action === 'subscribe_market') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: { result: 'ok', structuredContent: { base_id: 'station-1', tick: 1, items: [] } },
      });
    }
  };
  await account.subscribeMarket();
  expect(account.marketSubscribed).toBe(true);

  requireValue(sockets[0]).close(1006, 'abnormal');
  while (sockets.length < 2) await new Promise((r) => setTimeout(r, 2));
  const newSocket = requireValue(sockets[1]);
  newSocket.serverSend({ type: 'welcome', payload: welcomePayload() });
  newSocket.onClientSend = (frame, s) => {
    if (frame.action === 'login') {
      s.serverSend({ type: 'logged_in', request_id: frame.request_id, payload: { player: { username: 'Nova' } } });
    } else if (frame.action === 'get_status') {
      // authenticate()'s post-login state seed — must be answered or it hangs
      // on its own queryTimeoutMs (15s default), well past this test's limit.
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: {
          result: 'ok',
          structuredContent: gameState({ player: player({ id: 'plr_Nova', username: 'Nova' }) }),
        },
      });
    } else if (frame.action === 'subscribe_market') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: {
          result: 'ok',
          structuredContent: {
            base_id: 'station-1',
            tick: 2,
            items: [{ item_id: 'reconnect_marker', price: 1, quantity: 1 }],
          },
        },
      });
    }
  };

  // Poll the actually-observable effect of the resubscribe (a book seeded
  // with the reconnect response's distinct item) rather than a proxy flag —
  // the frame being sent and the correlator settling the resulting promise
  // happen a microtask apart, so a flag set synchronously inside
  // onClientSend can flip true before subscribeMarket()'s own continuation
  // (the cache seed) has run. seed() always resets tick to 0 for a fresh
  // subscribe (see MarketCache.seed), so the item list — not tick — is what
  // distinguishes the pre-disconnect subscribe from the post-reconnect one.
  while (!account.market('station-1')?.items.has('reconnect_marker')) {
    await new Promise((r) => setTimeout(r, 2));
  }
  // reconnect is in place — client.account() still returns the SAME instance
  expect(client.account('Nova')).toBe(account);
}, 5000);

test('a throwing onAccountConnected listener does not kill the connection it reports', async () => {
  // The notification is a report, not a step of the connect. A consumer whose
  // listener throws (e.g. its own indexing blew up) must not have its healthy,
  // authenticated account closed, dropped, and retried underneath it.
  const { factory, sockets } = mockFactory();
  const client = new SpacemoltClient({
    webSocketFactory: factory,
    connectStaggerMs: 0,
    connectRetry: { baseDelayMs: 1, maxDelayMs: 5, maxRetries: 2 },
  });
  await client.addLogin('Nova', 'pw');
  client.onAccountConnected(() => {
    throw new Error('consumer listener blew up');
  });

  const connectP = client.connect('Nova');
  await Promise.resolve();
  autoServe(requireValue(sockets[0]), 'Nova');
  const account = await connectP;

  expect(account.authenticated).toBe(true);
  expect(client.account('Nova')).toBe(account);
  expect(sockets.length).toBe(1); // no retry was triggered
}, 5000);

test('a throwing onAccountReconnected listener does not drop the account it reports', async () => {
  // Same rule on the reconnect path: the listener runs after the reconnect
  // already succeeded, so a throw from it must not be read as a failed
  // reconnect and discard a live connection.
  const { factory, sockets } = mockFactory();
  const client = new SpacemoltClient({
    webSocketFactory: factory,
    connectStaggerMs: 0,
    connectRetry: { baseDelayMs: 1, maxDelayMs: 5, maxRetries: 2 },
  });
  await client.addLogin('Nova', 'pw');

  const connectP = client.connect('Nova');
  await Promise.resolve();
  autoServe(requireValue(sockets[0]), 'Nova');
  const account = await connectP;

  const disconnects: string[] = [];
  client.onAccountDisconnected((id) => disconnects.push(id));
  client.onAccountReconnected(() => {
    throw new Error('consumer listener blew up');
  });

  requireValue(sockets[0]).close(1006, 'abnormal');
  while (sockets.length < 2) await new Promise((r) => setTimeout(r, 2));
  autoServe(requireValue(sockets[1]), 'Nova');
  while (!account.authenticated) await new Promise((r) => setTimeout(r, 2));
  await new Promise((r) => setTimeout(r, 30));

  expect(disconnects).toEqual([]);
  expect(client.account('Nova')).toBe(account);
}, 5000);

test('closeAll during a pending reconnect leaves the account closed', async () => {
  const sockets: MockSocket[] = [];
  const factory = (url: string) => {
    const s = new MockSocket(url);
    sockets.push(s);
    if (sockets.length > 1) queueMicrotask(() => autoServe(s, 'Nova'));
    return s;
  };
  const client = new SpacemoltClient({ webSocketFactory: factory, connectStaggerMs: 0 });
  await client.addLogin('Nova', 'pw');
  const connectP = client.connect('Nova');
  await Promise.resolve();
  autoServe(requireValue(sockets[0]), 'Nova');
  const account = await connectP;

  requireValue(sockets[0]).close(1006, 'abnormal'); // queues a reconnect
  client.closeAll(); // the user shuts down before it runs
  await new Promise((r) => setTimeout(r, 50));

  // A closed account must not log back in behind the caller's back: the
  // zombie session would replace any later connect() for the same player.
  expect(account.authenticated).toBe(false);
});

test('a per_ip rate limit on one account holds every managed account until retry_after', async () => {
  const { factory, sockets } = mockFactory();
  const client = new SpacemoltClient({ webSocketFactory: factory, connectStaggerMs: 0, maxRateLimitRetries: 0 });
  await client.addLogin('Nova', 'pw');
  await client.addLogin('Rex', 'pw');
  const allP = client.connectAll();
  for (const [i, name] of ['Nova', 'Rex'].entries()) {
    while (sockets.length <= i) await new Promise((r) => setTimeout(r, 1));
    autoServe(requireValue(sockets[i]), name);
  }
  await allP;
  const [nova, rex] = [requireValue(sockets[0]), requireValue(sockets[1])];

  nova.onClientSend = (frame, s) =>
    s.serverSend({
      type: 'error',
      request_id: frame.request_id,
      payload: {
        code: 'rate_limited',
        message: 'Rate limit reached. Retry in 1 seconds.',
        details: { limit: 'game_query', scope: 'per_ip', retry_after: 1 },
      },
    });
  let rexSentAt: number | undefined;
  rex.onClientSend = (frame, s) => {
    rexSentAt = Date.now();
    s.serverSend({ type: 'result', request_id: frame.request_id, payload: { result: 'ok', structuredContent: {} } });
  };

  const start = Date.now();
  await expect(requireValue(client.account('Nova')).query('spacemolt', 'get_status')).rejects.toMatchObject({
    code: 'rate_limited',
  });
  await requireValue(client.account('Rex')).query('spacemolt', 'get_status');
  expect(requireValue(rexSentAt) - start).toBeGreaterThanOrEqual(900);
}, 6000);
