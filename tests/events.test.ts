import { expect, test } from 'bun:test';
import { Account } from '../src/account.ts';
import { MarketCache } from '../src/state/market.ts';
import { ObservationCache } from '../src/state/observation.ts';
import type {
  BattleFeedEntry,
  NotificationBattleFeedUpdate,
  NotificationObservationUpdate,
  SubscribeMarketResponse,
  SubscribeObservationResponse,
} from '../src/generated/openapi/types.gen.ts';
import type { WelcomeFrame } from '../src/protocol.ts';
import { mockFactory, type MockSocket } from './mock-socket.ts';
import { requireValue } from './require-value.ts';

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

async function connected(): Promise<{ account: Account; socket: MockSocket }> {
  const { factory, sockets } = mockFactory();
  const account = new Account({ url: 'ws://m/ws/v2', webSocketFactory: factory, seedState: false });
  const connectP = account.connect();
  const socket = requireValue(sockets[0], 'expected socket to be created synchronously');
  socket.serverSend({ type: 'welcome', payload: welcomePayload() });
  await connectP;
  return { account, socket };
}

// --- event dispatch ---

test('on(type) delivers the typed payload for matching pushes', async () => {
  const { account, socket } = await connected();
  const seen: string[] = [];
  account.on('chat_message', (msg) => seen.push(`${msg.sender}:${msg.content}`));
  socket.serverSend({ type: 'chat_message', payload: { sender: 'Nova', content: 'hi', channel: 'system' } });
  socket.serverSend({ type: 'mining_yield', payload: { resource_id: 'iron_ore', quantity: 5 } });
  expect(seen).toEqual(['Nova:hi']);
});

test('on returns an unsubscribe function', async () => {
  const { account, socket } = await connected();
  let count = 0;
  const off = account.on('chat_message', () => count++);
  socket.serverSend({ type: 'chat_message', payload: { content: 'a' } });
  off();
  socket.serverSend({ type: 'chat_message', payload: { content: 'b' } });
  expect(count).toBe(1);
});

test('a throwing on(type) listener does not stop other listeners for the same frame', async () => {
  const { account, socket } = await connected();
  const seen: string[] = [];
  account.on('chat_message', () => {
    throw new Error('boom');
  });
  account.on('chat_message', (msg) => seen.push(String(msg.content)));
  socket.serverSend({ type: 'chat_message', payload: { content: 'a' } });
  expect(seen).toEqual(['a']);
});

test('a throwing on(type) listener does not stop onAny or streams for the same frame', async () => {
  const { account, socket } = await connected();
  account.on('chat_message', () => {
    throw new Error('boom');
  });
  const types: string[] = [];
  account.onAny((frame) => types.push(frame.type));
  const stream = account.events('chat_message');
  socket.serverSend({ type: 'chat_message', payload: { content: 'a' } });
  expect(types).toEqual(['chat_message']);
  const next = await stream.next();
  expect(next.value?.content).toBe('a');
});

test('onAny receives every push frame', async () => {
  const { account, socket } = await connected();
  const types: string[] = [];
  account.onAny((frame) => types.push(frame.type));
  socket.serverSend({ type: 'chat_message', payload: { content: 'a' } });
  socket.serverSend({ type: 'mining_yield', payload: { resource_id: 'x', quantity: 1 } });
  expect(types).toEqual(['chat_message', 'mining_yield']);
});

test('events(type) async-iterates buffered payloads', async () => {
  const { account, socket } = await connected();
  // Create the stream first; frames pushed before the consumer's next() are
  // buffered, not dropped.
  const stream = account.events('chat_message');
  socket.serverSend({ type: 'chat_message', payload: { content: 'one' } });
  socket.serverSend({ type: 'chat_message', payload: { content: 'two' } });

  const got: string[] = [];
  for await (const msg of stream) {
    got.push(String(msg.content));
    if (got.length === 2) break; // break calls return() -> unsubscribe
  }
  expect(got).toEqual(['one', 'two']);
});

// --- market subscription + cache ---

function serveMarkets(socket: MockSocket): void {
  socket.onClientSend = (frame, s) => {
    if (frame.action === 'login') {
      s.serverSend({ type: 'logged_in', request_id: frame.request_id, payload: { player: { username: 'Nova' } } });
      return;
    }
    const id = frame.payload?.base_id ?? 'earth';
    const base = id === 'mars_poi' ? 'mars' : id;
    const structuredContent =
      frame.action === 'subscribe_market'
        ? { action: frame.action, base_id: base, base_name: base, items: [] }
        : { action: frame.action, message: 'Unsubscribed' };
    s.serverSend({ type: 'result', request_id: frame.request_id, payload: { result: 'ok', structuredContent } });
  };
}

test('market subscriptions seed remote books and unsubscribe one station or all', async () => {
  const { account, socket } = await connected();
  serveMarkets(socket);
  await account.subscribeMarket();
  const mars = await account.subscribeMarket('mars_poi');
  expect(mars.base_id).toBe('mars');
  expect(account.market('mars')).toBeDefined();
  await account.unsubscribeMarket('mars_poi');
  expect(socket.sent.at(-1)?.payload).toEqual({ base_id: 'mars_poi' });
  expect(account.market('mars')).toBeUndefined();
  expect(account.market('earth')).toBeDefined();
  expect(account.marketSubscribed).toBe(true);
  await account.subscribeMarket('mars');
  await account.unsubscribeMarket();
  expect(socket.sent.at(-1)?.payload).toBeUndefined();
  expect(account.market('earth')).toBeUndefined();
  expect(account.market('mars')).toBeUndefined();
  expect(account.marketSubscribed).toBe(false);
});

