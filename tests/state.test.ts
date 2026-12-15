import { expect, test } from 'bun:test';
import { Account } from '../src/account.ts';
import { StateCache } from '../src/state/cache.ts';
import type { V2GameState } from '../src/generated/openapi/types.gen.ts';
import type { StateSection, WelcomeFrame } from '../src/protocol.ts';
import { mockFactory, type MockSocket } from './mock-socket.ts';
import { requireValue } from './require-value.ts';
import { cargoItem, gameState, location, nearbyPlayer, player, queue, resource, ship, skill } from './fixtures.ts';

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

const SNAPSHOT: V2GameState = gameState({
  player: player({ username: 'Nova', credits: 5000 }),
  ship: ship({ class_id: 'shuttle', fuel: 100 }),
  location: location({
    system_id: 'sol',
    system_name: 'Sol',
    poi_id: 'earth_station',
    poi_name: 'Earth Station',
    connections: ['alpha_centauri'],
    security_status: 'core',
    nearby_players: [nearbyPlayer({ player_id: 'old_neighbor', username: 'Old Neighbor' })],
    resources: [resource({ item_id: 'iron_ore', remaining: 100 })],
  }),
  cargo: [cargoItem({ item_id: 'iron_ore', quantity: 10 })],
  skills: { mining: skill({ name: 'Mining', level: 3 }) },
  queue: queue(),
});

// --- StateCache unit tests ---

test('seed populates sections and reports them changed', () => {
  const cache = new StateCache();
  const changed = cache.seed(SNAPSHOT);
  expect(cache.player?.username).toBe('Nova');
  expect(cache.credits).toBe(5000);
  expect(cache.location?.system_id).toBe('sol');
  expect(changed.sort()).toEqual(
    (['cargo', 'location', 'player', 'queue', 'ship', 'skills'] satisfies StateSection[]).sort(),
  );
});

test('re-seeding an equal snapshot reports no change and keeps section objects', () => {
  const cache = new StateCache();
  cache.seed(SNAPSHOT);
  const before = cache.ship;
  expect(cache.seed(structuredClone(SNAPSHOT))).toEqual([]);
  expect(cache.ship).toBe(before);
  const changed = cache.seed({ ...structuredClone(SNAPSHOT), ship: ship({ class_id: 'shuttle', fuel: 90 }) });
  expect(changed).toEqual(['ship']);
  expect(cache.ship?.fuel).toBe(90);
});

test('applyDelta replaces present sections and leaves absent ones untouched', () => {
  const cache = new StateCache();
  cache.seed(SNAPSHOT);
  const changed = cache.applyDelta({
    ship: ship({ fuel: 60 }),
    cargo: [cargoItem({ quantity: 150 })],
    queue: queue({ has_pending: true }),
  });
  expect(changed.sort()).toEqual((['cargo', 'queue', 'ship'] satisfies StateSection[]).sort());
  expect(cache.ship?.fuel).toBe(60);
  expect(cache.cargo?.[0]?.quantity).toBe(150);
  expect(cache.hasPendingAction).toBe(true);
  // untouched sections survive
  expect(cache.player?.username).toBe('Nova');
  expect(cache.location?.system_id).toBe('sol');
});

// --- Account integration ---

async function seededAccount(): Promise<{ account: Account; socket: MockSocket }> {
  const { factory, sockets } = mockFactory();
  const account = new Account({ url: 'ws://m/ws/v2', webSocketFactory: factory }); // seedState defaults true
  const connectP = account.connect();
  const socket = requireValue(sockets[0], 'expected socket to be created synchronously');
  socket.serverSend({ type: 'welcome', payload: welcomePayload() });
  await connectP;
  socket.onClientSend = (frame, s) => {
    if (frame.action === 'login') {
      s.serverSend({ type: 'logged_in', request_id: frame.request_id, payload: { player: { username: 'Nova' } } });
    } else if (frame.action === 'get_status') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: { result: 'ok', structuredContent: SNAPSHOT },
      });
    }
  };
  await account.login({ username: 'Nova', password: 'pw' });
  return { account, socket };
}

test('login auto-seeds the cache via get_status', async () => {
  const { account, socket } = await seededAccount();
  expect(account.player?.username).toBe('Nova');
  expect(account.credits).toBe(5000);
  expect(account.location?.system_id).toBe('sol');
  // get_status was issued as part of login
  expect(socket.sent.some((f) => f.action === 'get_status')).toBe(true);
});

test('a dropped connection stops serving the state cached on that connection', async () => {
  const { account, socket } = await seededAccount();
  expect(account.currentTick).toBe(1);
  const changes: StateSection[][] = [];
  account.onStateChange((sections) => changes.push(sections));

  socket.close(1006, 'abnormal');

  expect(account.authenticated).toBe(false);
  expect(account.credits).toBeUndefined();
  expect(account.ship).toBeUndefined();
  expect(account.player).toBeUndefined();
  expect(account.location).toBeUndefined();
  expect(account.cargo).toBeUndefined();
  expect(account.skills).toBeUndefined();
  expect(account.state).toEqual({});
  expect(account.currentTick).toBe(0);
  expect(changes).toEqual([]);

  socket.serverSend({
    type: 'action_result',
    payload: { command: 'mine', tick: 50, result: { ship: ship({ fuel: 1 }), player: player({ credits: 1 }) } },
  });
  expect(account.ship).toBeUndefined();
  expect(account.credits).toBeUndefined();
  expect(account.currentTick).toBe(0);
});

test('a deliberate close keeps the last cached state', async () => {
  const { account } = await seededAccount();
  account.close();
  expect(account.credits).toBe(5000);
  expect(account.ship?.fuel).toBe(100);
  expect(account.currentTick).toBe(1);
});

