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

test('a ship read during the first refresh still lets it seed cargo for the same ship', async () => {
  const cache = new StateCache();
  const before = cache.beginRead();
  cache.seed({ ship: ship({ fuel: 75 }), credits: 37 }, cache.beginRead(), true);
  cache.seed(SNAPSHOT, before);
  expect(cache.ship?.fuel).toBe(75);
  expect(cache.cargo).toEqual(SNAPSHOT.cargo);
  expect(cache.player?.username).toBe('Nova');
  expect(cache.credits).toBe(37);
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

test('location_update moves the ship and clears the old POI before listeners run', async () => {
  const { account, socket } = await seededAccount();
  socket.serverSend({ type: 'ok', payload: { action: 'fleet_dock', base_id: 'earth_base' } });
  socket.onClientSend = (frame, s) =>
    s.serverSend({
      type: 'result',
      request_id: frame.request_id,
      payload: {
        result: 'ok',
        structuredContent:
          frame.action === 'subscribe_market'
            ? { base_id: 'remote', items: [] }
            : { poi_id: 'earth_station', system_id: 'sol', nearby: [nearbyPlayer()] },
      },
    });
  await account.subscribeObservation();
  await account.subscribeMarket('remote');
  expect(account.marketSubscribed).toBe(true);
  const sent = socket.sent.length;
  const changes: StateSection[][] = [];
  account.onStateChange((sections) => changes.push(sections));
  let observedPoi: string | undefined;
  account.on('location_update', () => {
    observedPoi = account.location?.poi_id;
  });
  socket.serverSend({
    type: 'location_update',
    payload: { system_id: 'sol', poi_id: 'sol_belt', poi_name: 'Sol Belt', message: 'Your ship drifted clear.' },
  });
  expect(observedPoi).toBe('sol_belt');
  expect(account.location?.poi_name).toBe('Sol Belt');
  expect(account.location?.system_name).toBe('Sol');
  expect(account.location?.connections).toEqual(['alpha_centauri']);
  expect(account.location?.docked_at).toBeNull();
  expect(account.location?.nearby_players).toBeUndefined();
  expect(account.location?.resources).toBeUndefined();
  expect(account.observation()).toBeNull();
  expect(account.market('remote')).toBeUndefined();
  expect(changes).toEqual([['location']]);
  expect(socket.sent).toHaveLength(sent);
});

test('location_update clears stale transit and system data only for a valid move', async () => {
  const { account, socket } = await seededAccount();
  socket.serverSend({ type: 'ok', payload: { action: 'travel', destination: 'sol_belt', arrival_tick: 9 } });
  const transit = account.location;
  socket.serverSend({ type: 'location_update', payload: { system_id: 'markeb', poi_id: 'eddy' } });
  expect(account.location).toBe(transit);
  socket.serverSend({
    type: 'location_update',
    payload: { system_id: 'markeb', poi_id: 'eddy', poi_name: 'Quantum Eddy', message: 'Moved.' },
  });
  expect(account.location?.system_id).toBe('markeb');
  expect(account.location?.system_name).toBeUndefined();
  expect(account.location?.connections).toBeUndefined();
  expect(account.location?.security_status).toBeUndefined();
  expect(account.location?.in_transit).toBe(false);
  expect(account.location?.transit_arrival_tick).toBeUndefined();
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

  // Hold the status reply until we inspect the arrival push on its own.
  socket.onClientSend = undefined;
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
  socket.serverSend({
    type: 'result',
    request_id: socket.lastRequestId(),
    payload: {
      result: 'ok',
      structuredContent: { ...SNAPSHOT, location: location({ system_id: 'markeb', connections: ['sol'] }) },
    },
  });
  expect(account.location?.connections).toEqual(['sol']);
});

// Travel stays inside one system, so the system-level fields remain true and
// are deliberately kept — only the POI-scoped data is invalidated.
test('an intra-system arrival keeps the system-level location fields', async () => {
  const { account, socket } = await seededAccount();
  socket.onClientSend = undefined;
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
  socket.serverSend({
    type: 'result',
    request_id: socket.lastRequestId(),
    payload: { result: 'ok', structuredContent: { ...SNAPSHOT, location: location({ poi_id: 'sol_belt' }) } },
  });
  expect(account.location?.nearby_players).toEqual([]);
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

function replyWithState(socket: MockSocket, request_id: string | undefined, structuredContent: V2GameState): void {
  socket.serverSend({ type: 'result', request_id, payload: { result: 'ok', structuredContent } });
}

test('a gift in the same batch as a balance read adds to the returned balance', async () => {
  const { account, socket } = await seededAccount();
  socket.onClientSend = (frame, s) =>
    s.serverSendRaw(
      [
        JSON.stringify({
          type: 'result',
          request_id: frame.request_id,
          payload: { result: 'ok', structuredContent: { ship: ship(), credits: 6000 } },
        }),
        JSON.stringify({ type: 'gift_received', payload: { sender: 'Friend', credits: 250 } }),
      ].join('\n'),
    );
  await account.commands.spacemolt.get_ship();
  expect(account.credits).toBe(6250);
});

test('a malformed status response leaves the cached sections intact', async () => {
  const { account, socket } = await seededAccount();
  socket.onClientSend = (frame, s) => replyWithState(s, frame.request_id, {});
  const result = await account.commands.spacemolt.get_status();
  expect(result.structuredContent).toEqual({});
  await expect(account.refresh()).rejects.toMatchObject({ code: 'invalid_response' });
  expect(account.state).toEqual(SNAPSHOT);
});

test('overlapping reads accept newer values even when the earlier reply lands first', async () => {
  const { account, socket } = await seededAccount();
  socket.onClientSend = undefined;
  const first = account.commands.spacemolt.get_ship(undefined, 'first');
  const second = account.commands.spacemolt.get_cargo('second');
  const reply = (request_id: string, fuel: number) =>
    socket.serverSend({
      type: 'result',
      request_id,
      payload: { result: 'ok', structuredContent: { ship: ship({ fuel }), credits: fuel } },
    });
  reply('first', 90);
  await first;
  reply('second', 89);
  await second;
  expect(account.ship?.fuel).toBe(89);
  expect(account.credits).toBe(89);

  // An unchanged newer reply also fences off a delayed older value.
  const older = account.commands.spacemolt.get_ship(undefined, 'older');
  const newer = account.commands.spacemolt.get_cargo('newer');
  reply('newer', 89);
  await newer;
  reply('older', 90);
  await older;
  expect(account.ship?.fuel).toBe(89);
  expect(account.credits).toBe(89);
});

test('a partial read of a different active ship clears the previous hold', async () => {
  const { account, socket } = await seededAccount();
  socket.onClientSend = (frame, s) => replyWithState(s, frame.request_id, { ship: ship({ id: 'new' }), modules: [] });
  await account.commands.spacemolt.get_ship();
  expect(account.ship?.id).toBe('new');
  expect(account.cargo).toBeUndefined();
});

test('an intervening refuel cannot put cargo from another ship into the current hold', async () => {
  const { account, socket } = await seededAccount();
  socket.onClientSend = (frame, s) => {
    s.serverSend({ type: 'refueled_by', payload: { fuel_now: 120, fuel_max: 150 } });
    replyWithState(s, frame.request_id, { ship: ship({ id: 'other' }), cargo: [] });
  };
  await account.commands.spacemolt.get_cargo();
  expect(account.ship?.fuel).toBe(120);
  expect(account.cargo).toEqual(SNAPSHOT.cargo);
});

test('editing a command result does not mutate the cached ship or cargo', async () => {
  const { account, socket } = await seededAccount();
  socket.onClientSend = (frame, s) =>
    replyWithState(s, frame.request_id, { ship: ship({ fuel: 42 }), cargo: [cargoItem({ quantity: 12 })] });
  const { structuredContent } = await account.commands.spacemolt.get_cargo();
  requireValue(structuredContent?.ship).fuel = 0;
  structuredContent?.cargo?.pop();
  expect(account.ship?.fuel).toBe(42);
  expect(account.cargo?.[0]?.quantity).toBe(12);
});

test('location_update during the first status read keeps the new POI and the snapshot system', async () => {
  const { factory, sockets } = mockFactory();
  const account = new Account({ webSocketFactory: factory, seedState: false });
  const connected = account.connect();
  const socket = requireValue(sockets[0]);
  socket.serverSend({ type: 'welcome', payload: welcomePayload() });
  await connected;
  const changes: StateSection[][] = [];
  account.onStateChange((sections) => changes.push(sections));
  socket.onClientSend = (frame, s) => {
    s.serverSend({
      type: 'location_update',
      payload: { system_id: 'sol', poi_id: 'sol_belt', poi_name: 'Sol Belt', message: 'Moved.' },
    });
    replyWithState(s, frame.request_id, SNAPSHOT);
  };
  const state = await account.refresh();
  expect(state.location?.poi_id).toBe('sol_belt');
  expect(state.location?.poi_name).toBe('Sol Belt');
  expect(state.location?.system_name).toBe('Sol');
  expect(state.location?.connections).toEqual(['alpha_centauri']);
  expect(state.location?.resources).toBeUndefined();
  expect(changes.filter((sections) => sections.includes('location'))).toHaveLength(1);
  expect(socket.sent).toHaveLength(1);
});

test('movement during the first status read prevents a stale location seed', async () => {
  const { factory, sockets } = mockFactory();
  const account = new Account({ webSocketFactory: factory, seedState: false });
  const connected = account.connect();
  const socket = requireValue(sockets[0]);
  socket.serverSend({ type: 'welcome', payload: welcomePayload() });
  await connected;
  socket.onClientSend = (frame, s) => {
    s.serverSend({ type: 'ok', payload: { action: 'fleet_undock' } });
    replyWithState(s, frame.request_id, { ...SNAPSHOT, location: location({ docked_at: 'old' }) });
  };
  await account.refresh();
  expect(account.location?.docked_at).not.toBe('old');
  expect(account.ship?.fuel).toBe(100);
});

test('a legacy dock invalidates a status request before its own reply arrives', async () => {
  const { account, socket } = await seededAccount();
  socket.onClientSend = undefined;
  const older = account.commands.spacemolt.get_status('older');
  socket.serverSend({ type: 'ok', payload: { action: 'fleet_dock', base: 'Earth Station' } });
  const reply = (request_id: string, docked_at: string) =>
    socket.serverSend({
      type: 'result',
      request_id,
      payload: { result: 'ok', structuredContent: { ...SNAPSHOT, location: location({ docked_at }) } },
    });
  reply('older', 'old');
  await older;
  expect(account.location?.docked_at).not.toBe('old');
  reply(requireValue(socket.lastRequestId()), 'earth_station');
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(account.location?.docked_at).toBe('earth_station');
});

test('a refresh preserves the full observation list and an empty resync clears it', async () => {
  const { account, socket } = await seededAccount();
  const poi = { poi_id: 'earth_station', system_id: 'sol', active_scan: false, unknown_signature: false };
  const pirates = Array.from({ length: 25 }, (_, i) => ({
    pirate_id: String(i),
    name: 'Raider',
    tier: 'raider',
    is_boss: false,
    status: 'hostile',
    hull: 80,
    max_hull: 100,
    shield: 5,
    max_shield: 10,
  }));
  socket.onClientSend = (frame, s) => {
    const structuredContent =
      frame.action === 'subscribe_observation'
        ? { ...poi, nearby: [], pirates }
        : {
            ...SNAPSHOT,
            location: location({ nearby_pirates: pirates.slice(0, 20), nearby_pirate_count: 25, docked_at: 'here' }),
          };
    s.serverSend({ type: 'result', request_id: frame.request_id, payload: { result: 'ok', structuredContent } });
  };
  await account.subscribeObservation();
  await account.refresh();
  socket.serverSend({ type: 'observation_update', payload: { ...poi, tick: 6, ship_counts: { earth_station: 3 } } });
  expect(account.location?.docked_at).toBe('here');
  expect(account.location?.nearby_pirates).toHaveLength(25);
  socket.serverSend({ type: 'observation_update', payload: { ...poi, tick: 7, resync: true } });
  expect(account.observation()?.pirates.size).toBe(0);
  expect(account.location?.nearby_pirates).toEqual([]);
});

test('a parked ship lookup by raw ID cannot replace the active ship', async () => {
  const { account, socket } = await seededAccount();
  socket.onClientSend = (frame, s) => replyWithState(s, frame.request_id, { ship: ship({ id: 'parked' }) });
  await account.query('spacemolt', 'get_ship', { SHIP_ID: 'parked' });
  expect(account.ship?.id).toBe('ship_1');
});

test('an equal read keeps the live state view connected to later updates', async () => {
  const { account, socket } = await seededAccount();
  const view = account.state;
  await account.refresh();
  socket.serverSend({ type: 'action_result', payload: { command: 'mine', tick: 2, result: { cargo: [] } } });
  expect(view.cargo).toEqual([]);
});

test('refresh repairs fuel and cargo while an active scan updates nearby players', async () => {
  const { account, socket } = await seededAccount();
  const poi = { poi_id: 'earth_station', system_id: 'sol', active_scan: true, unknown_signature: false };
  socket.onClientSend = (frame, s) => {
    s.serverSend({
      type: 'result',
      request_id: frame.request_id,
      payload: { result: 'ok', structuredContent: { ...poi, nearby: [] } },
    });
  };
  await account.subscribeObservation(true);
  const changes: StateSection[][] = [];
  account.onStateChange((sections) => changes.push(sections));
  socket.onClientSend = (frame, s) => {
    s.serverSend({ type: 'observation_update', payload: { ...poi, tick: 5, nearby_changed: [nearbyPlayer()] } });
    replyWithState(s, frame.request_id, { ...SNAPSHOT, ship: ship({ fuel: 85 }), cargo: [] });
  };
  const state = await account.refresh();
  expect(state.ship?.fuel).toBe(85);
  expect(state.cargo).toEqual([]);
  expect(state.location?.nearby_players).toEqual([nearbyPlayer()]);
  // A scan tick with no change to presence must leave location alone.
  const previousLocation = account.location;
  socket.serverSend({ type: 'observation_update', payload: { ...poi, tick: 6, ship_counts: { earth_station: 3 } } });
  expect(account.location).toBe(previousLocation);
  expect(changes).toEqual([['location'], ['ship', 'cargo']]);
});

test('active ship and cargo reads repair the cache without switching to a parked ship', async () => {
  const { account, socket } = await seededAccount();
  const changes: StateSection[][] = [];
  account.onStateChange((sections) => changes.push(sections));
  socket.onClientSend = (frame, s) => {
    const structuredContent =
      frame.action === 'get_cargo'
        ? { ship: ship({ fuel: 70 }), cargo: [], credits: 0 }
        : { ship: ship({ id: frame.payload?.id ? 'parked' : 'ship_1', fuel: 80 }), modules: [] };
    s.serverSend({ type: 'result', request_id: frame.request_id, payload: { result: 'ok', structuredContent } });
  };
  await account.commands.spacemolt.get_ship();
  expect(account.ship?.fuel).toBe(80);
  expect(account.state.modules).toEqual([]);
  await account.query('spacemolt', 'get_cargo');
  expect(account.ship?.fuel).toBe(70);
  expect(account.cargo).toEqual([]);
  expect(account.credits).toBe(0);
  await account.commands.spacemolt.get_ship({ id: 'parked' });
  expect(account.ship?.id).toBe('ship_1');
  expect(account.ship?.fuel).toBe(70);
  expect(account.location).toEqual(SNAPSHOT.location);
  expect(changes).toEqual([
    ['ship', 'modules'],
    ['player', 'ship', 'cargo'],
  ]);
});

test('a full read clears omitted ship sections when the pilot becomes a passenger', async () => {
  const { account, socket } = await seededAccount();
  const changes: StateSection[][] = [];
  account.onStateChange((sections) => changes.push(sections));
  socket.onClientSend = (frame, s) => {
    const { ship, cargo, ...passenger } = SNAPSHOT;
    replyWithState(s, frame.request_id, passenger);
  };
  await account.commands.spacemolt.get_state();
  expect(account.ship).toBeUndefined();
  expect(account.cargo).toBeUndefined();
  expect(changes).toEqual([['ship', 'cargo']]);
});

test('a late ship read cannot attach the old modules to a newly selected ship', async () => {
  const { account, socket } = await seededAccount();
  socket.onClientSend = (frame, s) => {
    s.serverSend({
      type: 'action_result',
      payload: { command: 'switch_ship', tick: 2, result: { ship: ship({ id: 'ship_2' }) } },
    });
    replyWithState(s, frame.request_id, { ship: ship(), modules: [] });
  };
  await account.commands.spacemolt.get_ship();
  expect(account.ship?.id).toBe('ship_2');
  expect(account.state.modules).toBeUndefined();
});

test('a late cargo read repairs fuel without reverting a newer manifest or trade balance', async () => {
  const { account, socket } = await seededAccount();
  socket.onClientSend = (frame, s) => {
    s.serverSend({
      type: 'action_result',
      payload: { command: 'mine', tick: 2, result: { cargo: [cargoItem({ quantity: 12 })] } },
    });
    s.serverSend({ type: 'trade_complete', payload: { trade_id: 't1', your_credits: 20, message: 'Done' } });
    replyWithState(s, frame.request_id, { ship: ship({ fuel: 98 }), cargo: [], credits: 50 });
  };
  const result = await account.commands.spacemolt.get_cargo();
  expect(result.structuredContent?.cargo).toEqual([]);
  expect(account.cargo?.[0]?.quantity).toBe(12);
  expect(account.credits).toBe(20);
  expect(account.ship?.fuel).toBe(98);
});

test('jump and trade pushes update absolute balances without extra reads', async () => {
  const { account, socket } = await seededAccount();
  const sent = socket.sent.length;
  const changes: StateSection[][] = [];
  account.onStateChange((sections) => changes.push(sections));
  socket.serverSend({
    type: 'ok',
    payload: { action: 'jump', destination: 'markeb', arrival_tick: 60, is_wormhole: false, fuel: 0 },
  });
  expect(account.ship?.fuel).toBe(0);
  expect(account.location?.in_transit).toBe(true);
  socket.serverSend({ type: 'trade_complete', payload: { trade_id: 't1', your_credits: 0, message: 'Done' } });
  expect(account.credits).toBe(0);
  expect(account.cargo).toEqual(SNAPSHOT.cargo);
  expect(changes).toEqual([['ship', 'location'], ['player']]);
  expect(socket.sent).toHaveLength(sent);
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

test('an automatic cloak push updates player.is_cloaked', async () => {
  const { account, socket } = await seededAccount();
  const changes: StateSection[][] = [];
  account.onStateChange((changed) => changes.push(changed));

  socket.serverSend({
    type: 'cloak',
    payload: { enabled: true, cloak_strength: 40, message: 'Emergency cloak engaged' },
  });
  expect(account.player?.is_cloaked).toBe(true);

  socket.serverSend({
    type: 'cloak',
    payload: { enabled: false, cloak_strength: 0, message: 'Emergency cloak duration expired' },
  });
  expect(account.player?.is_cloaked).toBe(false);

  expect(changes).toEqual([['player'], ['player']]);
});