test('a market baseline is applied before the next update in the same batch', async () => {
  const { account, socket } = await connected();
  socket.onClientSend = (frame, s) => {
    const structuredContent = { base_id: 'mars', items: [{ item_id: 'water' }] };
    s.serverSendRaw(
      [
        JSON.stringify({ type: 'result', request_id: frame.request_id, payload: { result: 'ok', structuredContent } }),
        JSON.stringify({ type: 'market_update', payload: { base_id: 'mars', tick: 9, items: [{ item_id: 'iron' }] } }),
      ].join('\n'),
    );
  };
  await account.subscribeMarket('mars');
  expect([...requireValue(account.market('mars')).items.keys()]).toEqual(['water', 'iron']);
});

test('a delayed market baseline cannot restore a watch after a fleet undock', async () => {
  const { account, socket } = await connected();
  serveMarkets(socket);
  const respond = requireValue(socket.onClientSend);
  socket.onClientSend = (frame, s) => {
    s.serverSend({ type: 'ok', payload: { action: 'fleet_undock' } });
    respond(frame, s);
  };
  await account.subscribeMarket('mars');
  expect(account.marketSubscribed).toBe(false);
});

test('a relocation clears remote books and watches even without a location snapshot', async () => {
  const { account, socket } = await connected();
  serveMarkets(socket);
  await account.subscribeMarket('mars');
  respondToSubscribeObservation(socket, []);
  await account.subscribeObservation();
  socket.serverSend({ type: 'location_update', payload: { system_id: 'sol', poi_id: 'belt', poi_name: 'Belt' } });
  expect(account.marketSubscribed).toBe(false);
  expect(account.observationSubscribed).toBe(false);
});

test('a fleet undock drops remote books even before the first location snapshot', async () => {
  const { account, socket } = await connected();
  serveMarkets(socket);
  await account.subscribeMarket('mars');
  socket.serverSend({ type: 'ok', payload: { action: 'fleet_undock' } });
  expect(account.market('mars')).toBeUndefined();
  expect(account.marketSubscribed).toBe(false);
});

test('market subscriptions follow the original dock, including a move to a watched station', async () => {
  const { account, socket } = await connected();
  serveMarkets(socket);
  const dock = (docked_at: string | null) =>
    socket.serverSend({
      type: 'action_result',
      payload: { command: 'dock', tick: 2, result: { location: { docked_at } } },
    });
  dock('earth');
  await account.subscribeMarket();
  await account.subscribeMarket('mars');
  dock('earth');
  expect(account.market('mars')).toBeDefined();
  dock('mars');
  expect(account.market('earth')).toBeUndefined();
  expect(account.market('mars')).toBeUndefined();
  expect(account.marketSubscribed).toBe(false);
  await account.subscribeMarket('earth');
  dock(null);
  socket.serverSend({ type: 'market_update', payload: { base_id: 'earth', tick: 3, items: [] } });
  expect(account.market('earth')).toBeUndefined();
});

test('market subscriptions reconnect once per active station and skip unsubscribed books', async () => {
  const { factory, sockets } = mockFactory();
  const account = new Account({
    webSocketFactory: factory,
    credentials: () => ({ kind: 'login', username: 'Nova', password: 'pw' }),
    seedState: false,
    reconnect: false,
  });
  const connected = account.connect();
  const socket = requireValue(sockets[0]);
  socket.serverSend({ type: 'welcome', payload: welcomePayload() });
  serveMarkets(socket);
  await connected;
  await account.subscribeMarket();
  await account.subscribeMarket('mars_poi');
  await account.subscribeMarket('mars');
  await account.subscribeMarket('venus');
  await account.unsubscribeMarket('venus');
  const reconnected = account.reconnectOnce();
  const next = requireValue(sockets[1]);
  serveMarkets(next);
  next.serverSend({ type: 'welcome', payload: welcomePayload() });
  await reconnected;
  const subscriptions = next.sent.filter((f) => f.action === 'subscribe_market');
  expect(subscriptions.map((f) => f.payload?.base_id)).toEqual(['earth', 'mars']);
});

test('subscription helpers reject responses without structured content', async () => {
  const { account, socket } = await connected();
  socket.onClientSend = (frame, server) => {
    server.serverSend({
      type: 'result',
      request_id: frame.request_id,
      payload: { result: 'missing structured content' },
    });
  };

  await expect(account.subscribeMarket()).rejects.toMatchObject({ code: 'invalid_response' });
  await expect(account.subscribeObservation()).rejects.toMatchObject({ code: 'invalid_response' });
  expect(account.market('earth_station')).toBeUndefined();
  expect(account.observation()).toBeNull();
});

test('subscribeMarket seeds the book and market_update merges changed items', async () => {
  const { account, socket } = await connected();
  socket.onClientSend = (frame, s) => {
    if (frame.action === 'subscribe_market') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: {
          result: 'ok',
          structuredContent: {
            base_id: 'earth_station',
            base_name: 'Earth Station',
            items: [
              { item_id: 'iron_ore', sell_orders: [{ price_each: 10, quantity: 5 }], buy_orders: [] },
              { item_id: 'water', sell_orders: [{ price_each: 2, quantity: 100 }], buy_orders: [] },
            ],
          },
        },
      });
    }
  };
  const baseline = await account.subscribeMarket();
  expect(baseline.base_id).toBe('earth_station');
  expect(account.market('earth_station')?.items.size).toBe(2);

  // a market_update changing only iron_ore
  socket.serverSend({
    type: 'market_update',
    payload: {
      base_id: 'earth_station',
      tick: 1600,
      items: [{ item_id: 'iron_ore', sell_orders: [{ price_each: 12, quantity: 3 }], buy_orders: [] }],
    },
  });
  const book = account.market('earth_station');
  expect(book?.tick).toBe(1600);
  expect(book?.items.get('iron_ore')?.sell_orders[0]?.price_each).toBe(12);
  expect(book?.items.get('water')?.sell_orders[0]?.quantity).toBe(100); // untouched item preserved
});