test('a get_status response from a connection that drops before it is applied does not refill the cache', async () => {
  const { account, socket } = await seededAccount();
  socket.onClientSend = (frame, s) => {
    if (frame.action !== 'get_status') return;
    s.serverSend({
      type: 'result',
      request_id: frame.request_id,
      payload: { result: 'ok', structuredContent: { ...SNAPSHOT, player: player({ credits: 1 }) } },
    });
    s.close(1006, 'abnormal');
  };

  const refreshed = await account.refresh();
  expect(account.credits).toBeUndefined();
  expect(account.ship).toBeUndefined();
  expect(refreshed.player).toBeUndefined();
});

test('reconnect keeps a newer delta and fills the rest from the new snapshot', async () => {
  const { factory, sockets } = mockFactory();
  const account = new Account({
    url: 'ws://m/ws/v2',
    webSocketFactory: factory,
    credentials: () => ({ kind: 'login', username: 'Nova', password: 'pw' }),
  });
  const connectP = account.connect();
  const socket = requireValue(sockets[0], 'expected socket to be created synchronously');
  socket.serverSend({ type: 'welcome', payload: { ...welcomePayload(), current_tick: 100 } });
  await connectP;
  socket.onClientSend = (frame, s) => {
    if (frame.action === 'login') {
      s.serverSend({ type: 'logged_in', request_id: frame.request_id, payload: { player: { username: 'Nova' } } });
    } else if (frame.action === 'get_status') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: { result: 'ok', structuredContent: SNAPSHOT },
      });
    }
  };
  await account.login({ username: 'Nova', password: 'pw' });
  expect(account.credits).toBe(5000);
  expect(account.currentTick).toBe(100);

  socket.close(1006, 'abnormal');
  expect(account.credits).toBeUndefined();
  expect(account.currentTick).toBe(0);

  const reconnectP = account.reconnectOnce();
  const next = requireValue(sockets[1], 'expected the reconnect socket');
  next.onClientSend = (frame, s) => {
    if (frame.action === 'login') {
      s.serverSend({ type: 'logged_in', request_id: frame.request_id, payload: { player: { username: 'Nova' } } });
    } else if (frame.action === 'get_status') {
      s.serverSend({
        type: 'action_result',
        payload: { command: 'mine', tick: 4, result: { ship: ship({ fuel: 7 }) } },
      });
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: {
          result: 'ok',
          structuredContent: { ...SNAPSHOT, player: player({ credits: 9 }), ship: ship({ fuel: 1 }) },
        },
      });
    }
  };
  next.serverSend({ type: 'welcome', payload: { ...welcomePayload(), current_tick: 3 } });
  await reconnectP;

  expect(account.ship?.fuel).toBe(7);
  expect(account.credits).toBe(9);
  expect(account.location?.system_id).toBe('sol');
  expect(account.currentTick).toBe(4);
});

