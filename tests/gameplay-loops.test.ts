import { expect, test } from 'bun:test';
import { mineUntilFull } from '../examples/gameplay-loops.ts';
import { Account, ConnectionClosedError, type WelcomeFrame } from '../src/index.ts';
import { gameState, location, resource, ship } from './fixtures.ts';
import { mockFactory } from './mock-socket.ts';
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

test('mineUntilFull reports zero mined when a disconnect wipes the ship during mine', async () => {
  const { factory, sockets } = mockFactory();
  const account = new Account({ url: 'ws://m/ws/v2', webSocketFactory: factory });
  const connectP = account.connect();
  const socket = requireValue(sockets[0], 'expected socket to be created synchronously');
  socket.serverSend({ type: 'welcome', payload: welcomePayload() });
  await connectP;

  const snapshot = gameState({
    ship: ship({ cargo_used: 40, cargo_capacity: 50 }),
    location: location({ resources: [resource({ remaining: 100 })] }),
  });
  socket.onClientSend = (frame, s) => {
    if (frame.action === 'login') {
      s.serverSend({ type: 'logged_in', request_id: frame.request_id, payload: { player: { username: 'Nova' } } });
    } else if (frame.action === 'get_status') {
      s.serverSend({
        type: 'result',
        request_id: frame.request_id,
        payload: { result: 'ok', structuredContent: snapshot },
      });
    } else if (frame.action === 'mine') {
      s.close(1006, 'abnormal');
    }
  };

  await account.login({ username: 'Nova', password: 'pw' });
  const result = await mineUntilFull(account);

  expect(result.reason).toBe('error');
  expect(result.mined).toBe(0);
  expect(result.error).toBeInstanceOf(ConnectionClosedError);
});