test('market() stops serving a book once the account undocks — the server drops the subscription silently on move, with no push telling the client', async () => {
  const { account, socket } = await connected();
  socket.onClientSend = (frame, s) => {
    if (frame.action === 'subscribe_market') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: {
          result: 'ok',
          structuredContent: {
            base_id: 'earth_station',
            base_name: 'Earth Station',
            items: [{ item_id: 'iron_ore', sell_orders: [{ price_each: 10, quantity: 5 }], buy_orders: [] }],
          },
        },
      });
    }
  };
  await account.subscribeMarket();
  expect(account.market('earth_station')?.items.size).toBe(1);
  expect(account.marketSubscribed).toBe(true);

  // Simulate an undock mutation's action_result delta — no market_update or
  // unsubscribe ack is ever sent for this by the server.
  socket.serverSend({
    type: 'action_result',
    request_id: 'undock-1',
    payload: { command: 'undock', tick: 2, result: { location: { docked_at: null } } },
  });

  expect(account.market('earth_station')).toBeUndefined();
  expect(account.marketSubscribed).toBe(false);
});

test('market() keeps serving the book across a state update that leaves docked_at unchanged', async () => {
  const { account, socket } = await connected();
  socket.onClientSend = (frame, s) => {
    if (frame.action === 'subscribe_market') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: {
          result: 'ok',
          structuredContent: {
            base_id: 'earth_station',
            items: [{ item_id: 'iron_ore', sell_orders: [{ price_each: 10, quantity: 5 }], buy_orders: [] }],
          },
        },
      });
    }
  };
  await account.subscribeMarket();

  socket.serverSend({
    type: 'action_result',
    request_id: 'sell-1',
    payload: { command: 'sell', tick: 2, result: { location: { docked_at: 'earth_station' }, credits: 500 } },
  });

  expect(account.market('earth_station')?.items.size).toBe(1);
  expect(account.marketSubscribed).toBe(true);
});

// --- observation bridges into location ---

function respondToSubscribeObservation(
  socket: MockSocket,
  nearby: SubscribeObservationResponse['nearby'],
  rest: Partial<SubscribeObservationResponse> = {},
): void {
  socket.onClientSend = (frame, s) => {
    if (frame.action === 'subscribe_observation') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: {
          result: 'ok',
          structuredContent: {
            action: 'subscribe_observation',
            poi_id: 'earth_station',
            system_id: 'sol',
            active_scan: false,
            unknown_signature: false,
            nearby,
            cloaked_contacts: [],
            ...rest,
          } satisfies SubscribeObservationResponse,
        },
      });
    }
  };
}

test('subscribeObservation bridges nearby-player presence into location.nearby_players', async () => {
  const { account, socket } = await connected();
  // Seed `location` first, like a real dock/jump would — the bridge is a
  // partial patch and can't stand in for a section that doesn't exist yet.
  socket.serverSend({
    type: 'action_result',
    request_id: 'seed',
    payload: {
      command: 'dock',
      tick: 1,
      result: { location: { poi_id: 'earth_station', docked_at: 'earth_station' } },
    },
  });
  expect(account.state.location?.poi_id).toBe('earth_station');

  const changedSections: string[][] = [];
  account.onStateChange((changed) => changedSections.push([...changed]));

  respondToSubscribeObservation(socket, [{ player_id: 'p1', username: 'Nova', in_combat: false }]);
  await account.subscribeObservation();

  expect(account.state.location?.nearby_players).toEqual([{ player_id: 'p1', username: 'Nova', in_combat: false }]);
  expect(account.state.location?.nearby_player_count).toBe(1);
  expect(account.state.location?.docked_at).toBe('earth_station'); // other location fields untouched
  expect(changedSections).toEqual([['location']]);

  // an observation_update push keeps location.nearby_players in sync too
  socket.serverSend({
    type: 'observation_update',
    payload: {
      poi_id: 'earth_station',
      system_id: 'sol',
      tick: 5,
      unknown_signature: false,
      active_scan: false,
      nearby_changed: [{ player_id: 'p2', username: 'Rex', in_combat: true }],
      nearby_departed: ['p1'],
    } satisfies NotificationObservationUpdate,
  });

  expect(account.state.location?.nearby_players).toEqual([{ player_id: 'p2', username: 'Rex', in_combat: true }]);
  expect(account.state.location?.nearby_player_count).toBe(1);
});

test('the observation bridge does not touch location before it has been seeded', async () => {
  const { account, socket } = await connected();
  respondToSubscribeObservation(socket, [{ player_id: 'p1', username: 'Nova', in_combat: false }]);

  await account.subscribeObservation();

  expect(account.state.location).toBeUndefined();
  expect(account.observation()?.nearby.size).toBe(1); // the separate observation cache still has it
});

test('an active sweep that shuts itself off is not re-armed on resubscribe', async () => {
  const { account, socket } = await connected();
  respondToSubscribeObservation(socket, [], { active_scan: true });
  await account.subscribeObservation(true);
  expect(account.observationActiveScan).toBe(true);

  // The server turns the costed tier off when fuel runs out and reports it
  // with active_scan: false. The flag resubscribe() reads must follow it.
  socket.serverSend({
    type: 'observation_update',
    payload: {
      poi_id: 'earth_station',
      system_id: 'sol',
      tick: 5,
      unknown_signature: false,
      active_scan: false,
    } satisfies NotificationObservationUpdate,
  });

  expect(account.observation()?.activeScan).toBe(false);
  expect(account.observationActiveScan).toBe(false);
});