test('an arrived push racing the reseed ends at the arrival POI', async () => {
  const { factory, sockets } = mockFactory();
  const account = new Account({
    url: 'ws://m/ws/v2',
    webSocketFactory: factory,
    credentials: () => ({ kind: 'login', username: 'Nova', password: 'pw' }),
  });
  const connectP = account.connect();
  const socket = requireValue(sockets[0], 'expected socket to be created synchronously');
  socket.serverSend({ type: 'welcome', payload: { ...welcomePayload(), current_tick: 100 } });
  await connectP;
  socket.onClientSend = (frame, s) => {
    if (frame.action === 'login') {
      s.serverSend({ type: 'logged_in', request_id: frame.request_id, payload: { player: { username: 'Nova' } } });
    } else if (frame.action === 'get_status') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: { result: 'ok', structuredContent: SNAPSHOT },
      });
    }
  };
  await account.login({ username: 'Nova', password: 'pw' });

  socket.close(1006, 'abnormal');

  const reconnectP = account.reconnectOnce();
  const next = requireValue(sockets[1], 'expected the reconnect socket');
  let reseedId: string | undefined;
  let reconcileId: string | undefined;
  next.onClientSend = (frame, s) => {
    if (frame.action === 'login') {
      s.serverSend({ type: 'logged_in', request_id: frame.request_id, payload: { player: { username: 'Nova' } } });
      return;
    }
    if (frame.action !== 'get_status') return;
    if (reseedId === undefined) {
      reseedId = frame.request_id;
      s.serverSend({
        type: 'ok',
        payload: { action: 'arrived', poi: 'Sol Asteroid Belt', poi_id: 'sol_belt' },
      });
      s.serverSend({
        type: 'result',
        request_id: reseedId,
        payload: { result: 'ok', structuredContent: SNAPSHOT },
      });
      return;
    }
    reconcileId = frame.request_id;
  };
  next.serverSend({ type: 'welcome', payload: { ...welcomePayload(), current_tick: 3 } });
  await reconnectP;
  next.serverSend({
    type: 'result',
    request_id: requireValue(reconcileId, 'expected the reconcile get_status'),
    payload: {
      result: 'ok',
      structuredContent: {
        ...SNAPSHOT,
        location: { ...SNAPSHOT.location, poi_id: 'sol_belt' },
      },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(account.location?.poi_id).toBe('sol_belt');
});

test('a travel push racing the reseed ends in transit', async () => {
  const { factory, sockets } = mockFactory();
  const account = new Account({
    url: 'ws://m/ws/v2',
    webSocketFactory: factory,
    credentials: () => ({ kind: 'login', username: 'Nova', password: 'pw' }),
  });
  const connectP = account.connect();
  const socket = requireValue(sockets[0], 'expected socket to be created synchronously');
  socket.serverSend({ type: 'welcome', payload: { ...welcomePayload(), current_tick: 100 } });
  await connectP;
  socket.onClientSend = (frame, s) => {
    if (frame.action === 'login') {
      s.serverSend({ type: 'logged_in', request_id: frame.request_id, payload: { player: { username: 'Nova' } } });
    } else if (frame.action === 'get_status') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: { result: 'ok', structuredContent: SNAPSHOT },
      });
    }
  };
  await account.login({ username: 'Nova', password: 'pw' });

  socket.close(1006, 'abnormal');

  const reconnectP = account.reconnectOnce();
  const next = requireValue(sockets[1], 'expected the reconnect socket');
  let reseedId: string | undefined;
  let reconcileId: string | undefined;
  next.onClientSend = (frame, s) => {
    if (frame.action === 'login') {
      s.serverSend({ type: 'logged_in', request_id: frame.request_id, payload: { player: { username: 'Nova' } } });
      return;
    }
    if (frame.action !== 'get_status') return;
    if (reseedId === undefined) {
      reseedId = frame.request_id;
      s.serverSend({
        type: 'ok',
        payload: { action: 'travel', destination: 'earth_orbital_yard', arrival_tick: 42 },
      });
      s.serverSend({
        type: 'result',
        request_id: reseedId,
        payload: { result: 'ok', structuredContent: SNAPSHOT },
      });
      return;
    }
    reconcileId = frame.request_id;
  };
  next.serverSend({ type: 'welcome', payload: { ...welcomePayload(), current_tick: 3 } });
  await reconnectP;
  next.serverSend({
    type: 'result',
    request_id: requireValue(reconcileId, 'expected the reconcile get_status'),
    payload: {
      result: 'ok',
      structuredContent: {
        ...SNAPSHOT,
        location: { ...SNAPSHOT.location, in_transit: true },
      },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(account.location?.in_transit).toBe(true);
  expect(next.sent.filter((frame) => frame.action === 'get_status')).toHaveLength(2);
});

test('refresh rejects a get_status response without structured content', async () => {
  const { factory, sockets } = mockFactory();
  const account = new Account({ url: 'ws://m/ws/v2', webSocketFactory: factory, seedState: false });
  const connectP = account.connect();
  const socket = sockets[0];
  if (!socket) throw new Error('expected socket to be created synchronously');
  socket.serverSend({ type: 'welcome', payload: welcomePayload() });
  await connectP;
  socket.onClientSend = (frame, server) => {
    server.serverSend({ type: 'result', request_id: frame.request_id, payload: { result: 'missing' } });
  };

  await expect(account.refresh()).rejects.toMatchObject({ code: 'invalid_response' });
});

test('action_result deltas update the cache and fire onStateChange', async () => {
  const { account, socket } = await seededAccount();
  const changes: StateSection[][] = [];
  account.onStateChange((c) => changes.push(c));
  socket.onClientSend = (frame, s) => {
    if (frame.action === 'mine') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: { result: 'pending', structuredContent: { pending: true, command: 'mine', message: 'q' } },
      });
      s.serverSend({
        type: 'action_result',
        request_id: frame.request_id,
        payload: {
          command: 'mine',
          tick: 1523,
          result: { cargo: [{ item_id: 'iron_ore', quantity: 160 }], queue: { has_pending: false } },
        },
      });
    }
  };
  await account.mutate('spacemolt', 'mine');
  expect(account.cargo?.[0]?.quantity).toBe(160);
  expect(account.player?.username).toBe('Nova'); // untouched section preserved
  expect(changes.at(-1)?.sort()).toEqual(['cargo', 'queue'] satisfies StateSection[]);
});

test('fleet follower movement pushes keep the local location cache current', async () => {
  const { account, socket } = await seededAccount();
  socket.onClientSend = (frame, s) => {
    if (frame.action === 'get_status') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: {
          result: 'ok',
          structuredContent: {
            ...SNAPSHOT,
            ship: { ...SNAPSHOT.ship, fuel: 90 },
            location: { system_id: 'markeb', system_name: 'Markeb', poi_id: 'markeb_quantum_eddy' },
            skills: { ...SNAPSHOT.skills, navigation: { level: 1, xp: 3 } },
          },
        },
      });
    }
  };

  // Fleet followers do not issue the jump mutation themselves, so the server
  // sends unsolicited fleet_jump and plain jump-arrival frames instead of an
  // action_result delta tied to this account.
  socket.serverSend({
    type: 'ok',
    payload: {
      action: 'fleet_jump',
      destination: 'markeb',
      arrival_tick: 10,
      message: 'Your fleet is jumping.',
    },
  });
  socket.serverSend({
    type: 'ok',
    payload: {
      action: 'jumped',
      system: 'Markeb',
      system_id: 'markeb',
      from_system: 'Sol',
      navigation_xp: 3,
      poi: 'markeb_quantum_eddy',
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(account.location?.system_id).toBe('markeb');
  expect(account.location?.poi_id).toBe('markeb_quantum_eddy');
  // The reconcile snapshot omits these entirely, proving seed() replaces the
  // section wholesale rather than merging into the patched one.
  expect(account.location?.docked_at).toBeUndefined();
  expect(account.location?.connections).toBeUndefined();
  expect(account.location?.nearby_players).toBeUndefined();
  expect(account.location?.resources).toBeUndefined();
  expect(account.ship?.fuel).toBe(90);
  expect(account.skills?.navigation?.xp).toBe(3);
});

// A jump crosses systems, so the system-level fields describe the system the
// ship just left. The arrival push carries only system/system_id/from_system
// and XP (apiresponses.JumpResponse) — never connections, empire or security
// status — so they cannot be refreshed from the push and must not be served as
// though they describe the destination. Asserted synchronously, before the
// reconcile lands: that intermediate window is the whole exposure, and the
// post-reconcile assertions below cannot see it.
test('a fleet jump drops system-level location fields it cannot refresh', async () => {
  const { account, socket } = await seededAccount();
  // Dock first so the jump has a docked_at to clear.
  socket.onClientSend = (frame, s) => {
    if (frame.action === 'get_status') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: {
          result: 'ok',
          structuredContent: { ...SNAPSHOT, location: location({ docked_at: 'sol_station' }) },
        },
      });
    }
  };
  socket.serverSend({
    type: 'ok',
    payload: { action: 'fleet_dock', base: 'Sol Station', message: 'Your fleet has docked.' },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(account.location?.docked_at).toBe('sol_station');
  expect(account.location?.connections).toEqual(['alpha_centauri']);

  socket.serverSend({
    type: 'ok',
    payload: { action: 'jumped', system: 'Markeb', system_id: 'markeb', from_system: 'Sol', navigation_xp: 3 },
  });

  expect(account.location?.system_id).toBe('markeb');
  // Stale would be worse than absent here: a consumer picking its next jump off
  // location.connections would get Sol's neighbours labelled as Markeb's.
  expect(account.location?.connections).toBeUndefined();
  expect(account.location?.empire).toBeUndefined();
  expect(account.location?.security_status).toBeUndefined();
  // Arriving anywhere means no longer docked; the server reports that as null.
  expect(account.location?.docked_at).toBeNull();
});