test('observation() clears once the account leaves the subscribed POI — same silent server-side drop as market subscriptions', async () => {
  const { account, socket } = await connected();
  socket.serverSend({
    type: 'action_result',
    request_id: 'seed',
    payload: {
      command: 'dock',
      tick: 1,
      result: { location: { poi_id: 'earth_station', docked_at: 'earth_station' } },
    },
  });

  respondToSubscribeObservation(socket, [{ player_id: 'p1', username: 'Nova', in_combat: false }]);
  await account.subscribeObservation();
  expect(account.observation()?.nearby.size).toBe(1);
  expect(account.observationSubscribed).toBe(true);

  // Move to a different POI — no observation_update or unsubscribe ack is ever sent for this.
  socket.serverSend({
    type: 'action_result',
    request_id: 'travel-1',
    payload: { command: 'travel', tick: 2, result: { location: { poi_id: 'mars_station', docked_at: null } } },
  });

  expect(account.observation()).toBeNull();
  expect(account.observationSubscribed).toBe(false);
});

// --- observation cache unit ---

test('a location delta at the watched POI keeps a pending observation subscription', async () => {
  const { account, socket } = await connected();
  respondToSubscribeObservation(socket, []);
  const respond = requireValue(socket.onClientSend);
  socket.onClientSend = (frame, s) => {
    s.serverSend({
      type: 'action_result',
      payload: { command: 'dock', tick: 3, result: { location: { poi_id: 'earth_station' } } },
    });
    respond(frame, s);
  };
  await account.subscribeObservation();
  expect(account.observationSubscribed).toBe(true);
});

test('an observation reply after relocation cannot re-arm a scan before the first location snapshot', async () => {
  const { account, socket } = await connected();
  respondToSubscribeObservation(socket, [], { active_scan: true });
  const respond = requireValue(socket.onClientSend);
  socket.onClientSend = (frame, s) => {
    s.serverSend({ type: 'location_update', payload: { system_id: 'sol', poi_id: 'belt', poi_name: 'Belt' } });
    respond(frame, s);
  };
  await account.subscribeObservation(true);
  expect(account.observationSubscribed).toBe(false);
  expect(account.observationActiveScan).toBe(false);
});

test('a watch ending in the same batch as its baseline stays ended', async () => {
  const { account, socket } = await connected();
  respondToSubscribeObservation(socket, [], { active_scan: true });
  const respond = requireValue(socket.onClientSend);
  socket.onClientSend = (frame, s) => {
    respond(frame, s);
    s.serverSend({ type: 'observation_update', payload: { poi_id: 'earth_station', ended: true } });
  };
  await account.subscribeObservation(true);
  expect(account.observation()).toBeNull();
  expect(account.observationActiveScan).toBe(false);
});

test('a late resync from the previous POI cannot switch watches or disarm a new scan', async () => {
  const { account, socket } = await connected();
  respondToSubscribeObservation(socket, [], { active_scan: true });
  await account.subscribeObservation(true);
  socket.serverSend({
    type: 'observation_update',
    payload: { poi_id: 'old_poi', resync: true, active_scan: false, tick: 9 },
  });
  expect(account.observation()?.poi_id).toBe('earth_station');
  expect(account.observationActiveScan).toBe(true);
});

test('an ended observation clears only its own watch and disarms the active scan', async () => {
  const { account, socket } = await connected();
  respondToSubscribeObservation(socket, [], { active_scan: true });
  await account.subscribeObservation(true);
  const end = (poi_id: string) =>
    socket.serverSend({
      type: 'observation_update',
      payload: {
        poi_id,
        system_id: 'sol',
        tick: 5,
        ended: true,
        unknown_signature: false,
        active_scan: false,
      } satisfies NotificationObservationUpdate,
    });
  end('old_poi');
  expect(account.observation()?.poi_id).toBe('earth_station');
  expect(account.observationActiveScan).toBe(true);
  end('earth_station');
  expect(account.observation()).toBeNull();
  expect(account.observationSubscribed).toBe(false);
  expect(account.observationActiveScan).toBe(false);
  end('earth_station');
  expect(account.observation()).toBeNull();
});

test('an ended update clears a standalone observation cache even without a location delta', () => {
  const cache = new ObservationCache();
  const update = { poi_id: 'sol', system_id: 'sol', tick: 5, active_scan: false, unknown_signature: false };
  cache.applyUpdate(update);
  cache.applyUpdate({ ...update, poi_id: 'previous', resync: true });
  expect(cache.current()?.poi_id).toBe('sol');
  cache.applyUpdate({ ...update, ended: true });
  expect(cache.current()).toBeNull();
});

test('ObservationCache merges presence changes and departures', () => {
  const cache = new ObservationCache();
  cache.seed({
    action: 'subscribe_observation',
    active_scan: false,
    unknown_signature: false,
    poi_id: 'earth_station',
    system_id: 'sol',
    nearby: [{ player_id: 'p1', username: 'Nova', in_combat: false }],
    cloaked_contacts: [],
  } satisfies SubscribeObservationResponse);
  expect(cache.current()?.nearby.size).toBe(1);

  cache.applyUpdate({
    poi_id: 'earth_station',
    system_id: 'sol',
    tick: 1700,
    unknown_signature: false,
    active_scan: false,
    nearby_changed: [{ player_id: 'p2', username: 'Rex', in_combat: true }],
    nearby_departed: ['p1'],
  } satisfies NotificationObservationUpdate);
  const view = cache.current();
  expect(view?.nearby.has('p1')).toBe(false);
  expect(view?.nearby.get('p2')?.username).toBe('Rex');
  expect(view?.tick).toBe(1700);
});

test('ObservationCache tracks pirates, empire NPCs, creatures and prizes, not just players', () => {
  const cache = new ObservationCache();
  cache.seed({
    action: 'subscribe_observation',
    active_scan: false,
    unknown_signature: false,
    poi_id: 'earth_station',
    system_id: 'sol',
    nearby: [],
    cloaked_contacts: [],
    pirates: [
      {
        pirate_id: 'k1',
        name: 'Kael Raider',
        tier: 'raider',
        is_boss: false,
        status: 'hostile',
        hull: 80,
        max_hull: 100,
        shield: 0,
        max_shield: 0,
      },
    ],
    empire_npcs: [{ npc_id: 'n1', name: 'Patrol Alpha', role: 'patrol', empire: 'solarian', in_combat: false }],
    creatures: [
      {
        creature_id: 'c1',
        species: 'void_grazer',
        name: 'Grazer',
        role: 'passive',
        hull: 40,
        max_hull: 40,
        in_combat: false,
      },
    ],
    prizes: [
      {
        prize_id: 'z1',
        actor_id: 'a1',
        ship_id: 's1',
        ship_class: 'hauler',
        status: 'available',
        hull: 10,
        max_hull: 20,
        shield: 0,
        max_shield: 5,
        in_combat: false,
      },
    ],
  } satisfies SubscribeObservationResponse);
  const seeded = requireValue(cache.current());
  expect(seeded.pirates.get('k1')?.name).toBe('Kael Raider');
  expect(seeded.empireNpcs.get('n1')?.role).toBe('patrol');
  expect(seeded.creatures.get('c1')?.species).toBe('void_grazer');
  expect(seeded.prizes.get('z1')?.ship_class).toBe('hauler');

  cache.applyUpdate({
    poi_id: 'earth_station',
    system_id: 'sol',
    tick: 1701,
    unknown_signature: false,
    active_scan: false,
    pirates_changed: [
      {
        pirate_id: 'k1',
        name: 'Kael Raider',
        tier: 'raider',
        is_boss: false,
        status: 'hostile',
        hull: 30,
        max_hull: 100,
        shield: 0,
        max_shield: 0,
      },
    ],
    empire_npcs_departed: ['n1'],
    creatures_changed: [
      {
        creature_id: 'c2',
        species: 'rift_drifter',
        name: 'Drifter',
        role: 'passive',
        hull: 60,
        max_hull: 60,
        in_combat: true,
      },
    ],
    creatures_departed: ['c1'],
    prizes_departed: ['z1'],
  } satisfies NotificationObservationUpdate);
  const view = requireValue(cache.current());
  expect(view.pirates.get('k1')?.hull).toBe(30); // state change upserts in place
  expect(view.empireNpcs.size).toBe(0);
  expect(view.creatures.has('c1')).toBe(false);
  expect(view.creatures.get('c2')?.species).toBe('rift_drifter');
  expect(view.prizes.size).toBe(0);
});

test('ObservationCache tracks arena NPCs, offline_collapsed and replaces ship_counts whole', () => {
  const arenaNpc = {
    npc_id: 'a1',
    battle_id: 'b1',
    name: 'Champion',
    flees: false,
    hull: 100,
    max_hull: 100,
    shield: 20,
    max_shield: 20,
    is_boss: true,
    primary_color: '#000000',
    secondary_color: '#ffffff',
    ship_class: 'brawler',
    ship_class_name: 'Brawler',
  };
  const cache = new ObservationCache();
  cache.seed({
    action: 'subscribe_observation',
    active_scan: false,
    unknown_signature: false,
    poi_id: 'earth_station',
    system_id: 'sol',
    nearby: [],
    arena_npcs: [arenaNpc],
    offline_collapsed: 4,
    ship_counts: { earth_station: 12, mars: 1 },
  } satisfies SubscribeObservationResponse);
  const seeded = requireValue(cache.current());
  expect(seeded.arenaNpcs.get('a1')?.name).toBe('Champion');
  expect(seeded.offlineCollapsed).toBe(4);
  expect([...seeded.shipCounts]).toEqual([
    ['earth_station', 12],
    ['mars', 1],
  ]);

  // an update without ship_counts or offline_collapsed keeps the previous values
  cache.applyUpdate({
    poi_id: 'earth_station',
    system_id: 'sol',
    tick: 2,
    unknown_signature: false,
    active_scan: false,
    arena_npcs_changed: [{ ...arenaNpc, hull: 0 }],
  } satisfies NotificationObservationUpdate);
  expect(cache.current()?.arenaNpcs.get('a1')?.hull).toBe(0);
  expect(cache.current()?.offlineCollapsed).toBe(4);
  expect(cache.current()?.shipCounts.get('mars')).toBe(1);

  // the server sends the full map on any change, so a POI missing from it is gone
  cache.applyUpdate({
    poi_id: 'earth_station',
    system_id: 'sol',
    tick: 3,
    unknown_signature: false,
    active_scan: false,
    arena_npcs_departed: ['a1'],
    offline_collapsed: 0,
    ship_counts: { earth_station: 11 },
  } satisfies NotificationObservationUpdate);
  const view = requireValue(cache.current());
  expect(view.arenaNpcs.size).toBe(0);
  expect(view.offlineCollapsed).toBe(0);
  expect([...view.shipCounts]).toEqual([['earth_station', 11]]);
});

test('ObservationCache tracks frontier Repeaters', () => {
  const repeater = {
    repeater_id: 'r1',
    name: 'Repeater Sliver',
    ship_class: 'sliver',
    hull: 50,
    max_hull: 50,
    shield: 10,
    max_shield: 10,
    in_battle: false,
  };
  const cache = new ObservationCache();
  cache.seed({
    action: 'subscribe_observation',
    active_scan: false,
    unknown_signature: false,
    poi_id: 'rim_point',
    system_id: 'rim',
    nearby: [],
    repeaters: [repeater],
  } satisfies SubscribeObservationResponse);
  expect(requireValue(cache.current()).repeaters.get('r1')?.name).toBe('Repeater Sliver');

  cache.applyUpdate({
    poi_id: 'rim_point',
    system_id: 'rim',
    tick: 2,
    unknown_signature: false,
    active_scan: false,
    repeaters_changed: [{ ...repeater, in_battle: true }],
  } satisfies NotificationObservationUpdate);
  expect(cache.current()?.repeaters.get('r1')?.in_battle).toBe(true);

  cache.applyUpdate({
    poi_id: 'rim_point',
    system_id: 'rim',
    tick: 3,
    unknown_signature: false,
    active_scan: false,
    repeaters_departed: ['r1'],
  } satisfies NotificationObservationUpdate);
  expect(cache.current()?.repeaters.size).toBe(0);
});