// Travel stays inside one system, so the system-level fields remain true and
// are deliberately kept — only the POI-scoped data is invalidated.
test('an intra-system arrival keeps the system-level location fields', async () => {
  const { account, socket } = await seededAccount();
  socket.serverSend({
    type: 'ok',
    payload: { action: 'arrived', poi: 'Sol Asteroid Belt', poi_id: 'sol_belt' },
  });

  expect(account.location?.poi_id).toBe('sol_belt');
  expect(account.location?.system_id).toBe('sol');
  expect(account.location?.connections).toEqual(['alpha_centauri']);
  expect(account.location?.security_status).toBe('core');
  // POI-scoped data describes the POI just left.
  expect(account.location?.resources).toBeUndefined();
  expect(account.location?.nearby_players).toBeUndefined();
});

test('fleet follower travel pushes update transit and arrival location', async () => {
  const { account, socket } = await seededAccount();
  let atDestination = false;
  socket.onClientSend = (frame, s) => {
    if (frame.action === 'get_status') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: {
          result: 'ok',
          structuredContent: {
            ...SNAPSHOT,
            ship: { ...SNAPSHOT.ship, fuel: 98 },
            location: atDestination
              ? {
                  system_id: 'sol',
                  system_name: 'Sol',
                  poi_id: 'sol_belt',
                  poi_name: 'Sol Asteroid Belt',
                  connections: ['alpha_centauri'],
                  security_status: 'core',
                  in_transit: false,
                }
              : { ...SNAPSHOT.location, in_transit: true, transit_type: 'travel' },
          },
        },
      });
    }
  };

  socket.serverSend({
    type: 'ok',
    payload: {
      action: 'fleet_travel',
      destination: 'sol_belt',
      arrival_tick: 8,
      message: 'Your fleet is traveling.',
    },
  });
  expect(account.location?.in_transit).toBe(true);
  expect(account.location?.transit_type).toBe('travel');
  expect(account.location?.transit_dest_poi_id).toBe('sol_belt');

  atDestination = true;
  socket.serverSend({
    type: 'ok',
    payload: {
      action: 'arrived',
      poi: 'Sol Asteroid Belt',
      poi_id: 'sol_belt',
      online_players_count: 0,
      online_players_truncated: false,
      online_players: [],
      offline_collapsed: 0,
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(account.location?.system_id).toBe('sol');
  expect(account.location?.poi_id).toBe('sol_belt');
  expect(account.location?.poi_name).toBe('Sol Asteroid Belt');
  expect(account.location?.in_transit).toBe(false);
  expect(account.location?.transit_type).toBeUndefined();
  expect(account.location?.connections).toEqual(['alpha_centauri']);
  expect(account.location?.security_status).toBe('core');
  expect(account.location?.nearby_players).toBeUndefined();
  expect(account.location?.resources).toBeUndefined();
  expect(account.ship?.fuel).toBe(98);
});

test('fleet travel can establish its system when initial state seeding is disabled', async () => {
  const { factory, sockets } = mockFactory();
  const account = new Account({ url: 'ws://m/ws/v2', webSocketFactory: factory, seedState: false });
  const connectP = account.connect();
  const socket = requireValue(sockets[0], 'expected socket to be created synchronously');
  socket.serverSend({ type: 'welcome', payload: welcomePayload() });
  await connectP;
  socket.onClientSend = (frame, s) => {
    if (frame.action === 'get_status') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: {
          result: 'ok',
          structuredContent: {
            ...SNAPSHOT,
            location: { system_id: 'sol', system_name: 'Sol', poi_id: 'sol_belt', poi_name: 'Sol Asteroid Belt' },
          },
        },
      });
    }
  };

  socket.serverSend({
    type: 'ok',
    payload: {
      action: 'arrived',
      poi: 'Sol Asteroid Belt',
      poi_id: 'sol_belt',
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(account.location?.system_id).toBe('sol');
  expect(account.location?.poi_id).toBe('sol_belt');
});

test('a travel push does not reconcile when initial state seeding is disabled', async () => {
  const { factory, sockets } = mockFactory();
  const account = new Account({ url: 'ws://m/ws/v2', webSocketFactory: factory, seedState: false });
  const connectP = account.connect();
  const socket = requireValue(sockets[0], 'expected socket to be created synchronously');
  socket.serverSend({ type: 'welcome', payload: welcomePayload() });
  await connectP;

  socket.serverSend({
    type: 'ok',
    payload: { action: 'travel', destination: 'earth_orbital_yard', arrival_tick: 42 },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(socket.sent.some((frame) => frame.action === 'get_status')).toBe(false);
  expect(account.location).toBeUndefined();
});

test('malformed fleet movement pushes do not erase a valid location', async () => {
  const { account, socket } = await seededAccount();
  const before = account.location;

  socket.serverSend({ type: 'ok', payload: { action: 'jumped' } });

  expect(account.location).toEqual(before);
  expect(socket.sent.filter((frame) => frame.action === 'get_status')).toHaveLength(1);
});

test('fleet follower dock refreshes the canonical base ID and undock clears it', async () => {
  const { account, socket } = await seededAccount();
  socket.onClientSend = (frame, s) => {
    if (frame.action === 'get_status') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: {
          result: 'ok',
          structuredContent: {
            ...SNAPSHOT,
            location: { ...SNAPSHOT.location, docked_at: 'confederacy_central_command' },
          },
        },
      });
    }
  };

  socket.serverSend({
    type: 'ok',
    payload: { action: 'fleet_dock', base: 'Confederacy Central Command', message: 'Your fleet has docked.' },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(account.location?.docked_at).toBe('confederacy_central_command');

  socket.serverSend({ type: 'ok', payload: { action: 'fleet_undock', message: 'Your fleet has undocked.' } });
  expect(account.location?.docked_at).toBeNull();
});

test('a delayed fleet reconciliation cannot overwrite a newer undock push', async () => {
  const { account, socket } = await seededAccount();
  let dockRequestId: string | undefined;
  socket.onClientSend = (frame) => {
    if (frame.action === 'get_status') dockRequestId = frame.request_id;
  };

  socket.serverSend({
    type: 'ok',
    payload: { action: 'fleet_dock', base: 'Confederacy Central Command', message: 'Your fleet has docked.' },
  });
  socket.serverSend({ type: 'ok', payload: { action: 'fleet_undock', message: 'Your fleet has undocked.' } });
  socket.serverSend({
    type: 'result',
    request_id: dockRequestId,
    payload: {
      result: 'ok',
      structuredContent: {
        ...SNAPSHOT,
        location: { ...SNAPSHOT.location, docked_at: 'confederacy_central_command' },
      },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(account.location?.docked_at).toBeNull();
});

test('a throwing onStateChange listener does not block the mutation it was reporting', async () => {
  // Regression: routeFrame used to call stateListener before correlator.handle
  // for action_result frames. A throwing listener (e.g. a consumer's state
  // projection failing) meant correlator.handle never ran, stranding the
  // awaiting mutate() until its full mutationTimeoutMs — on a connection that
  // never actually closed.
  const { account, socket } = await seededAccount();
  account.onStateChange(() => {
    throw new Error('simulated: downstream projection failed');
  });
  socket.onClientSend = (frame, s) => {
    if (frame.action === 'mine') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: { result: 'pending', structuredContent: { pending: true, command: 'mine', message: 'q' } },
      });
      s.serverSend({
        type: 'action_result',
        request_id: frame.request_id,
        payload: { command: 'mine', tick: 1523, result: { cargo: [cargoItem({ quantity: 160 })] } },
      });
    }
  };
  const result = await account.mutate('spacemolt', 'mine');
  expect(result.delta).toEqual({ cargo: [cargoItem({ quantity: 160 })] });
  // the cache update itself must also have gone through before the throw
  expect(account.cargo?.[0]?.quantity).toBe(160);
});

test('seedState:false skips the get_status seed', async () => {
  const { factory, sockets } = mockFactory();
  const account = new Account({ url: 'ws://m/ws/v2', webSocketFactory: factory, seedState: false });
  const connectP = account.connect();
  const socket = requireValue(sockets[0], 'expected socket to be created synchronously');
  socket.serverSend({ type: 'welcome', payload: welcomePayload() });
  await connectP;
  socket.onClientSend = (frame, s) => {
    if (frame.action === 'login') {
      s.serverSend({ type: 'logged_in', request_id: frame.request_id, payload: { player: { username: 'Nova' } } });
    }
  };
  await account.login({ username: 'Nova', password: 'pw' });
  expect(socket.sent.some((f) => f.action === 'get_status')).toBe(false);
  expect(account.player).toBeUndefined();
});

test('seedState:false loads full state once after an unexpected disconnect', async () => {
  const { factory, sockets } = mockFactory();
  const account = new Account({
    url: 'ws://m/ws/v2',
    webSocketFactory: factory,
    seedState: false,
    credentials: () => ({ kind: 'login', username: 'Nova', password: 'pw' }),
  });
  const connectP = account.connect();
  const socket = requireValue(sockets[0], 'expected socket to be created synchronously');
  socket.serverSend({ type: 'welcome', payload: welcomePayload() });
  await connectP;
  const answerAuth = (frame: { action?: string; request_id?: string }, s: MockSocket, snapshot: V2GameState) => {
    if (frame.action === 'login') {
      s.serverSend({ type: 'logged_in', request_id: frame.request_id, payload: { player: { username: 'Nova' } } });
    } else if (frame.action === 'logout') {
      s.serverSend({ type: 'result', request_id: frame.request_id, payload: { result: 'ok' } });
    } else if (frame.action === 'get_status') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: { result: 'ok', structuredContent: snapshot },
      });
    }
  };
  socket.onClientSend = (frame, s) => answerAuth(frame, s, SNAPSHOT);
  await account.login({ username: 'Nova', password: 'pw' });
  expect(socket.sent.some((f) => f.action === 'get_status')).toBe(false);

  await account.refresh();
  expect(account.credits).toBe(5000);

  const seenCredits: Array<number | undefined> = [];
  account.onStateChange(() => seenCredits.push(account.credits));
  socket.close(1006, 'abnormal');
  expect(account.credits).toBeUndefined();
  expect(seenCredits).toEqual([]);

  const reconnectP = account.reconnectOnce();
  const next = requireValue(sockets[1], 'expected the reconnect socket');
  const reloaded = gameState({
    player: player({ username: 'Nova', credits: 9 }),
    ship: ship({ class_id: 'shuttle', fuel: 40 }),
  });
  next.onClientSend = (frame, s) => answerAuth(frame, s, reloaded);
  next.serverSend({ type: 'welcome', payload: welcomePayload() });
  await reconnectP;

  expect(account.credits).toBe(9);
  expect(account.ship?.fuel).toBe(40);
  expect(next.sent.filter((f) => f.action === 'get_status')).toHaveLength(1);
  expect(seenCredits).toEqual([9]);

  await account.logout();
  await account.login({ username: 'Nova', password: 'pw' });
  expect(next.sent.filter((f) => f.action === 'get_status')).toHaveLength(1);
});