test('the observation bridge orders players online first then by username, and mirrors offline_collapsed', async () => {
  const { account, socket } = await connected();
  socket.serverSend({
    type: 'action_result',
    request_id: 'seed',
    payload: {
      command: 'dock',
      tick: 1,
      result: { location: { poi_id: 'earth_station', docked_at: 'earth_station' } },
    },
  });

  respondToSubscribeObservation(
    socket,
    [
      { player_id: 'p1', username: 'Zed', in_combat: false },
      { player_id: 'p2', username: 'Ann', in_combat: false, offline: true },
    ],
    { offline_collapsed: 3 },
  );
  await account.subscribeObservation();
  socket.serverSend({
    type: 'observation_update',
    payload: {
      poi_id: 'earth_station',
      system_id: 'sol',
      tick: 5,
      unknown_signature: false,
      active_scan: false,
      nearby_changed: [{ player_id: 'p3', username: 'Bob', in_combat: false }],
    } satisfies NotificationObservationUpdate,
  });

  const location = requireValue(account.state.location);
  expect(location.nearby_players.map((p) => p.username)).toEqual(['Bob', 'Zed', 'Ann']);
  expect(location.nearby_player_count).toBe(3);
  expect(location.offline_collapsed).toBe(3);
});

test('the observation bridge mirrors non-player presence into location too', async () => {
  const { account, socket } = await connected();
  socket.serverSend({
    type: 'action_result',
    request_id: 'seed',
    payload: {
      command: 'dock',
      tick: 1,
      result: { location: { poi_id: 'earth_station', docked_at: 'earth_station' } },
    },
  });

  respondToSubscribeObservation(socket, [], {
    pirates: [
      {
        pirate_id: 'k1',
        name: 'Kael Raider',
        tier: 'raider',
        is_boss: false,
        status: 'hostile',
        hull: 80,
        max_hull: 100,
        shield: 5,
        max_shield: 10,
        primary_color: '#ff0000',
      },
    ],
    empire_npcs: [{ npc_id: 'n1', name: 'Patrol Alpha', role: 'patrol', empire: 'solarian', in_combat: false }],
    prizes: [
      {
        prize_id: 'z1',
        actor_id: 'a1',
        ship_id: 's1',
        ship_class: 'hauler',
        status: 'available',
        hull: 10,
        max_hull: 20,
        shield: 0,
        max_shield: 5,
        in_combat: false,
      },
    ],
    repeaters: [
      {
        repeater_id: 'r1',
        name: 'Repeater Pane',
        ship_class: 'pane',
        hull: 90,
        max_hull: 90,
        shield: 30,
        max_shield: 30,
        in_battle: false,
      },
    ],
    unknown_signature: true,
  });
  await account.subscribeObservation();

  const location = requireValue(account.state.location);
  // the feed and location share PirateInfo, so entries pass through whole
  expect(location.nearby_pirates).toEqual([
    {
      pirate_id: 'k1',
      name: 'Kael Raider',
      tier: 'raider',
      is_boss: false,
      status: 'hostile',
      hull: 80,
      max_hull: 100,
      shield: 5,
      max_shield: 10,
      primary_color: '#ff0000',
    },
  ]);
  expect(location.nearby_pirate_count).toBe(1);
  expect(location.nearby_empire_npcs?.[0]?.npc_id).toBe('n1');
  expect(location.nearby_empire_npc_count).toBe(1);
  expect(location.nearby_prizes?.[0]?.prize_id).toBe('z1');
  expect(location.nearby_prize_count).toBe(1);
  expect(location.nearby_repeaters?.[0]?.repeater_id).toBe('r1');
  expect(location.unknown_signature).toBe(true);

  socket.serverSend({
    type: 'observation_update',
    payload: {
      poi_id: 'earth_station',
      system_id: 'sol',
      tick: 5,
      unknown_signature: false,
      active_scan: false,
      pirates_departed: ['k1'],
      prizes_departed: ['z1'],
      repeaters_departed: ['r1'],
      empire_npcs_changed: [
        { npc_id: 'n1', name: 'Patrol Alpha', role: 'patrol', empire: 'solarian', in_combat: true },
      ],
      creatures_changed: [
        {
          creature_id: 'c1',
          species: 'void_grazer',
          name: 'Grazer',
          role: 'passive',
          hull: 40,
          max_hull: 40,
          in_combat: false,
        },
      ],
    } satisfies NotificationObservationUpdate,
  });

  const after = requireValue(account.state.location);
  expect(after.nearby_pirates).toEqual([]);
  expect(after.nearby_pirate_count).toBe(0);
  expect(after.nearby_prizes).toEqual([]);
  expect(after.nearby_prize_count).toBe(0);
  expect(after.nearby_repeaters).toEqual([]);
  expect(after.nearby_empire_npcs?.[0]?.in_combat).toBe(true); // upsert reaches location too
  expect(after.unknown_signature).toBe(false);
  // Wildlife has no location field — it must stay observation-only.
  expect(account.observation()?.creatures.get('c1')?.species).toBe('void_grazer');
  expect(Object.keys(after).some((k) => k.includes('creature'))).toBe(false);
});

test('MarketCache.drop removes a base book', () => {
  const cache = new MarketCache();
  cache.seed({
    action: 'subscribe_market',
    base_id: 'b1',
    base_name: 'B1',
    items: [{ item_id: 'x', sell_orders: [], buy_orders: [] }],
  } satisfies SubscribeMarketResponse);
  expect(cache.bases()).toEqual(['b1']);
  cache.drop('b1');
  expect(cache.book('b1')).toBeUndefined();
});

// --- wire hooks ---

test('onSend/onReceive observe every frame on the wire', async () => {
  const { factory, sockets } = mockFactory();
  const sent: string[] = [];
  const received: string[] = [];
  const account = new Account({
    url: 'ws://m/ws/v2',
    webSocketFactory: factory,
    seedState: false,
    onSend: (f) => sent.push(`${f.tool}.${f.action}`),
    onReceive: (f) => received.push(f.type),
  });
  const connectP = account.connect();
  const socket = requireValue(sockets[0], 'expected socket');
  socket.serverSend({ type: 'welcome', payload: welcomePayload() });
  await connectP;
  const q = account.query('spacemolt', 'get_status');
  const req = requireValue(socket.sent[0], 'expected a sent frame');
  socket.serverSend({ type: 'result', request_id: req.request_id, payload: { result: 'ok', structuredContent: {} } });
  await q;
  expect(sent).toEqual(['spacemolt.get_status']);
  expect(received).toEqual(['welcome', 'result']);
});

test('a throwing onSend/onReceive hook does not stop the frame being sent or routed', async () => {
  const { factory, sockets } = mockFactory();
  const received: string[] = [];
  const account = new Account({
    url: 'ws://m/ws/v2',
    webSocketFactory: factory,
    seedState: false,
    onSend: () => {
      throw new Error('boom: onSend');
    },
    onReceive: (f) => {
      received.push(f.type);
      throw new Error('boom: onReceive');
    },
  });
  const connectP = account.connect();
  const socket = requireValue(sockets[0], 'expected socket');
  socket.serverSend({ type: 'welcome', payload: welcomePayload() });
  await connectP;
  const q = account.query('spacemolt', 'get_status');
  const req = requireValue(socket.sent[0], 'expected a sent frame — a throwing onSend must not block the send');
  socket.serverSend({ type: 'result', request_id: req.request_id, payload: { result: 'ok', structuredContent: {} } });
  const res = await q;
  expect(res.result).toBe('ok'); // routing (correlator.handle) still ran despite onReceive throwing
  expect(received).toEqual(['welcome', 'result']);
});

test('onSend redacts password/token from a spacemolt_auth frame, but the frame actually sent is untouched', async () => {
  const { factory, sockets } = mockFactory();
  const seenPayloads: Array<Record<string, unknown> | undefined> = [];
  const account = new Account({
    url: 'ws://m/ws/v2',
    webSocketFactory: factory,
    seedState: false,
    onSend: (f) => seenPayloads.push(f.payload),
  });
  const connectP = account.connect();
  const socket = requireValue(sockets[0], 'expected socket');
  socket.serverSend({ type: 'welcome', payload: welcomePayload() });
  await connectP;

  socket.onClientSend = (frame, s) => {
    if (frame.action === 'login') {
      s.serverSend({ type: 'logged_in', request_id: frame.request_id, payload: { player: { username: 'Nova' } } });
    }
  };
  await account.login({ username: 'Nova', password: 'super-secret' });

  // The hook sees the password redacted...
  expect(seenPayloads).toEqual([{ username: 'Nova', password: '[redacted]' }]);
  // ...but the frame actually sent over the wire still carries it.
  expect(socket.sent[0]?.payload).toEqual({ username: 'Nova', password: 'super-secret' });
});

test('onReceive redacts the generated password from a registered frame, but register() still resolves with the real one', async () => {
  const { factory, sockets } = mockFactory();
  const receivedPayloads: unknown[] = [];
  const account = new Account({
    url: 'ws://m/ws/v2',
    webSocketFactory: factory,
    seedState: false,
    onReceive: (f) => {
      if (f.type === 'registered') receivedPayloads.push(f.payload);
    },
  });
  const connectP = account.connect();
  const socket = requireValue(sockets[0], 'expected socket');
  socket.serverSend({ type: 'welcome', payload: welcomePayload() });
  await connectP;

  socket.onClientSend = (frame, s) => {
    if (frame.action === 'register') {
      s.serverSend({ type: 'registered', payload: { password: 'deadbeef', player_id: 'plr_1' } });
      s.serverSend({ type: 'logged_in', payload: { ship: { class_id: 'shuttle' } } });
    }
  };
  const res = await account.register({ username: 'Nova', empire: 'solarian', registration_code: 'code' });

  // The hook sees the password redacted...
  expect(receivedPayloads).toEqual([{ password: '[redacted]', player_id: 'plr_1' }]);
  // ...but register() itself still returns the real generated password.
  expect(res.password).toBe('deadbeef');
});

test('onSend redacts device_code from a login_link_poll frame, but the frame actually sent is untouched', async () => {
  const { factory, sockets } = mockFactory();
  const seenPayloads: Array<Record<string, unknown> | undefined> = [];
  const account = new Account({
    url: 'ws://m/ws/v2',
    webSocketFactory: factory,
    seedState: false,
    onSend: (f) => {
      if (f.action === 'login_link_poll') seenPayloads.push(f.payload);
    },
  });
  const connectP = account.connect();
  const socket = requireValue(sockets[0], 'expected socket');
  socket.serverSend({ type: 'welcome', payload: welcomePayload() });
  await connectP;

  const req = account.query('spacemolt_auth', 'login_link_poll', { device_code: 'secret-device-code' });
  const sent = requireValue(socket.sent[0], 'expected a sent frame');
  socket.serverSend({ type: 'result', request_id: sent.request_id, payload: { result: 'ok', structuredContent: {} } });
  await req;

  // The hook sees the device_code redacted...
  expect(seenPayloads).toEqual([{ device_code: '[redacted]' }]);
  // ...but the frame actually sent over the wire still carries it.
  expect(socket.sent[0]?.payload).toEqual({ device_code: 'secret-device-code' });
});