test('seedState:false loads full state on the next sign-in when the reload connection drops', async () => {
  const { factory, sockets } = mockFactory();
  const account = new Account({
    url: 'ws://m/ws/v2',
    webSocketFactory: factory,
    seedState: false,
    credentials: () => ({ kind: 'login', username: 'Nova', password: 'pw' }),
  });
  const connectP = account.connect();
  const socket = requireValue(sockets[0], 'expected socket to be created synchronously');
  socket.serverSend({ type: 'welcome', payload: welcomePayload() });
  await connectP;
  const answerAuth = (frame: { action?: string; request_id?: string }, s: MockSocket, snapshot: V2GameState) => {
    if (frame.action === 'login') {
      s.serverSend({ type: 'logged_in', request_id: frame.request_id, payload: { player: { username: 'Nova' } } });
    } else if (frame.action === 'get_status') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: { result: 'ok', structuredContent: snapshot },
      });
    }
  };
  socket.onClientSend = (frame, s) => answerAuth(frame, s, SNAPSHOT);
  await account.login({ username: 'Nova', password: 'pw' });
  await account.refresh();
  expect(account.credits).toBe(5000);

  socket.close(1006, 'abnormal');

  const droppedP = account.reconnectOnce();
  const dropped = requireValue(sockets[1], 'expected the reconnect socket');
  dropped.onClientSend = (frame, s) => {
    answerAuth(frame, s, { ...SNAPSHOT, player: player({ credits: 1 }) });
    if (frame.action === 'get_status') s.close(1006, 'abnormal');
  };
  dropped.serverSend({ type: 'welcome', payload: welcomePayload() });
  await droppedP;
  expect(account.credits).toBeUndefined();

  const reconnectP = account.reconnectOnce();
  const next = requireValue(sockets[2], 'expected the second reconnect socket');
  next.onClientSend = (frame, s) => answerAuth(frame, s, { ...SNAPSHOT, player: player({ credits: 9 }) });
  next.serverSend({ type: 'welcome', payload: welcomePayload() });
  await reconnectP;

  expect(next.sent.filter((f) => f.action === 'get_status')).toHaveLength(1);
  expect(account.credits).toBe(9);
});