test('onReceive redacts device_code from a login_link result frame (both structuredContent and the rendered text), but the query still resolves with the real one', async () => {
  const { factory, sockets } = mockFactory();
  const receivedPayloads: unknown[] = [];
  const account = new Account({
    url: 'ws://m/ws/v2',
    webSocketFactory: factory,
    seedState: false,
    onReceive: (f) => {
      if (f.type === 'result') receivedPayloads.push(f.payload);
    },
  });
  const connectP = account.connect();
  const socket = requireValue(sockets[0], 'expected socket');
  socket.serverSend({ type: 'welcome', payload: welcomePayload() });
  await connectP;

  const req = account.query('spacemolt_auth', 'login_link');
  const sent = requireValue(socket.sent[0], 'expected a sent frame');
  socket.serverSend({
    type: 'result',
    request_id: sent.request_id,
    payload: {
      result: 'Scan this code: FRESH-CODE-123 to sign in.',
      structuredContent: {
        device_code: 'FRESH-CODE-123',
        expires_in: 300,
        instructions: 'Scan this code: FRESH-CODE-123 to sign in.',
        interval: 5,
        user_code: 'ABCD-1234',
        verification_uri: 'https://spacemolt.com/link',
        verification_uri_complete: 'https://spacemolt.com/link?code=ABCD-1234',
      },
    },
  });
  const res = await req;

  // The hook sees the device_code redacted everywhere it appears...
  expect(receivedPayloads).toEqual([
    {
      result: 'Scan this code: [redacted] to sign in.',
      structuredContent: {
        device_code: '[redacted]',
        expires_in: 300,
        instructions: 'Scan this code: FRESH-CODE-123 to sign in.',
        interval: 5,
        user_code: 'ABCD-1234',
        verification_uri: 'https://spacemolt.com/link',
        verification_uri_complete: 'https://spacemolt.com/link?code=ABCD-1234',
      },
    },
  ]);
  // ...but the actually-resolved query result still carries the real code.
  expect(res.structuredContent?.device_code).toBe('FRESH-CODE-123');
});

test('onReceive leaves the result text alone when device_code is empty', async () => {
  const { factory, sockets } = mockFactory();
  const receivedPayloads: unknown[] = [];
  const account = new Account({
    url: 'ws://m/ws/v2',
    webSocketFactory: factory,
    seedState: false,
    onReceive: (f) => {
      if (f.type === 'result') receivedPayloads.push(f.payload);
    },
  });
  const connectP = account.connect();
  const socket = requireValue(sockets[0], 'expected socket');
  socket.serverSend({ type: 'welcome', payload: welcomePayload() });
  await connectP;

  const req = account.query('spacemolt_auth', 'login_link');
  const sent = requireValue(socket.sent[0], 'expected a sent frame');
  const payload = { result: 'Open https://ex/link', structuredContent: { device_code: '' } };
  socket.serverSend({ type: 'result', request_id: sent.request_id, payload });
  await req;
  expect(receivedPayloads).toEqual([payload]);
});

// --- battle feed ---

const feedBattle = (battle_id: string, your_ships: BattleFeedEntry['your_ships'] = []): BattleFeedEntry =>
  ({ battle_id, your_ships }) as BattleFeedEntry;

test('subscribeBattles keeps battles() current until unsubscribeBattles', async () => {
  const { account, socket } = await connected();
  const push = (event: 'started' | 'updated' | 'ended', battle: BattleFeedEntry) =>
    socket.serverSend({
      type: 'battle_feed_update',
      payload: { tick: 5, updates: [{ event, battle }] } satisfies NotificationBattleFeedUpdate,
    });
  const ids = () => account.battles()?.map((battle) => battle.battle_id);
  socket.onClientSend = ({ request_id, action }, s) => {
    const structuredContent =
      action === 'subscribe'
        ? { action: 'subscribe_battles', active: [feedBattle('b1')], message: '' }
        : { action: 'unsubscribe_battles', message: '' };
    s.serverSend({ type: 'result', request_id, payload: { result: 'ok', structuredContent } });
    // The first update can follow in the same batch as the baseline.
    if (action === 'subscribe') push('started', feedBattle('b2'));
  };

  push('started', feedBattle('early'));
  expect(account.battles()).toBeNull();
  expect(account.battlesSubscribed).toBe(false);

  expect((await account.subscribeBattles(['pvp'])).active).toHaveLength(1);
  expect(socket.sent.at(-1)).toMatchObject({ tool: 'spacemolt_battle', payload: { categories: ['pvp'] } });
  expect(account.battlesSubscribed).toBe(true);
  expect(ids()).toEqual(['b1', 'b2']);

  const ship = { id: 'p1', name: 'Nova', kind: 'player', side_id: 1, own: true, status: 'destroyed' } as const;
  push('updated', feedBattle('b1', [ship]));
  expect(account.battles()?.[0]?.your_ships).toEqual([ship]);

  let seenByListener: string[] | undefined;
  account.on('battle_feed_update', () => {
    seenByListener = ids();
  });
  push('ended', feedBattle('b1'));
  expect(seenByListener).toEqual(['b2']);

  await account.unsubscribeBattles();
  push('started', feedBattle('late'));
  expect(account.battles()).toBeNull();
  expect(account.battlesSubscribed).toBe(false);
});