test('seedState:false ends in transit when a travel push races the reload', async () => {
  const { factory, sockets } = mockFactory();
  const account = new Account({
    url: 'ws://m/ws/v2',
    webSocketFactory: factory,
    seedState: false,
    credentials: () => ({ kind: 'login', username: 'Nova', password: 'pw' }),
  });
  const connectP = account.connect();
  const socket = requireValue(sockets[0], 'expected socket to be created synchronously');
  socket.serverSend({ type: 'welcome', payload: welcomePayload() });
  await connectP;
  socket.onClientSend = (frame, s) => {
    if (frame.action === 'login') {
      s.serverSend({ type: 'logged_in', request_id: frame.request_id, payload: { player: { username: 'Nova' } } });
    } else if (frame.action === 'get_status') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: { result: 'ok', structuredContent: SNAPSHOT },
      });
    }
  };
  await account.login({ username: 'Nova', password: 'pw' });
  await account.refresh();

  socket.close(1006, 'abnormal');

  const reconnectP = account.reconnectOnce();
  const next = requireValue(sockets[1], 'expected the reconnect socket');
  const reloaded = { ...SNAPSHOT, player: player({ credits: 9 }) };
  let reloadId: string | undefined;
  let reconcileId: string | undefined;
  next.onClientSend = (frame, s) => {
    if (frame.action === 'login') {
      s.serverSend({ type: 'logged_in', request_id: frame.request_id, payload: { player: { username: 'Nova' } } });
      return;
    }
    if (frame.action !== 'get_status') return;
    if (reloadId === undefined) {
      reloadId = frame.request_id;
      s.serverSend({
        type: 'ok',
        payload: { action: 'travel', destination: 'earth_orbital_yard', arrival_tick: 42 },
      });
      s.serverSend({
        type: 'result',
        request_id: reloadId,
        payload: { result: 'ok', structuredContent: reloaded },
      });
      return;
    }
    reconcileId = frame.request_id;
  };
  next.serverSend({ type: 'welcome', payload: welcomePayload() });
  await reconnectP;
  next.serverSend({
    type: 'result',
    request_id: requireValue(reconcileId, 'expected the reconcile get_status'),
    payload: {
      result: 'ok',
      structuredContent: { ...reloaded, location: { ...SNAPSHOT.location, in_transit: true } },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(account.credits).toBe(9);
  expect(account.location?.in_transit).toBe(true);
  expect(next.sent.filter((frame) => frame.action === 'get_status')).toHaveLength(2);
});

test('multiple onStateChange listeners all fire; unsubscribe removes only its own', async () => {
  const { account, socket } = await seededAccount();
  const first: StateSection[][] = [];
  const second: StateSection[][] = [];
  const unsubscribeFirst = account.onStateChange((c) => first.push(c));
  account.onStateChange((c) => second.push(c));
  socket.onClientSend = (frame, s) => {
    if (frame.action === 'mine') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: { result: 'pending', structuredContent: { pending: true, command: 'mine', message: 'q' } },
      });
      s.serverSend({
        type: 'action_result',
        request_id: frame.request_id,
        payload: { command: 'mine', tick: 10, result: { cargo: [{ item_id: 'iron_ore', quantity: 11 }] } },
      });
    }
  };

  await account.mutate('spacemolt', 'mine');
  expect(first.length).toBe(1);
  expect(second.length).toBe(1);

  unsubscribeFirst();
  await account.mutate('spacemolt', 'mine');
  expect(first.length).toBe(1);
  expect(second.length).toBe(2);
});

test('a throwing listener does not starve later onStateChange listeners', async () => {
  const { account, socket } = await seededAccount();
  const survivor: StateSection[][] = [];
  account.onStateChange(() => {
    throw new Error('boom');
  });
  account.onStateChange((c) => survivor.push(c));
  socket.onClientSend = (frame, s) => {
    if (frame.action === 'mine') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: { result: 'pending', structuredContent: { pending: true, command: 'mine', message: 'q' } },
      });
      s.serverSend({
        type: 'action_result',
        request_id: frame.request_id,
        payload: { command: 'mine', tick: 11, result: { queue: { has_pending: false } } },
      });
    }
  };

  await account.mutate('spacemolt', 'mine');
  expect(survivor.length).toBe(1);
});

test('currentTick tracks the highest tick observed and never regresses', async () => {
  const { account, socket } = await seededAccount();
  expect(account.currentTick).toBe(1); // welcome.current_tick

  socket.onClientSend = (frame, s) => {
    if (frame.action === 'mine') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: { result: 'pending', structuredContent: { pending: true, command: 'mine', message: 'q' } },
      });
      s.serverSend({
        type: 'action_result',
        request_id: frame.request_id,
        payload: { command: 'mine', tick: 1523, result: { queue: { has_pending: false } } },
      });
    }
  };
  await account.mutate('spacemolt', 'mine');
  expect(account.currentTick).toBe(1523);

  // A tick-bearing push advances the clock...
  socket.serverSend({ type: 'crafting_update', payload: { tick: 1600, jobs: [] } });
  expect(account.currentTick).toBe(1600);
  // ...but an older tick never regresses it.
  socket.serverSend({ type: 'crafting_update', payload: { tick: 900, jobs: [] } });
  expect(account.currentTick).toBe(1600);
});

// --- transit start pushes (the reported drift) ---

// A solo pilot's departure is announced by a plain `ok` push, never by a delta:
// the server holds the one action_result back for the arrival so it can settle
// the mutation on the same request_id. Nothing consumed that push, so the cache
// went on reporting the ship parked at the POI it had just left, for the whole
// transit. Automation that asks "am I already at the target?" then skips the
// travel it needed.
test('a solo travel start clears the origin POI and records the transit', async () => {
  const { account, socket } = await seededAccount();
  let statusCalls = 0;
  socket.onClientSend = (frame) => {
    if (frame.action === 'get_status') statusCalls++;
  };

  socket.serverSend({
    type: 'ok',
    payload: { action: 'travel', destination: 'earth_orbital_yard', arrival_tick: 42 },
  });

  expect(account.location?.in_transit).toBe(true);
  expect(account.location?.transit_type).toBe('travel');
  expect(account.location?.transit_arrival_tick).toBe(42);
  expect(account.location?.transit_dest_poi_id).toBe('earth_orbital_yard');
  // The ship is between POIs. Reporting the origin is what sent it to the
  // wrong place; the server spells this as an empty string, so match it.
  expect(account.location?.poi_id).toBe('');
  expect(account.location?.poi_name).toBe('');
  // POI-scoped data describes the POI just left.
  expect(account.location?.nearby_players).toBeUndefined();
  expect(account.location?.resources).toBeUndefined();
  // Still in the same system, so system-level fields stand.
  expect(account.location?.system_id).toBe('sol');
  expect(account.location?.connections).toEqual(['alpha_centauri']);

  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(statusCalls).toBe(0);
});

test('a solo jump start drops the system too', async () => {
  const { account, socket } = await seededAccount();
  let statusCalls = 0;
  socket.onClientSend = (frame) => {
    if (frame.action === 'get_status') statusCalls++;
  };

  socket.serverSend({
    type: 'ok',
    payload: { action: 'jump', destination: 'markeb', arrival_tick: 60, is_wormhole: false },
  });

  expect(account.location?.in_transit).toBe(true);
  expect(account.location?.transit_type).toBe('jump');
  expect(account.location?.transit_dest_system_id).toBe('markeb');
  // A jump leaves normal space entirely — the server reports no system at all.
  expect(account.location?.system_id).toBe('');
  expect(account.location?.poi_id).toBe('');
  expect(account.location?.connections).toBeUndefined();

  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(statusCalls).toBe(0);
});

// The fleet variants carry the same fields, so they patch the same way. They
// used to spend a full get_status on data the push already had.
test('a fleet transit start no longer costs a get_status', async () => {
  const { account, socket } = await seededAccount();
  let statusCalls = 0;
  socket.onClientSend = (frame) => {
    if (frame.action === 'get_status') statusCalls++;
  };

  socket.serverSend({
    type: 'ok',
    payload: {
      action: 'fleet_travel',
      destination: 'earth_orbital_yard',
      arrival_tick: 42,
      message: 'Your fleet is traveling.',
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(account.location?.in_transit).toBe(true);
  expect(account.location?.transit_dest_poi_id).toBe('earth_orbital_yard');
  expect(statusCalls).toBe(0);
});

test('transit-start pushes fill the destination name when the server sends one', async () => {
  const { account, socket } = await seededAccount();
  socket.serverSend({
    type: 'ok',
    payload: {
      action: 'fleet_travel',
      destination: 'earth_orbital_yard',
      destination_name: 'Earth Orbital Yard',
      arrival_tick: 42,
      message: 'Your fleet is traveling.',
    },
  });
  expect(account.location?.transit_dest_poi_name).toBe('Earth Orbital Yard');

  socket.serverSend({
    type: 'ok',
    payload: {
      action: 'jump',
      destination: 'alpha_centauri',
      destination_name: 'Alpha Centauri',
      arrival_tick: 50,
      is_wormhole: false,
    },
  });
  expect(account.location?.transit_dest_system_name).toBe('Alpha Centauri');
});

// A follower's arrival now arrives as an unsolicited action_result. It carries
// no request_id because the follower never made a request — that is not a
// timed-out caller, and the cache must take it without a reconcile.
test('an unsolicited arrival delta seeds the cache without a reconcile', async () => {
  const { account, socket } = await seededAccount();
  let statusCalls = 0;
  socket.onClientSend = (frame) => {
    if (frame.action === 'get_status') statusCalls++;
  };

  socket.serverSend({
    type: 'action_result',
    payload: {
      command: 'travel',
      tick: 42,
      result: {
        ship: ship({ fuel: 88 }),
        location: location({ system_id: 'sol', poi_id: 'earth_orbital_yard', poi_name: 'Orbital Yard' }),
      },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(account.location?.poi_id).toBe('earth_orbital_yard');
  expect(account.ship?.fuel).toBe(88);
  expect(statusCalls).toBe(0);
});

// A server that sends the canonical base ID makes the dock reconcile pointless.
test('a fleet dock carrying base_id skips the reconcile', async () => {
  const { account, socket } = await seededAccount();
  let statusCalls = 0;
  socket.onClientSend = (frame) => {
    if (frame.action === 'get_status') statusCalls++;
  };

  socket.serverSend({
    type: 'ok',
    payload: {
      action: 'fleet_dock',
      base: 'Earth Station',
      base_id: 'earth_station_base',
      message: 'Your fleet has docked.',
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(account.location?.docked_at).toBe('earth_station_base');
  expect(statusCalls).toBe(0);
});

// The server follows a Pathfinder arrival with a full state delta, so the
// arrival push needs no get_status round trip of its own.
test('a pathfinder arrival skips the reconcile', async () => {
  const { account, socket } = await seededAccount();
  let statusCalls = 0;
  socket.onClientSend = (frame) => {
    if (frame.action === 'get_status') statusCalls++;
  };

  socket.serverSend({
    type: 'ok',
    payload: { action: 'pathfinder_arrival', system: 'Alpha Centauri', system_id: 'alpha_centauri' },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(account.location?.system_id).toBe('alpha_centauri');
  expect(statusCalls).toBe(0);
});

// The Mobile Capital jumps daily and drags everyone docked at it into a new
// system. That relocation now arrives as an unsolicited action_result, so the
// library needs no per-action bridge for it: the delta replaces the whole
// location section, including the connections a jump invalidates.
test('a mobile capital transit delta replaces the whole location section', async () => {
  const { account, socket } = await seededAccount();
  let statusCalls = 0;
  socket.onClientSend = (frame) => {
    if (frame.action === 'get_status') statusCalls++;
  };

  socket.serverSend({
    type: 'action_result',
    payload: {
      command: 'mobile_capital_transit',
      tick: 900,
      result: {
        location: location({
          system_id: 'markeb',
          system_name: 'Markeb',
          poi_id: 'mobile_capital',
          poi_name: 'Mobile Capital',
          connections: ['sol'],
        }),
      },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(account.location?.system_id).toBe('markeb');
  // Sol's neighbours must not survive under Markeb's system_id.
  expect(account.location?.connections).toEqual(['sol']);
  expect(statusCalls).toBe(0);
});

test('refresh does not roll the cache back when a newer delta lands before its snapshot', async () => {
  const { account, socket } = await seededAccount();
  // The server takes the get_status snapshot (cargo 10), then a tick executes
  // a queued mine and pushes its delta (cargo 160) before the reply is written.
  socket.onClientSend = (frame, s) => {
    if (frame.action === 'get_status') {
      s.serverSend({
        type: 'action_result',
        request_id: 'r-from-before-reconnect',
        payload: {
          command: 'mine',
          tick: 1523,
          result: { cargo: [cargoItem({ item_id: 'iron_ore', quantity: 160 })] },
        },
      });
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: { result: 'ok', structuredContent: SNAPSHOT },
      });
    }
  };
  await account.refresh();
  expect(account.cargo?.[0]?.quantity).toBe(160);
});

test('gift_received, refueled_by and repaired_by pushes update the cache', async () => {
  const { account, socket } = await seededAccount();
  const changes: StateSection[][] = [];
  account.onStateChange((changed) => changes.push(changed));

  // Credits are an amount added; a gift without credits leaves the balance alone.
  socket.serverSend({ type: 'gift_received', payload: { sender: 'Friend', credits: 250 } });
  socket.serverSend({ type: 'gift_received', payload: { sender: 'Friend', base_id: 'earth_station', items: [] } });
  expect(account.credits).toBe(5250);

  // Fuel and hull are absolute values for the recipient's ship.
  socket.serverSend({
    type: 'refueled_by',
    payload: { source_player_id: 'p2', source_username: 'Friend', fuel: 20, fuel_now: 120, fuel_max: 150 },
  });
  expect(account.ship?.fuel).toBe(120);
  expect(account.ship?.max_fuel).toBe(150);

  socket.serverSend({
    type: 'repaired_by',
    payload: { source_player_id: 'p2', source_username: 'Friend', repaired: 30, hull: 80, max_hull: 90 },
  });
  expect(account.ship?.hull).toBe(80);
  expect(account.ship?.max_hull).toBe(90);

  expect(changes).toEqual([['player'], ['ship'], ['ship']]);
});
