/**
 * A single authenticated SpaceMolt connection.
 *
 * Owns one WebSocket, performs raw-credential auth, and exposes the
 * query/mutation command API, the local state cache (M2), and the typed push
 * event system + market/observation subscriptions (M3).
 *
 * Auth frames (`registered`, `logged_in`) are handled out-of-band from the
 * `request_id` correlator: after `register` the `logged_in` frame is an
 * unsolicited push with no `request_id`, so auth is sequenced by frame type
 * instead (only one auth exchange is ever in flight on a connection).
 */

import { ACTIONS } from './generated/actions.gen.ts';
import { buildCommands, type Commands, type SpacemoltBattleSubscribeParams } from './generated/commands.gen.ts';
import type { AuthCredentials } from './auth/credentials.ts';
import { mintWsToken } from './auth/clerk.ts';
import type {
  LoggedInPayload as LoggedInPayloadSchema,
  NotificationGiftReceived,
  NotificationMarketUpdate,
  NotificationBattleFeedUpdate,
  NotificationObservationUpdate,
  NotificationRefueledBy,
  NotificationRepairedBy,
  SubscribeMarketResponse,
  SubscribeObservationResponse,
  BattleFeedEntry,
  BattleFeedResponse,
  V2GameState,
  V2Location,
} from './generated/openapi/types.gen.ts';
import type { NotificationPayloads, TypedNotificationType } from './generated/notifications.gen.ts';
import type { FleetPush, OkPush } from './push-frames.ts';
import {
  ConnectionClosedError,
  errorFromFrame,
  isTerminalClose,
  retryAfterMsFromClose,
  SpacemoltError,
} from './errors.ts';
import { callHook, notifyListeners, TypedEmitter } from './events/emitter.ts';
import { MarketCache, type MarketBook } from './state/market.ts';
import { ObservationCache, type ObservationView } from './state/observation.ts';
import type {
  GameState,
  MutationAck,
  MutationResult,
  QueryResult,
  InboundFrame,
  RawFrame,
  RegisteredFrame,
  StateSection,
  WelcomeFrame,
} from './protocol.ts';
import { isActionResultFrame, isErrorFrame, isLoggedInFrame, isRegisteredFrame, isWelcomeFrame } from './protocol.ts';
import { isRecord } from './validation.ts';
import { jitteredDelayMs } from './jitter.ts';
import { StateCache } from './state/cache.ts';
import { Correlator } from './transport/correlator.ts';
import { Socket, type WebSocketFactory } from './transport/socket.ts';

/**
 * The `logged_in` frame payload, typed from the server's published
 * `LoggedInPayload` schema: the initial `player`/`ship`/`system`/`poi` view
 * plus login extras like `recent_chat` and `pending_trades`.
 */
export type LoggedInPayload = LoggedInPayloadSchema;

export interface ReconnectOptions {
  /**
   * Max reconnect attempts before giving up and emitting `disconnected`.
   * Default `Infinity` — a real game-server restart is a routine, recurring
   * event (not an edge case) and can legitimately take several minutes; a
   * finite default tuned for a brief network blip (the old default was 10,
   * exhausted in ~3.5 minutes at the default backoff) would abandon the
   * account mid-restart and require manual intervention to reconnect it.
   * Backoff still caps at `maxDelayMs` per attempt, so this never busy-loops.
   * Pass a finite value to restore the old give-up behavior.
   */
  maxRetries?: number;
  /** Base backoff in ms (doubles per attempt). Default 1000. */
  baseDelayMs?: number;
  /** Backoff ceiling in ms. Default 30000. */
  maxDelayMs?: number;
}

/** Info reported to an `onRateLimited` listener — see `Account.onRateLimited`. */
export interface RateLimitedInfo {
  /** The call being retried: `tool.action` for `query`/`mutate`, `'authenticate'` for auth. */
  command: string;
  /** 1-based retry attempt number. */
  attempt: number;
  /** How long this retry is waiting before resending, including jitter. */
  delayMs: number;
}

/** Identity and cancellation for one socket lifetime; never contains credentials. */
export interface TransportAdmissionRequest {
  accountId?: string;
  sessionId: string;
  signal: AbortSignal;
}

export interface SendAdmissionRequest extends TransportAdmissionRequest {
  tool: string;
  action: string;
  requestId: string;
}

export interface AccountOptions {
  /** Optional host scheduling at the actual socket open. Await open() before resolving; honor signal. */
  scheduleOpen?: (request: TransportAdmissionRequest, open: () => Promise<void>) => Promise<void>;
  /** Optional host scheduling at each actual frame send, including auth and retries. Call send() once; honor signal. */
  scheduleSend?: (request: SendAdmissionRequest, send: () => void) => Promise<void>;
  /**
   * Wait for each mutation to settle before sending the next one on this
   * account. Default true. Set false when the caller coordinates overlapping
   * commands; server action limits and rate-limit retries still apply, and
   * each mutation still resolves or rejects with its own final outcome.
   */
  serializeMutations?: boolean;
  /** WebSocket URL of the v2 endpoint. Defaults to the production server. */
  url?: string;
  /** Inject a WebSocket implementation (tests, custom runtimes). */
  webSocketFactory?: WebSocketFactory;
  /**
   * Observe every outbound frame (logging/review). Fires before it is sent.
   * A `spacemolt_auth` frame's `password`, `token`, `registration_code`, or
   * `device_code` (from `login_link_poll`) is replaced with `'[redacted]'`
   * before this fires — the frame actually sent to the server is unaffected.
   */
  onSend?: (frame: InboundFrame) => void;
  /**
   * Observe every parsed inbound frame (logging/review). Fires before
   * routing. A `registered` push's `password` (the account's generated
   * credential), and a `result` frame's `device_code` (`login_link`'s
   * response), are replaced with `'[redacted]'` before this fires — the
   * frame that reaches `register()`'s/the correlator's own resolution is
   * unaffected.
   */
  onReceive?: (frame: RawFrame) => void;
  /**
   * After authenticating, issue a `get_status` query to seed the local state
   * cache with the canonical full state. Default `true`. Disable to avoid the
   * extra round-trip; the cache then fills from the first mutation delta.
   */
  seedState?: boolean;
  /**
   * Auto-reconnect + re-auth on an unexpected disconnect. Requires
   * `credentials`. Off unless enabled. Never reconnects after a deliberate
   * `close()`, a `session_replaced` (4001), or an `auth_timeout` (4002).
   */
  reconnect?: boolean | ReconnectOptions;
  /**
   * Supplies credentials for re-auth on reconnect. `login_token` credentials
   * are single-use and can't reconnect; `clerk` credentials re-mint a fresh
   * token each time, so they reconnect cleanly.
   */
  credentials?: () => AuthCredentials | Promise<AuthCredentials>;
  /** Inject a `fetch` implementation, used by `clerk` auth (tests, runtimes). */
  fetchImpl?: typeof fetch;
  /** Max automatic retries when a command is `rate_limited`. Default 5. */
  maxRateLimitRetries?: number;
  /**
   * Shared per-IP backoff deadline (epoch ms). A `per_ip` rate limit moves it to
   * `retry_after`, and every account given the same object holds all of its
   * sends until then. `SpacemoltClient` shares one across its accounts.
   */
  ipBackoff?: { until: number };
  /** Stable id this account is managed under (e.g. the credential-store key / username). Exposed as `account.id`. */
  id?: string;
  /**
   * How long to wait for the server's `welcome` frame and for a
   * `logged_in`/error response to an auth attempt, before giving up. Default
   * 15000 (15s — see `SpacemoltClientOptions.connectTimeoutMs` for why this
   * exists).
   */
  connectTimeoutMs?: number;
  /**
   * How long to wait for a query's response before giving up. Queries
   * resolve synchronously server-side (no game-tick delay, unlike
   * mutations) — per the game's own design there's no legitimate reason for
   * one to take long, so unlike mutations (which can legitimately take
   * minutes, e.g. a travel/jump's transit time) it's safe to bound these.
   * Default 15000 (15s).
   */
  queryTimeoutMs?: number;
  /**
   * How long to wait, after a mutation's pending ack arrives, for its final
   * `action_result`/`action_error` outcome before giving up, for the two
   * commands whose transit time is distance-based and can legitimately span
   * many ticks: `jump` and `travel`. Every other mutation settles on the same
   * tick it was queued on (per the game's own design — see
   * `fastMutationTimeoutMs`) and uses that much shorter bound instead.
   * Without this, a single silently-dropped outcome frame hangs forever AND
   * wedges every subsequent mutation on this account behind it (mutations
   * are serialized per account by default, see `serializeMutations`). Default
   * 600000 (10 minutes).
   */
  mutationTimeoutMs?: number;
  /**
   * How long to wait, after a mutation's pending ack arrives, for its final
   * outcome — for every mutation except `jump`/`travel` (see
   * `mutationTimeoutMs`). These settle within the same tick they were queued
   * on, so there's no legitimate reason for one to take anywhere near as long
   * as a transit; bounding them tightly turns a dropped outcome frame into a
   * fast, visible failure instead of a many-minute stall each retry cycle.
   * Kept well above one tick (default 180000 — 3 minutes, ~18 ticks at the
   * game's 10s tick rate) so a merely-slow tick or a `rate_limited` resend
   * can't trip it. Default 180000 (3 minutes).
   */
  fastMutationTimeoutMs?: number;
}

/**
 * Mutations whose outcome can legitimately arrive many ticks after the ack —
 * transit time is distance-based, not fixed. Every other mutation resolves
 * within the same tick it was queued on and uses `fastMutationTimeoutMs`
 * instead of the far more generous `mutationTimeoutMs`.
 */
const TRANSIT_ACTIONS: ReadonlySet<string> = new Set(['spacemolt/jump', 'spacemolt/travel']);

/**
 * Location fields any arrival push invalidates. Fleet pushes patch the cached
 * location rather than replacing it, so everything the move invalidates has to
 * be cleared explicitly: the transit fields written while in flight, which
 * would otherwise outlive the transit they describe; `docked_at`, since
 * arriving anywhere means no longer docked (cleared to `null`, which is how
 * the server itself reports undocked); and the POI-scoped presence and
 * resource data, which describes the POI just left. All of it refills from
 * `reconcileFleetState`'s snapshot — reporting the previous POI's contents as
 * if they were still around the ship is worse than reporting nothing until it
 * lands.
 *
 * The system-level fields are *not* cleared here: an `arrived` push is
 * intra-system travel, so system, connections, empire and security status
 * still describe where the ship is. A jump is the other case — see
 * `ARRIVED_IN_NEW_SYSTEM`.
 */
const ARRIVED: Partial<V2Location> = {
  docked_at: null,
  in_transit: false,
  transit_type: undefined,
  transit_arrival_tick: undefined,
  transit_dest_system_id: undefined,
  transit_dest_system_name: undefined,
  transit_dest_poi_id: undefined,
  transit_dest_poi_name: undefined,
  transit_bearing: undefined,
  transit_x: undefined,
  transit_y: undefined,
  transit_ticks_elapsed: undefined,
  void_message: undefined,
  poi_name: undefined,
  poi_type: undefined,
  resources: undefined,
  star_sightings: undefined,
  nearby_players: undefined,
  nearby_player_count: undefined,
  nearby_prizes: undefined,
  nearby_prize_count: undefined,
  nearby_pirates: undefined,
  nearby_pirate_count: undefined,
  nearby_empire_npcs: undefined,
  nearby_empire_npc_count: undefined,
  nearby_leviathans: undefined,
  nearby_repeaters: undefined,
  poi_hazard: undefined,
  offline_collapsed: undefined,
  unknown_signature: undefined,
};

/**
 * Additionally, the system-level fields a jump invalidates. Crossing systems
 * makes connections, empire and security status describe the system just left,
 * and the arrival push cannot refresh them: `apiresponses.JumpResponse` carries
 * only `system`, `system_id`, `from_system` and the XP fields. Serving the
 * origin's values under the destination's `system_id` is worse than serving
 * nothing — a consumer picking its next jump from `connections` would get a
 * plausible, wrong adjacency list rather than an obvious gap. They refill from
 * `reconcileFleetState`'s snapshot.
 */
const ARRIVED_IN_NEW_SYSTEM: Partial<V2Location> = {
  ...ARRIVED,
  system_name: undefined,
  connections: undefined,
  frontier_tier: undefined,
  empire: undefined,
  security_status: undefined,
};

/**
 * Location fields a transit-start push invalidates, mirroring `ARRIVED` in the
 * other direction. Leaving a POI drops everything POI-scoped, and the server
 * reports the ship's position as empty strings while it is between POIs — so
 * clear them the same way it does, or `refresh()` reports a drift that is only
 * a difference in how the two sides spell "nowhere".
 *
 * The transit fields `ARRIVED` clears are re-set by each caller after the
 * spread, since only the caller knows the destination and arrival tick.
 */
const DEPARTED: Partial<V2Location> = { ...ARRIVED, poi_id: '', poi_name: '', poi_type: '' };

/**
 * Additionally, the system-level fields a jump invalidates. A jump leaves
 * normal space entirely: the server reports no system at all until arrival.
 */
const DEPARTED_SYSTEM: Partial<V2Location> = { ...ARRIVED_IN_NEW_SYSTEM, ...DEPARTED, system_id: '', system_name: '' };

export interface RegisterParams {
  username: string;
  empire: string;
  registration_code?: string;
}

export interface RegisterResult {
  /** 256-bit hex credential — store it; it cannot be recovered. */
  password: string;
  player_id: string;
  /** Full initial game state from the following `logged_in` frame. */
  state: LoggedInPayload;
}

interface PendingAuth {
  onLoggedIn: (payload: LoggedInPayload, registered?: RegisteredFrame['payload']) => void;
  /** `Error`, not `SpacemoltError` specifically — a close carries a `ConnectionClosedError` (code + reason), not a server-reported error. */
  onError: (err: Error) => void;
  registered?: RegisteredFrame['payload'];
}

const DEFAULT_URL = 'wss://game.spacemolt.com/ws/v2';
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_MUTATION_TIMEOUT_MS = 600_000;
const DEFAULT_FAST_MUTATION_TIMEOUT_MS = 180_000;

export const delay = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });

/** Rejects with a `connect_timeout` `SpacemoltError` if `promise` doesn't settle within `ms`. */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new SpacemoltError('connect_timeout', message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Run `op` through an optional host scheduler. The host must run `op` exactly
 * once. A skipped or repeated call fails closed instead of leaving a request
 * without a deadline. A host error after `op` succeeded is logged, because the
 * socket work already happened and reporting it as a failure would be false.
 */
async function admit<R, T>(
  schedule: ((request: R, op: () => T) => Promise<void>) | undefined,
  request: R,
  op: () => T,
  label: string,
): Promise<void> {
  if (!schedule) {
    await op();
    return;
  }
  let called = false;
  let done = false;
  let failure: unknown;
  const once = (): T => {
    if (called) throw new Error(`${label} was called more than once`);
    called = true;
    try {
      const result = op();
      if (!(result instanceof Promise)) {
        done = true;
        return result;
      }
      return result.then(
        () => {
          done = true;
        },
        (err: unknown) => {
          failure = err;
          throw err;
        },
      ) as T;
    } catch (err) {
      failure = err;
      throw err;
    }
  };
  try {
    await schedule(request, once);
  } catch (err) {
    if (!done) throw err;
    console.warn(`[spacemolt] ${label} scheduler threw after it ran: ${err}`);
  }
  if (!done) throw failure ?? new Error(`${label} scheduler resolved without running it`);
}

/** `AbortSignal.any` for runtimes that lack it (Safari before 17.4). */
function anySignal(signals: AbortSignal[]): AbortSignal {
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

function normalizeReconnect(opt: AccountOptions['reconnect']): Required<ReconnectOptions> | null {
  if (!opt) return null;
  const o = typeof opt === 'object' ? opt : {};
  return {
    maxRetries: o.maxRetries ?? Number.POSITIVE_INFINITY,
    baseDelayMs: o.baseDelayMs ?? 1000,
    maxDelayMs: o.maxDelayMs ?? 30000,
  };
}

/** Parse a retry interval from a `rate_limited` error (ms). */
function retryAfterMs(err: SpacemoltError): number {
  const retryAfter = err.details?.retry_after;
  const fromDetails = typeof retryAfter === 'number' ? retryAfter : undefined;
  const match = err.message.match(/retry in (\d+)\s*second/i);
  const seconds = fromDetails ?? (match ? Number(match[1]) : undefined);
  return Math.max(250, (seconds ?? 1) * 1000);
}

/** Payload field names carrying a secret in a `spacemolt_auth` frame — never handed to `onSend` unredacted. */
const AUTH_SECRET_PAYLOAD_FIELDS = new Set(['password', 'token', 'registration_code', 'device_code']);

/**
 * Redacts secret fields from a `spacemolt_auth` frame before it reaches
 * `onSend` — `register`/`login`/`login_token` payloads carry a password,
 * token, or registration code, and `login_link_poll` carries the device code
 * (whoever holds it gets the session once the human approves, so it's a
 * credential too). Other fields (e.g. `username`) are left as-is so a log is
 * still useful. Frames for every other tool pass through untouched; the
 * frame actually sent to the socket is never modified.
 */
function redactForOnSend(frame: InboundFrame): InboundFrame {
  if (frame.tool !== 'spacemolt_auth' || !isRecord(frame.payload)) return frame;
  let redacted: Record<string, unknown> | undefined;
  for (const field of AUTH_SECRET_PAYLOAD_FIELDS) {
    if (field in frame.payload) {
      redacted ??= { ...frame.payload };
      redacted[field] = '[redacted]';
    }
  }
  return redacted ? { ...frame, payload: redacted } : frame;
}

/**
 * Redacts secrets from an inbound frame before it reaches `onReceive` —
 * mirrors `redactForOnSend`, but for the two pushes that carry a secret
 * inbound: the `registered` frame's generated `password`, and a `result`
 * frame's `device_code` (`login_link`'s response carries a fresh one, in both
 * `structuredContent.device_code` and, when present, the same value inlined
 * in the rendered `result` text). Keyed off the field name rather than the
 * command, so it applies to any `result` frame that happens to carry one,
 * not a hand-maintained command list. The real frame (with the real secret)
 * is still what routes to `pendingAuth`/`register()`/the correlator.
 */
function redactForOnReceive(frame: RawFrame): RawFrame {
  if (frame.type === 'registered' && isRecord(frame.payload) && 'password' in frame.payload) {
    return { ...frame, payload: { ...frame.payload, password: '[redacted]' } };
  }
  if (frame.type === 'result' && isRecord(frame.payload)) {
    const { structuredContent } = frame.payload;
    if (
      isRecord(structuredContent) &&
      typeof structuredContent.device_code === 'string' &&
      structuredContent.device_code
    ) {
      const code = structuredContent.device_code;
      const result =
        typeof frame.payload.result === 'string' && frame.payload.result.includes(code)
          ? frame.payload.result.split(code).join('[redacted]')
          : frame.payload.result;
      return {
        ...frame,
        payload: { ...frame.payload, result, structuredContent: { ...structuredContent, device_code: '[redacted]' } },
      };
    }
  }
  return frame;
}

function isFullState(snapshot: V2GameState): snapshot is V2GameState & { location: V2Location } {
  return isRecord(snapshot.player) && isRecord(snapshot.location);
}

function requireStructuredContent<T>(result: QueryResult<T>, command: string): T {
  if (result.structuredContent === undefined) {
    throw new SpacemoltError('invalid_response', `${command} returned no structured content`);
  }
  return result.structuredContent;
}

/** A battle category that `subscribeBattles()` can be narrowed to. */
export type BattleCategory = NonNullable<SpacemoltBattleSubscribeParams['categories']>[number];

export class Account {
  private socket!: Socket;
  private readonly scheduleOpen?: AccountOptions['scheduleOpen'];
  private readonly scheduleSend?: AccountOptions['scheduleSend'];
  private transportAbort!: AbortController;
  private sessionId!: string;
  private readonly correlator = new Correlator();
  private readonly cache = new StateCache();
  private readonly emitter = new TypedEmitter();
  private readonly marketCache = new MarketCache();
  private readonly observationCache = new ObservationCache();
  private readonly seedState: boolean;
  private readonly url: string;
  private readonly webSocketFactory?: WebSocketFactory;
  private readonly onSend?: (frame: InboundFrame) => void;
  private readonly onReceive?: (frame: RawFrame) => void;
  private readonly reconnectConfig: Required<ReconnectOptions> | null;
  private readonly credentialsProvider?: () => AuthCredentials | Promise<AuthCredentials>;
  private readonly fetchImpl?: typeof fetch;
  private readonly maxRateLimitRetries: number;
  private readonly ipBackoff: { until: number };
  private readonly connectTimeoutMs: number;
  private readonly queryTimeoutMs: number;
  private readonly mutationTimeoutMs: number;
  private readonly fastMutationTimeoutMs: number;
  private readonly _id: string | undefined;
  private requestSeq = 0;

  private _welcome: WelcomeFrame['payload'] | null = null;
  private _authenticated = false;
  // True only for `reconnectOnce`'s socket-swap-to-re-auth window — see there.
  /** How many `reconnectOnce` calls are mid-swap; a count, so overlapping calls can't lift each other's guard. */
  private reconnectsPending = 0;
  private _loginPayload: LoggedInPayload | null = null;
  private _currentTick = 0;
  private _commands: Commands | null = null;
  private welcomeWaiter: { resolve: (w: WelcomeFrame['payload']) => void; reject: (err: Error) => void } | null = null;
  private pendingAuth: PendingAuth | null = null;
  private readonly stateListeners = new Set<(changed: StateSection[]) => void>();

  // resilience state
  private userClosing = false;
  private reconnecting = false;
  /** The close seen on the current reconnect attempt's socket, if any — the loop reads it to decide whether the attempt really succeeded. */
  private attemptClose: ConnectionClosedError | null = null;
  private mutationLane: Promise<unknown> = Promise.resolve();
  private readonly serializeMutations: boolean;
  /** Canonical base ID to the station POI alias, if supplied when subscribing. */
  private readonly subscribedMarkets = new Map<string, string | undefined>();
  private marketDock: string | undefined;
  private dockRevision = 0;
  private observationRevision = 0;
  private observationActiveScanState = false;
  /** The battle feed while subscribed: the categories asked for, and the battles in progress by battle ID. */
  private battleFeed: { categories?: BattleCategory[]; battles: Map<string, BattleFeedEntry> } | null = null;
  private readonly reconnectedListeners = new Set<() => void>();
  private readonly reconnectingListeners = new Set<(attempt: number) => void>();
  private readonly disconnectedListeners = new Set<(err: ConnectionClosedError) => void>();
  private readonly rateLimitedListeners = new Set<(info: RateLimitedInfo) => void>();

  constructor(opts: AccountOptions = {}) {
    this.serializeMutations = opts.serializeMutations ?? true;
    this.scheduleOpen = opts.scheduleOpen;
    this.scheduleSend = opts.scheduleSend;
    this.seedState = opts.seedState ?? true;
    this.url = opts.url ?? DEFAULT_URL;
    this.webSocketFactory = opts.webSocketFactory;
    this.onSend = opts.onSend;
    this.onReceive = opts.onReceive;
    this.credentialsProvider = opts.credentials;
    this.fetchImpl = opts.fetchImpl;
    this.maxRateLimitRetries = opts.maxRateLimitRetries ?? 5;
    this.ipBackoff = opts.ipBackoff ?? { until: 0 };
    this.connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.queryTimeoutMs = opts.queryTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.mutationTimeoutMs = opts.mutationTimeoutMs ?? DEFAULT_MUTATION_TIMEOUT_MS;
    this.fastMutationTimeoutMs = opts.fastMutationTimeoutMs ?? DEFAULT_FAST_MUTATION_TIMEOUT_MS;
    this._id = opts.id;
    this.reconnectConfig = normalizeReconnect(opts.reconnect);
    this.makeSocket();

    // Keep the subscription caches current as their pushes arrive. Registered
    // before any user listener so the cache is updated first.
    this.emitter.on<NotificationMarketUpdate>('market_update', (payload) => {
      // A late delta cannot restore a dropped book without its baseline.
      if (this.subscribedMarkets.has(payload.base_id)) this.marketCache.applyUpdate(payload);
    });
    this.emitter.on<NotificationObservationUpdate>('observation_update', (payload) => {
      if (this.observation()?.poi_id !== payload.poi_id) return;
      if (payload.ended) {
        this.clearObservation();
        return;
      }
      this.observationCache.applyUpdate(payload);
      // The server turns the costed active tier off on its own (fuel runs out)
      // and reports it here; a reconnect must not re-arm a tier that lapsed.
      if (payload.active_scan === false) this.observationActiveScanState = false;
      this.bridgeObservationToLocation(payload);
    });
    this.emitter.on<NotificationBattleFeedUpdate>('battle_feed_update', ({ updates }) => {
      for (const { event, battle } of updates) {
        if (event === 'ended') this.battleFeed?.battles.delete(battle.battle_id);
        else this.battleFeed?.battles.set(battle.battle_id, battle);
      }
    });
    // Other players can change this account's state without a delta. Only
    // gifts carry a credit increment. A completed trade reports the balance.
    this.emitter.on<NotificationGiftReceived>('gift_received', (payload) => {
      const credits = this.cache.credits;
      if (typeof payload.credits === 'number' && credits !== undefined) {
        this.patchFromPush('player', { credits: credits + payload.credits });
      }
    });
    this.emitter.on<NotificationPayloads['trade_complete']>('trade_complete', ({ your_credits }) => {
      if (typeof your_credits === 'number' && Number.isSafeInteger(your_credits) && your_credits >= 0) {
        const changed = this.cache.seed({ credits: your_credits }, this.cache.beginRead(), true);
        if (changed.length) this.emitStateChange(changed);
      }
    });
    this.emitter.on<NotificationRefueledBy>('refueled_by', (payload) => {
      if (typeof payload.fuel_now === 'number' && typeof payload.fuel_max === 'number') {
        this.patchFromPush('ship', { fuel: payload.fuel_now, max_fuel: payload.fuel_max });
      }
    });
    this.emitter.on<NotificationRepairedBy>('repaired_by', (payload) => {
      if (typeof payload.hull === 'number' && typeof payload.max_hull === 'number') {
        this.patchFromPush('ship', { hull: payload.hull, max_hull: payload.max_hull });
      }
    });
    // The server can drop or engage the cloak without a command.
    this.emitter.on<NotificationPayloads['cloak']>('cloak', ({ enabled }) => {
      if (typeof enabled === 'boolean') this.patchFromPush('player', { is_cloaked: enabled });
    });
  }

  private patchFromPush<S extends StateSection>(section: S, patch: Partial<GameState[S]>): void {
    const changed = this.cache.patchSection(section, patch);
    if (!changed.length) return;
    this.emitStateChange(changed);
  }

  private makeSocket(): void {
    this.transportAbort?.abort(new ConnectionClosedError('socket replaced'));
    this.transportAbort = new AbortController();
    // randomUUID exists only in secure contexts; a plain-http page has no such method.
    this.sessionId =
      globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    // A replaced socket can still fire events: a ws.close() against an
    // unresponsive peer reports its close event late, after reconnectOnce has
    // moved on. Only the current socket may touch account state, or that late
    // close fails the live connection's requests and tears it down.
    const socket = new Socket({ url: this.url, webSocketFactory: this.webSocketFactory });
    socket.onFrame = (frame) => {
      if (this.socket === socket) this.routeFrame(frame);
    };
    socket.onClose = (err) => {
      if (this.socket === socket) this.handleClose(err);
    };
    this.socket = socket;
  }

  /** Live view of the cached game state. Treat as read-only. */
  get state(): Readonly<GameState> {
    return this.cache.snapshot();
  }

  /** The id this account is managed under (store key / username), if any. */
  get id(): string | undefined {
    return this._id;
  }

  get player(): GameState['player'] {
    return this.cache.player;
  }
  get ship(): GameState['ship'] {
    return this.cache.ship;
  }
  get location(): GameState['location'] {
    return this.cache.location;
  }
  get cargo(): GameState['cargo'] {
    return this.cache.cargo;
  }
  get skills(): GameState['skills'] {
    return this.cache.skills;
  }
  /**
   * Active intact-ship recovery operations assigned to this account, including
   * prizes in transit or stalled outside the current POI. Refreshed by the
   * deltas of this account's own prize commands (`claim_prize`,
   * `service_prize`) and by `refresh()`; the `prize_update`/`ship_captured`
   * pushes carry no delta, so listen for those via `on(...)` if you need to
   * react as they land.
   */
  get prizeRecoveries(): GameState['prize_recoveries'] {
    return this.cache.prizeRecoveries;
  }
  get credits(): number | undefined {
    return this.cache.credits;
  }
  /** True when a tick-deferred action is queued for this account. */
  get hasPendingAction(): boolean {
    return this.cache.hasPendingAction;
  }

  /** The raw `logged_in` payload from the last successful auth (login extras). */
  get loginPayload(): LoggedInPayload | null {
    return this._loginPayload;
  }

  /**
   * Typed, generated command facade grouped by tool:
   * `account.commands.spacemolt.jump({ id: 'sol' })`,
   * `account.commands.spacemolt_market.view_market({ item_id: 'iron_ore' })`.
   * Each method dispatches through `send`, so pacing and the state cache apply.
   */
  get commands(): Commands {
    if (!this._commands) {
      this._commands = buildCommands((tool, action, payload, requestId) => this.send(tool, action, payload, requestId));
    }
    return this._commands;
  }

  /** The server's `welcome` payload, available after `connect()` resolves. */
  get welcome(): WelcomeFrame['payload'] | null {
    return this._welcome;
  }

  /**
   * Highest game tick observed on this connection — from `welcome`
   * (`current_tick`) and every subsequent tick-bearing frame (`action_result`,
   * `action_error`, and push notifications that carry a numeric `tick`).
   * 0 until the welcome arrives. There is no per-tick server push; between
   * observations, extrapolate with `welcome.tick_rate` if needed.
   */
  get currentTick(): number {
    return this._currentTick;
  }

  private observeTick(tick: unknown): void {
    if (typeof tick === 'number' && tick > this._currentTick) this._currentTick = tick;
  }

  get authenticated(): boolean {
    return this._authenticated;
  }

  /** Whether this account watches at least one station's market. */
  get marketSubscribed(): boolean {
    return this.subscribedMarkets.size > 0;
  }

  /** Whether `subscribeObservation()` is currently active — see `marketSubscribed`. */
  get observationSubscribed(): boolean {
    return this.observation() !== null;
  }

  /**
   * Whether the active watch runs the active sensor sweep: the flag passed to
   * `subscribeObservation()`, cleared when an `observation_update` reports the
   * server turned the sweep off. A reconnect resubscribes with this value.
   */
  get observationActiveScan(): boolean {
    return this.observationActiveScanState;
  }

  /** Whether `subscribeBattles()` is currently active. */
  get battlesSubscribed(): boolean {
    return this.battleFeed !== null;
  }

  /** Open the connection and resolve once the `welcome` frame arrives. */
  connect(): Promise<WelcomeFrame['payload']> {
    return this.open();
  }

  private async open(): Promise<WelcomeFrame['payload']> {
    // Capture the socket this attempt belongs to — `reconnectOnce` can swap
    // in a new one (`makeSocket`) while this call is still waiting for
    // welcome (its waiter gets rejected by `failPendingWork`, which runs
    // before the swap resolves). The catch below must only ever touch state
    // that still belongs to this attempt, or it closes the NEW socket while
    // it's mid-connect — a real WebSocket closed while connecting fails the
    // connection outright.
    const socket = this.socket;
    this._welcome = null;
    const signal = this.transportAbort.signal;
    // Only await when held: tests and hosts rely on the socket opening synchronously.
    if (this.ipBackoff.until > Date.now()) await this.waitForIpBackoff(signal);
    await admit(
      this.scheduleOpen,
      { accountId: this._id, sessionId: this.sessionId, signal },
      () => {
        this.assertTransport(socket, signal);
        return socket.connect();
      },
      'scheduleOpen open()',
    );
    if (this._welcome) return this._welcome;
    let waiter: { resolve: (w: WelcomeFrame['payload']) => void; reject: (err: Error) => void } | undefined;
    const waitForWelcome = new Promise<WelcomeFrame['payload']>((resolve, reject) => {
      waiter = { resolve, reject };
      this.welcomeWaiter = waiter;
    });
    try {
      return await withTimeout(
        waitForWelcome,
        this.connectTimeoutMs,
        `No welcome frame received within ${this.connectTimeoutMs}ms`,
      );
    } catch (err) {
      // Give up on this connection attempt rather than leaving a socket open
      // that's never going to complete the handshake — but only if `socket`
      // and `waiter` are still the live ones; a newer attempt may already
      // have replaced both.
      if (waiter && this.welcomeWaiter === waiter) this.welcomeWaiter = null;
      if (this.socket === socket) socket.close();
      throw err;
    }
  }

  /** Register a new account; resolves with the generated credentials + state. */
  async register(params: RegisterParams): Promise<RegisterResult> {
    let authEntry: PendingAuth | undefined;
    const registerPromise = new Promise<RegisterResult>((resolve, reject) => {
      const accepted = this.beginAuth((state, registered) => {
        if (!registered) {
          reject(new SpacemoltError('missing_credentials', 'register succeeded but no credentials frame was received'));
          return;
        }
        resolve({ password: registered.password, player_id: registered.player_id, state });
      }, reject);
      // Capture the exact entry `beginAuth` created — identity, not just
      // "accepted" — so the catch below can't clobber a newer exchange's
      // entry (e.g. one `reconnectOnce` started) that happens to occupy
      // `pendingAuth` by the time this call's timeout/error fires.
      if (accepted) authEntry = this.pendingAuth ?? undefined;
    });
    // A close can reject auth while the host is still scheduling the send.
    void registerPromise.catch(() => {});
    let result: RegisterResult;
    try {
      if (authEntry) await this.sendFrame('spacemolt_auth', 'register', { ...params }, this.nextRequestId());
      result = await withTimeout(
        registerPromise,
        this.connectTimeoutMs,
        `No register response received within ${this.connectTimeoutMs}ms`,
      );
    } catch (err) {
      // Only clear `pendingAuth` if it's still the entry this call created —
      // a rejected `beginAuth` (another exchange already in flight) never
      // touched it, and a newer exchange may have replaced it since.
      if (authEntry && this.pendingAuth === authEntry) this.pendingAuth = null;
      throw err;
    }
    this._loginPayload = result.state;
    await this.maybeSeedState();
    return result;
  }

  /** Authenticate an existing account with username + password. */
  login(params: { username: string; password: string }): Promise<LoggedInPayload> {
    return this.authExchange('login', { ...params });
  }

  /** Authenticate with a short-lived single-use token (web/Clerk path). */
  loginToken(token: string): Promise<LoggedInPayload> {
    return this.authExchange('login_token', { token });
  }

  /**
   * Authenticate from a stored `AuthCredentials` (dispatches by kind).
   * Auto-retries on `rate_limited` (waiting the server's interval) — for
   * `clerk` credentials each retry mints a fresh ws-token, so a transient
   * rejection doesn't waste a single-use token.
   */
  authenticate(creds: AuthCredentials): Promise<void> {
    return this.withRateLimitRetry('authenticate', () => this.authenticateOnce(creds));
  }

  private async authenticateOnce(creds: AuthCredentials): Promise<void> {
    switch (creds.kind) {
      case 'login':
        await this.login({ username: creds.username, password: creds.password });
        return;
      case 'login_token':
        await this.loginToken(creds.token);
        return;
      case 'clerk': {
        // Mint a fresh single-use WS token from the Clerk key, then log in with
        // it. Re-runs on every reconnect and every rate-limit retry, so each
        // attempt gets its own token.
        const token = await mintWsToken({
          httpBaseUrl: creds.httpBaseUrl,
          apiKey: creds.apiKey,
          playerId: creds.playerId,
          fetchImpl: Object.assign(
            (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
              (this.fetchImpl ?? fetch)(input, {
                ...init,
                signal: anySignal([
                  this.transportAbort.signal,
                  AbortSignal.timeout(this.connectTimeoutMs),
                  ...(init?.signal ? [init.signal] : []),
                ]),
              }),
            { preconnect: (this.fetchImpl ?? fetch).preconnect },
          ),
        });
        await this.loginToken(token);
        return;
      }
      case 'register':
        await this.register({
          username: creds.username,
          empire: creds.empire,
          registration_code: creds.registration_code,
        });
        return;
    }
  }

  /**
   * Re-seed the cache from the canonical full state (`get_status`). Returns the
   * cached state. Called automatically after auth unless `seedState` is false.
   */
  async refresh(): Promise<Readonly<GameState>> {
    const result = await this.commands.spacemolt.get_status();
    if (!isFullState(requireStructuredContent(result, 'spacemolt/get_status'))) {
      throw new SpacemoltError('invalid_response', 'spacemolt/get_status returned incomplete state');
    }
    return this.cache.snapshot();
  }

  private applyStateRead(snapshot: V2GameState, order: number, partial: boolean): void {
    if (partial) {
      const { ship, modules, cargo, credits } = snapshot;
      snapshot = {};
      if (isRecord(ship)) snapshot.ship = ship;
      if (Array.isArray(modules)) snapshot.modules = modules;
      if (Array.isArray(cargo)) snapshot.cargo = cargo;
      if (typeof credits === 'number') snapshot.credits = credits;
    } else {
      // A full read clears omitted sections. An incomplete response must not wipe the cache.
      if (!isFullState(snapshot)) return;
      snapshot = { ...snapshot, location: this.withObservation(snapshot.location) };
    }
    const changed = this.cache.seed(snapshot, order, partial);
    if (changed.includes('location')) this.checkSubscriptionsAgainstLocation();
    if (changed.length) this.emitStateChange(changed);
  }

  /**
   * Register a listener fired with the sections that changed on each update.
   * Multiple listeners may be registered; returns an unsubscribe function.
   */
  onStateChange(listener: (changed: StateSection[]) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  private emitStateChange(changed: StateSection[]): void {
    notifyListeners(this.stateListeners, 'onStateChange', changed);
  }

  /** Log out, releasing the connection's authenticated session. */
  async logout(): Promise<void> {
    await this.query('spacemolt_auth', 'logout');
    this._authenticated = false;
  }

  /**
   * Run a read-only command; resolves synchronously with the result.
   * Auto-retries on `rate_limited` (waiting the server's interval). Bounded
   * by `queryTimeoutMs` — unlike a mutation, a query has no legitimate reason
   * to take long, so a response that never arrives (the server silently
   * drops it rather than erroring) fails cleanly instead of hanging forever.
   */
  query(tool: string, action: string, payload?: Record<string, unknown>, requestId?: string): Promise<QueryResult> {
    const partial = action === 'get_cargo' || action === 'get_ship';
    const stateRead = tool === 'spacemolt' && (partial || action === 'get_status' || action === 'get_state');
    return this.withRateLimitRetry(`${tool}.${action}`, async () => {
      const id = this.claimRequestId(requestId);
      // Apply the read before the next frame, even in a batch with an additive push.
      let order: number | undefined;
      let watchRevision: number | undefined;
      const promise = this.correlator.awaitQuery(id, (result) => {
        if (order !== undefined && result.structuredContent) {
          this.applyStateRead(result.structuredContent, order, partial);
        } else if (tool === 'spacemolt_market') {
          // Seed watches in wire order. A delta or final update can follow in the same batch.
          const baseId = typeof payload?.base_id === 'string' ? payload.base_id : undefined;
          if (action === 'subscribe_market' && watchRevision === this.dockRevision) this.seedMarket(result, baseId);
          else if (action === 'unsubscribe_market') this.dropMarkets(baseId);
        } else if (tool === 'spacemolt' && action === 'subscribe_observation') {
          if (watchRevision === this.observationRevision) this.seedObservation(result, payload?.active_scan === true);
        } else if (tool === 'spacemolt' && action === 'unsubscribe_observation') this.clearObservation();
        else if (tool === 'spacemolt_battle' && action === 'subscribe') this.seedBattles(result, payload?.categories);
        else if (tool === 'spacemolt_battle' && action === 'unsubscribe') this.battleFeed = null;
      });
      void promise.catch(() => {});
      try {
        // Order reads at the actual send, after pacing and on each retry.
        await this.sendFrame(tool, action, payload, id, () => {
          if (action === 'subscribe_market') watchRevision = this.dockRevision;
          if (action === 'subscribe_observation') watchRevision = this.observationRevision;
          if (!stateRead) return;
          // Only an untargeted ship read is guaranteed to describe the active ship.
          if (action === 'get_ship' && payload && Object.values(payload).some((value) => value !== undefined)) return;
          order = this.cache.beginRead();
        });
        return await withTimeout(
          promise,
          this.queryTimeoutMs,
          `No response to ${tool}/${action} within ${this.queryTimeoutMs}ms`,
        );
      } catch (err) {
        this.correlator.cancel(id);
        throw err;
      }
    });
  }

  /**
   * Run a mutation; resolves when the action executes on a later tick (after
   * the immediate pending ack). `onAck` fires when the pending ack arrives.
   *
   * Mutations are serialized per account by default — the next is sent only
   * after the previous settles — because the server queues one action per tick and
   * rejects a concurrent mutation with `action_pending`. Also auto-retries on
   * `rate_limited`.
   *
   * Bounded in two phases (see `awaitMutationWithTimeout`) rather than left
   * unbounded: a dropped outcome frame should fail cleanly, not hang this
   * call (and every mutation queued behind it on this account) forever. Only
   * `jump`/`travel` (`TRANSIT_ACTIONS`) get the generous `mutationTimeoutMs`;
   * every other mutation — `mine`, `craft`, etc. — settles within the tick it
   * was queued on and gets the much shorter `fastMutationTimeoutMs`.
   */
  mutate(
    tool: string,
    action: string,
    payload?: Record<string, unknown>,
    onAck?: (ack: MutationAck) => void,
    requestId?: string,
  ): Promise<MutationResult> {
    const mutationTimeoutMs = TRANSIT_ACTIONS.has(`${tool}/${action}`)
      ? this.mutationTimeoutMs
      : this.fastMutationTimeoutMs;
    return this.enqueueMutation(() =>
      this.withRateLimitRetry(`${tool}.${action}`, () => {
        const id = this.claimRequestId(requestId);
        return this.awaitMutationWithTimeout(
          id,
          mutationTimeoutMs,
          (beforeSend) => this.sendFrame(tool, action, payload, id, beforeSend),
          onAck,
        );
      }),
    );
  }

  /**
   * Waits for a mutation's outcome with two-phase timeout protection. The
   * pending ack (`result` frame) is a synchronous validation step with no
   * game-tick delay — like a query, there's no legitimate reason for it to be
   * missing, so it's bounded by `queryTimeoutMs`. Once the ack arrives, the
   * final `action_result`/`action_error` can legitimately take many ticks for
   * a transit mutation, so that phase gets the caller-supplied
   * `mutationTimeoutMs` (either the long transit bound or the short
   * same-tick bound — see `mutate`) instead. Either phase timing out cancels
   * the correlator entry — otherwise a truly-dropped response would wedge
   * every later mutation on this account behind it forever (see
   * `enqueueMutation`).
   */
  private awaitMutationWithTimeout(
    requestId: string,
    mutationTimeoutMs: number,
    send: (beforeSend: () => void) => Promise<void>,
    onAck?: (ack: MutationAck) => void,
  ): Promise<MutationResult> {
    return new Promise<MutationResult>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const arm = (ms: number, message: string): void => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          this.correlator.cancel(requestId);
          reject(new SpacemoltError('mutation_timeout', message));
        }, ms);
      };

      this.correlator
        .awaitMutation(requestId, (ack) => {
          arm(mutationTimeoutMs, `No action_result for mutation ${requestId} within ${mutationTimeoutMs}ms of its ack`);
          onAck?.(ack);
        })
        .then(
          (value) => {
            if (timer) clearTimeout(timer);
            resolve(value);
          },
          (err: unknown) => {
            if (timer) clearTimeout(timer);
            reject(err instanceof Error ? err : new Error(String(err)));
          },
        );
      // Send last, so the entry and timer exist before any response can
      // arrive — and undo both if a closed socket throws, or this promise is
      // orphaned with a live timer and rejects into nothing.
      void send(() =>
        arm(this.queryTimeoutMs, `No response to mutation ${requestId} within ${this.queryTimeoutMs}ms`),
      ).catch((err: unknown) => {
        if (timer) clearTimeout(timer);
        this.correlator.cancel(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  /**
   * Run a command, dispatching to `query`/`mutate` based on the spec's
   * `x-is-mutation` classification. Unknown commands are treated as queries.
   */
  send(
    tool: string,
    action: string,
    payload?: Record<string, unknown>,
    requestId?: string,
  ): Promise<QueryResult | MutationResult> {
    const def = ACTIONS[`${tool}/${action}`];
    return def?.kind === 'mutation'
      ? this.mutate(tool, action, payload, undefined, requestId)
      : this.query(tool, action, payload, requestId);
  }

  /**
   * Listen for a specific server push by msg_type. The handler receives the
   * typed payload for published notification types, and for the `ok` and
   * `fleet` families from the hand-written unions in `push-frames.ts` (the
   * server publishes those two only as flat objects, not per-event unions).
   * Anything else is a loosely-typed object. Returns an unsubscribe function.
   */
  on<K extends TypedNotificationType>(type: K, handler: (payload: NotificationPayloads[K]) => void): () => void;
  on(type: 'ok', handler: (payload: OkPush) => void): () => void;
  on(type: 'fleet', handler: (payload: FleetPush) => void): () => void;
  on(type: string, handler: (payload: Record<string, unknown>) => void): () => void;
  on<T>(type: string, handler: (payload: T) => void): () => void {
    return this.emitter.on(type, handler);
  }

  /** Listen for every server push frame. Returns an unsubscribe function. */
  onAny(handler: (frame: RawFrame) => void): () => void {
    return this.emitter.onAny(handler);
  }

  /**
   * Async-iterate one push msg_type's payloads:
   * `for await (const msg of account.events('chat_message')) { ... }`.
   * Buffered, so a slow consumer won't drop frames; `break` unsubscribes.
   */
  events<K extends TypedNotificationType>(type: K): AsyncIterableIterator<NotificationPayloads[K]>;
  events(type: 'ok'): AsyncIterableIterator<OkPush>;
  events(type: 'fleet'): AsyncIterableIterator<FleetPush>;
  events(type: string): AsyncIterableIterator<Record<string, unknown>>;
  events<T>(type: string): AsyncIterableIterator<T> {
    return this.emitter.stream(type) as AsyncIterableIterator<T>;
  }

  /** Async-iterate every push frame. */
  anyEvents(): AsyncIterableIterator<RawFrame> {
    return this.emitter.anyStream();
  }

  // --- subscriptions ---

  /**
   * Watch your current station or another charted station by base or POI ID.
   * Read each book with `account.market(snapshot.base_id)`. Leaving the dock
   * ends all watches, including those for remote stations.
   */
  async subscribeMarket(baseId?: string): Promise<SubscribeMarketResponse> {
    const result = await this.commands.spacemolt_market.subscribe_market(baseId ? { base_id: baseId } : undefined);
    return requireStructuredContent(result, 'spacemolt_market/subscribe_market');
  }

  private seedMarket(result: QueryResult, baseId?: string): void {
    const snapshot = requireStructuredContent(result, 'spacemolt_market/subscribe_market');
    const id = snapshot.base_id;
    if (typeof id !== 'string' || !id)
      throw new SpacemoltError('invalid_response', 'subscribe_market returned no base_id');
    this.marketCache.seed(snapshot as SubscribeMarketResponse);
    this.marketDock ??= this.location?.docked_at ?? (baseId ? undefined : id);
    const alias = baseId && baseId !== id ? baseId : this.subscribedMarkets.get(id);
    this.subscribedMarkets.set(id, alias);
  }

  /** Stop one watch by base ID or the POI ID used to subscribe. Omit to stop all. */
  async unsubscribeMarket(baseId?: string): Promise<void> {
    await this.commands.spacemolt_market.unsubscribe_market(baseId ? { base_id: baseId } : undefined);
  }

  private dropMarkets(baseId?: string): void {
    for (const [id, alias] of this.subscribedMarkets) {
      if (baseId && id !== baseId && alias !== baseId) continue;
      this.marketCache.drop(id);
      this.subscribedMarkets.delete(id);
    }
    if (!this.marketSubscribed) this.marketDock = this.location?.docked_at ?? undefined;
  }

  /** The cached order book for a base, if subscribed. */
  market(baseId: string): MarketBook | undefined {
    return this.marketCache.book(baseId);
  }

  /**
   * Subscribe to a change-feed of presence at your current POI: players, plus
   * the pirates, empire NPCs, wildlife, intact prizes, arena NPCs and Repeaters
   * there. With a working ship scanner it also
   * carries the ship count at every charted POI in your system
   * (`shipCounts`); nothing else in it is system-wide.
   * Returns the baseline and seeds the observation cache; `observation_update`
   * pushes are merged automatically. Read with `account.observation()`. Also
   * bridges the POI-scoped classes into their matching `location` fields in the
   * base state cache (see `bridgeObservationToLocation`), so
   * `account.state.location` reflects live data too once subscribed, instead of
   * only refreshing on the next `get_status`/mutation delta.
   *
   * The watch ends when you leave the POI. Either the movement itself
   * or the final `observation_update` clears the watch and active scan.
   */
  async subscribeObservation(activeScan = false): Promise<SubscribeObservationResponse> {
    const result = await this.commands.spacemolt.subscribe_observation(activeScan ? { active_scan: true } : undefined);
    return requireStructuredContent(result, 'spacemolt/subscribe_observation');
  }

  private seedObservation(result: QueryResult, activeScan: boolean): void {
    const snapshot = requireStructuredContent(result, 'spacemolt/subscribe_observation');
    if (typeof snapshot.poi_id !== 'string' || !snapshot.poi_id) {
      throw new SpacemoltError('invalid_response', 'subscribe_observation returned no poi_id');
    }
    if (this.location && this.location.poi_id !== snapshot.poi_id) return;
    this.observationCache.seed(snapshot as SubscribeObservationResponse);
    this.observationActiveScanState = activeScan && snapshot.active_scan !== false;
    this.bridgeObservationToLocation();
  }

  /** Unsubscribe from the observation watch and clear its cache. */
  async unsubscribeObservation(): Promise<void> {
    await this.query('spacemolt', 'unsubscribe_observation');
  }

  private clearObservation(): void {
    this.observationRevision++;
    this.observationCache.clear();
    this.observationActiveScanState = false;
  }

  /** Keep an uncapped watch list only where a same-POI snapshot cut it short. */
  private withObservation(location: V2Location): V2Location {
    const view = this.observationCache.current();
    if (!view || view.poi_id !== location.poi_id) return location;

    // If the totals or IDs disagree, trust the snapshot. Otherwise keep its
    // fresh entries and fill the missing ones from the watch.
    function complete<T>(items: T[], total: number, watch: Map<string, T>, key: (item: T) => string): T[] {
      if (!items || items.length >= total || watch.size !== total) return items;
      const all = new Map(watch);
      for (const item of items) all.set(key(item), item);
      return all.size === total ? [...all.values()] : items;
    }

    // Player count reports the listed size, unlike the other pre-cap totals.
    let players = location.nearby_players;
    if (players?.length === 50 && view.nearby.size > 50) {
      players = complete(players, view.nearby.size, view.nearby, (p) => p.player_id);
      if (players !== location.nearby_players) players.sort(this.comparePlayers);
    }
    return {
      ...location,
      nearby_players: players,
      nearby_player_count: players?.length ?? location.nearby_player_count,
      nearby_pirates: complete(location.nearby_pirates, location.nearby_pirate_count, view.pirates, (p) => p.pirate_id),
      nearby_empire_npcs: complete(
        location.nearby_empire_npcs,
        location.nearby_empire_npc_count,
        view.empireNpcs,
        (n) => n.npc_id,
      ),
      nearby_prizes: complete(location.nearby_prizes, location.nearby_prize_count, view.prizes, (p) => p.prize_id),
      offline_collapsed: location.offline_collapsed ?? 0,
      unknown_signature: location.unknown_signature ?? false,
    };
  }

  // Plain string comparison, not localeCompare: the server sorts by bytes.
  private comparePlayers(a: V2Location['nearby_players'][number], b: V2Location['nearby_players'][number]): number {
    return (
      Number(a.offline ?? false) - Number(b.offline ?? false) ||
      (a.username < b.username ? -1 : a.username > b.username ? 1 : 0)
    );
  }

  /**
   * Mirrors the observation watch's POI-scoped presence into the matching
   * `location` fields in the base state cache, so code reading
   * `account.state.location` (rather than `account.observation()`) sees live
   * data once subscribed: players, pirates, empire NPCs, intact prizes, Repeaters, their
   * counts, `offline_collapsed`, and the cloaked-signature hint. Wildlife and
   * arena NPCs have no `location` field — read them from
   * `account.observation()`. The feed carries no leviathans, so
   * `nearby_leviathans` keeps whatever the server last said.
   *
   * The watch has no cap. `get_status` caps players at 50 and pirates,
   * empire NPCs and prizes at 20 each. Both collapse offline players above
   * 10 players. Restore the player order that delta merging loses.
   *
   * `unknown_signature` is written even when false, and `offline_collapsed`
   * even when 0, where `get_status` omits the key; the bridge has to write
   * them to clear a value that has gone.
   * No-ops if `location` hasn't been seeded yet or nothing is subscribed.
   */
  private bridgeObservationToLocation(update?: NotificationObservationUpdate): void {
    const view = this.observationCache.current();
    const location = this.location;
    if (!view || !location || view.poi_id !== location.poi_id) return;
    // A scan tick alone changes no presence. A baseline or resync replaces
    // every list, even those omitted because the last contact left.
    const full = !update || update.resync;
    const patch: Partial<V2Location> = {};
    if (full || update.nearby_changed?.length || update.nearby_departed?.length) {
      patch.nearby_players = [...view.nearby.values()].sort(this.comparePlayers);
      patch.nearby_player_count = view.nearby.size;
    }
    if (full || update.pirates_changed?.length || update.pirates_departed?.length) {
      patch.nearby_pirates = [...view.pirates.values()];
      patch.nearby_pirate_count = view.pirates.size;
    }
    if (full || update.empire_npcs_changed?.length || update.empire_npcs_departed?.length) {
      patch.nearby_empire_npcs = [...view.empireNpcs.values()];
      patch.nearby_empire_npc_count = view.empireNpcs.size;
    }
    if (full || update.prizes_changed?.length || update.prizes_departed?.length) {
      patch.nearby_prizes = [...view.prizes.values()];
      patch.nearby_prize_count = view.prizes.size;
    }
    if (full || update.repeaters_changed?.length || update.repeaters_departed?.length) {
      patch.nearby_repeaters = [...view.repeaters.values()];
    }
    if (
      full ||
      (update.offline_collapsed !== undefined && view.offlineCollapsed !== (location.offline_collapsed ?? 0))
    ) {
      patch.offline_collapsed = view.offlineCollapsed;
    }
    if (full || view.unknownSignature !== (location.unknown_signature ?? false)) {
      patch.unknown_signature = view.unknownSignature;
    }
    if (Object.keys(patch).length) this.patchFromPush('location', patch);
  }

  /** The current observation watch view, if subscribed. */
  observation(): ObservationView | null {
    return this.observationCache.current();
  }

  /**
   * Follow the battles of every pilot on your website account, the members and
   * stations of their factions, and the drones of all of them. Subscribe with
   * one account only. Pass `categories` to receive only those.
   * Returns the baseline. `battle_feed_update` pushes keep `account.battles()`
   * current. The feed works anywhere, and a reconnect restores it. A battle
   * that ends while you are disconnected leaves the list without an `ended` push.
   */
  async subscribeBattles(categories?: BattleCategory[]): Promise<BattleFeedResponse> {
    const result = await this.commands.spacemolt_battle.subscribe(categories ? { categories } : undefined);
    return requireStructuredContent(result, 'spacemolt_battle/subscribe');
  }

  private seedBattles(result: QueryResult, categories: unknown): void {
    const { active } = requireStructuredContent(result, 'spacemolt_battle/subscribe') as BattleFeedResponse;
    this.battleFeed = {
      categories: categories as BattleCategory[] | undefined,
      battles: new Map(active.map((battle) => [battle.battle_id, battle])),
    };
  }

  /** Stop the battle feed and clear its list. */
  async unsubscribeBattles(): Promise<void> {
    await this.commands.spacemolt_battle.unsubscribe();
  }

  /** Your battles in progress, or null when not subscribed with `subscribeBattles()`. */
  battles(): BattleFeedEntry[] | null {
    return this.battleFeed && [...this.battleFeed.battles.values()];
  }

  /** Market watches end when we leave the dock. Observation ends when we leave the POI. */
  private checkSubscriptionsAgainstLocation(undockOnly = false): void {
    const dock = this.location?.docked_at;
    if (!dock || (this.marketDock && this.marketDock !== dock)) {
      this.dockRevision++;
      this.dropMarkets();
    }
    this.marketDock = dock ?? undefined;
    const view = this.observation();
    if (!undockOnly && (!this.location || (view && this.location.poi_id !== view.poi_id))) this.clearObservation();
  }

  /**
   * Bridge a server relocation (`location_update`) or an `ok` movement push
   * into the cache when no state delta covers the move.
   *
   * Two kinds of `ok` land here. **Transit start** (`travel`/`jump`, and
   * their `fleet_` variants) is never delivered as a delta by design: the
   * server holds one `action_result` back for the arrival so it can settle the
   * mutation on the same `request_id`, and sends this push in the meantime.
   * A jump reports the pilot's remaining fuel. For travel and fleet followers,
   * the arrival delta corrects fuel. **Fleet follower
   * arrival** is the other kind: a follower never submitted the mutation, so
   * on a server that cannot tell their connection speaks v2 there is no delta
   * at all, and only then is a reconcile worth its round trip.
   *
   * These pushes carry only the few fields the movement itself changed, so
   * they go through `patchSection` — unlike a server delta, which always
   * carries a complete `location` and is applied with `applyDelta`.
   */
  private applyMovementPush(frame: RawFrame): void {
    if ((frame.type !== 'ok' && frame.type !== 'location_update') || !isRecord(frame.payload)) return;

    const payload = frame.payload;
    const action = frame.type === 'location_update' ? frame.type : payload.action;
    if (typeof action !== 'string') return;
    let changed: StateSection[] = [];
    let reconcile = false;
    switch (action) {
      case 'location_update': {
        // A collapsed wormhole moves the ship to a safe POI without an arrival delta.
        const { system_id, poi_id, poi_name } = payload;
        if (
          typeof system_id !== 'string' ||
          !system_id ||
          typeof poi_id !== 'string' ||
          !poi_id ||
          typeof poi_name !== 'string'
        ) {
          this.warnMalformedFrame(frame);
          return;
        }
        changed = this.cache.moveLocation((location) => ({
          ...location,
          ...(system_id === location.system_id ? ARRIVED : ARRIVED_IN_NEW_SYSTEM),
          system_id,
          poi_id,
          poi_name,
        }));
        break;
      }
      case 'jump':
      case 'fleet_jump': {
        if (typeof payload.destination !== 'string' || typeof payload.arrival_tick !== 'number') {
          this.warnMalformedFrame(frame);
          return;
        }
        changed = this.cache.patchSection('location', {
          ...DEPARTED_SYSTEM,
          in_transit: true,
          transit_arrival_tick: payload.arrival_tick,
          transit_dest_system_id: payload.destination,
          transit_dest_system_name: typeof payload.destination_name === 'string' ? payload.destination_name : undefined,
          transit_type: 'jump',
        });
        const fuel = payload.fuel;
        if (action === 'jump' && typeof fuel === 'number' && Number.isSafeInteger(fuel) && fuel >= 0) {
          changed.unshift(...this.cache.patchSection('ship', { fuel }));
        }
        break;
      }
      case 'jumped':
      case 'pathfinder_arrival': {
        if (typeof payload.system_id !== 'string' || typeof payload.system !== 'string') {
          this.warnMalformedFrame(frame);
          return;
        }
        changed = this.cache.patchSection('location', {
          ...ARRIVED_IN_NEW_SYSTEM,
          poi_id: typeof payload.poi === 'string' ? payload.poi : undefined,
          system_id: payload.system_id,
          system_name: payload.system,
        });
        // The server follows a Pathfinder arrival with a full state delta on
        // every transport, so a snapshot read here would only be discarded.
        reconcile = action === 'jumped';
        break;
      }
      case 'travel':
      case 'fleet_travel': {
        if (typeof payload.destination !== 'string' || typeof payload.arrival_tick !== 'number') {
          this.warnMalformedFrame(frame);
          return;
        }
        changed = this.cache.patchSection('location', {
          ...DEPARTED,
          in_transit: true,
          transit_arrival_tick: payload.arrival_tick,
          transit_dest_poi_id: payload.destination,
          transit_dest_poi_name: typeof payload.destination_name === 'string' ? payload.destination_name : undefined,
          transit_type: 'travel',
        });
        break;
      }
      case 'arrived': {
        if (typeof payload.poi_id !== 'string' || typeof payload.poi !== 'string') {
          this.warnMalformedFrame(frame);
          return;
        }
        changed = this.cache.patchSection('location', {
          ...ARRIVED,
          poi_id: payload.poi_id,
          poi_name: payload.poi,
        });
        reconcile = true;
        break;
      }
      case 'fleet_undock':
        changed = this.cache.patchSection('location', { docked_at: null });
        break;
      case 'fleet_dock':
        // Older servers send only the station's display name, which is not the
        // base ID `docked_at` holds — reconcile rather than cache the wrong one.
        if (typeof payload.base_id === 'string') {
          changed = this.cache.patchSection('location', { docked_at: payload.base_id });
        } else {
          this.cache.invalidate('location');
          reconcile = true;
        }
        break;
      default:
        return;
    }

    if (changed.includes('location')) this.checkSubscriptionsAgainstLocation();
    else if (!this.location && action !== 'fleet_dock') {
      // A move can end watches before the first snapshot. Undocking keeps the same POI.
      this.checkSubscriptionsAgainstLocation(action === 'fleet_undock');
    }
    if (changed.length) this.emitStateChange(changed);
    if (reconcile) void this.reconcileFleetState(action);
  }

  /**
   * Refill a fleet follower's location from one authoritative snapshot.
   *
   * An arrival push carries the destination's name and little else, so the
   * system-, POI- and presence-scoped fields it invalidates have nothing to
   * refill them and no formula to derive them. This is the one movement gap a
   * round trip is the only answer to, and only on a server that does not send
   * followers a delta — a current one does, and these branches never run.
   *
   * A newer movement push invalidates an older in-flight query so a delayed
   * snapshot cannot move the cache backwards.
   */
  private async reconcileFleetState(action: string): Promise<void> {
    const location = this.location;
    try {
      await this.refresh();
    } catch (err) {
      if (location === this.location) {
        console.warn(`[spacemolt] failed to reconcile state after ${action}`, err);
      }
    }
  }

  /** Close the connection deliberately. Suppresses auto-reconnect. */
  close(): void {
    this.userClosing = true;
    this.failPendingWork(new ConnectionClosedError('account was closed'));
    this.socket.close();
  }

  /** Fired after a successful reconnect + re-auth. Returns an unsubscribe function. */
  onReconnected(listener: () => void): () => void {
    this.reconnectedListeners.add(listener);
    return () => {
      this.reconnectedListeners.delete(listener);
    };
  }
  /** Fired at the start of each reconnect attempt (1-based). Returns an unsubscribe function. */
  onReconnecting(listener: (attempt: number) => void): () => void {
    this.reconnectingListeners.add(listener);
    return () => {
      this.reconnectingListeners.delete(listener);
    };
  }
  /**
   * Fired before each rate-limit retry sleep (`query`/`mutate`/`authenticate`
   * auto-retrying a `rate_limited` error) — the delay includes jitter, so
   * accounts rate-limited together don't retry in lockstep; this is what a
   * caller sees per attempt. Returns an unsubscribe function.
   */
  onRateLimited(listener: (info: RateLimitedInfo) => void): () => void {
    this.rateLimitedListeners.add(listener);
    return () => {
      this.rateLimitedListeners.delete(listener);
    };
  }
  /**
   * Fired when the connection is gone for good (non-reconnectable or retries
   * exhausted). Returns an unsubscribe function.
   */
  onDisconnected(listener: (err: ConnectionClosedError) => void): () => void {
    this.disconnectedListeners.add(listener);
    return () => {
      this.disconnectedListeners.delete(listener);
    };
  }

  // --- internals ---

  private async authExchange(
    action: 'login' | 'login_token',
    payload: Record<string, unknown>,
  ): Promise<LoggedInPayload> {
    let authEntry: PendingAuth | undefined;
    const authPromise = new Promise<LoggedInPayload>((resolve, reject) => {
      const accepted = this.beginAuth(resolve, reject);
      // See the matching comment in `register()` — identity, not just
      // "accepted", so this call's catch can't clobber a newer exchange.
      if (accepted) authEntry = this.pendingAuth ?? undefined;
    });
    void authPromise.catch(() => {});
    let state: LoggedInPayload;
    try {
      if (authEntry) await this.sendFrame('spacemolt_auth', action, payload, this.nextRequestId());
      state = await withTimeout(
        authPromise,
        this.connectTimeoutMs,
        `No auth response received within ${this.connectTimeoutMs}ms`,
      );
    } catch (err) {
      // Only clear `pendingAuth` if it's still the entry this call created —
      // a rejected `beginAuth` (another exchange already in flight) never
      // touched it, and a newer exchange may have replaced it since.
      if (authEntry && this.pendingAuth === authEntry) this.pendingAuth = null;
      throw err;
    }
    this._loginPayload = state;
    await this.maybeSeedState();
    return state;
  }

  /** Best-effort seed of the state cache after auth; failures are non-fatal. */
  private async maybeSeedState(): Promise<void> {
    if (!this.seedState) return;
    try {
      await this.refresh();
    } catch {
      // The connection is authenticated; a failed seed just leaves the cache
      // to fill from the first mutation delta. Don't fail auth over it.
    }
  }

  /** Returns whether the auth exchange was accepted — a caller must not send its frame when it wasn't. */
  private beginAuth(
    onLoggedIn: (state: LoggedInPayload, registered?: RegisteredFrame['payload']) => void,
    onError: (err: Error) => void,
  ): boolean {
    if (this.pendingAuth) {
      onError(new SpacemoltError('auth_in_progress', 'another auth exchange is already in flight'));
      return false;
    }
    if (this._authenticated) {
      onError(new SpacemoltError('already_authenticated', 'this connection is already authenticated'));
      return false;
    }
    this.pendingAuth = { onLoggedIn, onError };
    return true;
  }

  private async sendFrame(
    tool: string,
    action: string,
    payload: Record<string, unknown> | undefined,
    requestId: string,
    beforeSend?: () => void,
  ): Promise<void> {
    const socket = this.socket;
    const signal = this.transportAbort.signal;
    // The auth handshake waits before the socket opens instead (see connect):
    // holding it here would trip the server's auth deadline and close the socket.
    if (tool !== 'spacemolt_auth' && this.ipBackoff.until > Date.now()) await this.waitForIpBackoff(signal);
    await admit(
      this.scheduleSend,
      { accountId: this._id, sessionId: this.sessionId, signal, tool, action, requestId },
      () => {
        this.assertTransport(socket, signal);
        beforeSend?.();
        this.sendFrameNow(socket, tool, action, payload, requestId);
      },
      'scheduleSend send()',
    );
  }

  /**
   * A per-IP limit throttles every account on this IP, so hold until it lifts.
   * Up to 1s of jitter so the fleet does not resume in one burst.
   */
  private async waitForIpBackoff(signal: AbortSignal): Promise<void> {
    for (let waitMs = this.ipBackoff.until - Date.now(); waitMs > 0; waitMs = this.ipBackoff.until - Date.now()) {
      await delay(waitMs + Math.random() * 1000, signal);
    }
  }

  /** Throws unless `socket` is still this account's live, wanted transport. */
  private assertTransport(socket: Socket, signal: AbortSignal): void {
    signal.throwIfAborted();
    if (this.socket !== socket || this.userClosing) throw new ConnectionClosedError('account was closed');
  }

  private sendFrameNow(
    socket: Socket,
    tool: string,
    action: string,
    payload: Record<string, unknown> | undefined,
    requestId: string,
  ): void {
    // While `reconnectOnce` is mid-swap (old socket rejected, new one not yet
    // authenticated), block everything except the auth handshake itself —
    // otherwise a mutation freed by that rejection can land on the fresh,
    // not-yet-authenticated socket and hang until it times out instead of
    // failing immediately. Scoped to that window specifically (not a general
    // "must be authenticated" rule) so it doesn't reject a query/mutation
    // sent on a connection `reconnectOnce` never touched. Lifts as soon as the
    // new socket logs in, so the post-auth `get_status` seed still goes out.
    const isAuthHandshake = tool === 'spacemolt_auth' && action !== 'logout';
    if (this.reconnectsPending > 0 && !this._authenticated && !isAuthHandshake) {
      throw new ConnectionClosedError('cannot send: account is reconnecting');
    }
    const frame: InboundFrame = { tool, action, ...(payload ? { payload } : {}), request_id: requestId };
    callHook(this.onSend, 'onSend', redactForOnSend(frame));
    socket.send(frame);
  }

  private nextRequestId(): string {
    // Skip anything a caller already has in flight — a caller-supplied id is
    // free-form, so it can look exactly like one of ours.
    let id = `r${++this.requestSeq}`;
    while (this.correlator.has(id)) id = `r${++this.requestSeq}`;
    return id;
  }

  /**
   * Pick the `request_id` for one frame. A caller-supplied id is echoed by the
   * server unchanged, which is the point — it lets the caller correlate its own
   * in-flight requests. An empty id is treated as no id, because the server
   * drops falsy ids and the request would then hang until it timed out.
   *
   * A caller-supplied id must be unique for the life of the connection, not
   * only while it is in flight. Reusing a live id is refused here. Reusing an
   * id whose request timed out is not detected, and a late frame for the first
   * request then settles the second one with the wrong outcome.
   */
  private claimRequestId(requestId?: string): string {
    if (!requestId) return this.nextRequestId();
    if (this.correlator.has(requestId)) {
      throw new SpacemoltError('duplicate_request_id', `request_id "${requestId}" is already in flight`);
    }
    return requestId;
  }

  private routeFrame(frame: RawFrame): void {
    callHook(this.onReceive, 'onReceive', redactForOnReceive(frame));
    // Any frame carrying a numeric `tick` advances the observed game clock.
    if (isRecord(frame.payload)) this.observeTick(frame.payload.tick);
    switch (frame.type) {
      case 'welcome': {
        if (!isWelcomeFrame(frame)) return this.warnMalformedFrame(frame);
        const payload = frame.payload;
        this._welcome = payload;
        this.observeTick(payload.current_tick);
        this.welcomeWaiter?.resolve(payload);
        this.welcomeWaiter = null;
        return;
      }
      case 'registered':
        if (!isRegisteredFrame(frame)) return this.warnMalformedFrame(frame);
        if (this.pendingAuth) this.pendingAuth.registered = frame.payload;
        return;
      case 'logged_in': {
        if (!isLoggedInFrame(frame)) return this.warnMalformedFrame(frame);
        // The frame guard only checks for a payload object; the shape itself is
        // the server's published LoggedInPayload schema, which LoggedInFrame
        // now carries directly.
        const payload = frame.payload;
        const auth = this.pendingAuth;
        if (auth) {
          this.pendingAuth = null;
          this._authenticated = true;
          auth.onLoggedIn(payload, auth.registered);
        } else {
          this.emitter.emit(frame);
        }
        return;
      }
      case 'action_result': {
        if (!isActionResultFrame(frame)) {
          if (!this.correlator.handle(frame)) this.warnMalformedFrame(frame);
          return;
        }
        const delta = frame.payload.result;
        if (delta) {
          const changed = this.cache.applyDelta(
            delta.location && this.observationSubscribed
              ? { ...delta, location: this.withObservation(delta.location) }
              : delta,
          );
          if (changed.includes('location')) this.checkSubscriptionsAgainstLocation();
          // A throwing consumer must never block mutation correlation below —
          // that would strand the awaiting mutate()/query() call until its
          // timeout, on a connection that stayed perfectly healthy.
          // emitStateChange guards each listener.
          if (changed.length) this.emitStateChange(changed);
        }
        if (!this.correlator.handle(frame)) {
          // The frame arrived and its delta was already applied to the cache
          // above — this only means the *caller* awaiting this specific
          // request_id is no longer listening, almost always because
          // awaitMutationWithTimeout's fastMutationTimeoutMs/mutationTimeoutMs
          // already fired and called correlator.cancel(). That's a real
          // outcome arriving late, not a truly dropped one — worth knowing
          // about explicitly rather than silently falling through to a
          // notification path nothing listens on.
          //
          // A frame with no request_id at all was never anybody's mutation: it
          // is an unsolicited delta, which is how a fleet follower's arrival
          // reaches them. Nothing timed out, so say nothing.
          if (frame.request_id) {
            console.warn(
              `[spacemolt] action_result for ${frame.request_id} arrived with no matching pending mutation (already timed out?)`,
            );
          }
          this.emitter.emit(frame);
        }
        return;
      }
      case 'result':
      case 'action_error':
        if (!this.correlator.handle(frame)) this.emitter.emit(frame);
        return;
      case 'error': {
        if (!isErrorFrame(frame)) {
          if (!this.correlator.handle(frame)) this.warnMalformedFrame(frame);
          return;
        }
        const details = frame.payload.details;
        if (details?.scope === 'per_ip' && typeof details.retry_after === 'number') {
          this.ipBackoff.until = Math.max(this.ipBackoff.until, Date.now() + details.retry_after * 1000);
        }
        if (this.correlator.handle(frame)) return;
        const auth = this.pendingAuth;
        if (auth) {
          this.pendingAuth = null;
          auth.onError(errorFromFrame(frame));
          return;
        }
        this.emitter.emit(frame);
        return;
      }
      default:
        this.applyMovementPush(frame);
        this.emitter.emit(frame);
    }
  }

  private warnMalformedFrame(frame: RawFrame): void {
    console.warn(`[spacemolt] dropped malformed ${frame.type} frame`);
  }

  /**
   * Fails everything waiting on the current socket: in-flight correlator
   * entries (query/mutate), a pending `welcome` wait, and a pending auth
   * exchange (`login`/`register`/`loginToken`). Deliberately excludes
   * `emitter.closeStreams()`: `handleClose` (a real close) still ends the
   * player's event async iterators itself, but a `reconnectOnce` forced on a
   * live socket leaves them running. Shared by `handleClose` and
   * `reconnectOnce`, which both strand work on a socket that's going away.
   */
  private failPendingWork(err: ConnectionClosedError): void {
    this.transportAbort.abort(err);
    this._authenticated = false;
    this.correlator.rejectAll(err);
    if (this.welcomeWaiter) {
      const waiter = this.welcomeWaiter;
      this.welcomeWaiter = null;
      waiter.reject(err);
    }
    if (this.pendingAuth) {
      const auth = this.pendingAuth;
      this.pendingAuth = null;
      auth.onError(err);
    }
  }

  private handleClose(err: ConnectionClosedError): void {
    // Reject with the original err (not a wrapped SpacemoltError) so its
    // code/reason survive — e.g. a 4003 connection_rate_limited close's
    // retry_after hint, which reconnectLoop/client.connect() honor.
    this.failPendingWork(err);
    this.emitter.closeStreams();
    // A reconnect loop is running: each of its attempts wires a fresh socket
    // back here, so an attempt's close lands in this handler. The loop owns
    // the terminal decision — reporting it here would fire `onDisconnected`
    // once per attempt while retries remain. Hand the close to the loop
    // instead; it decides whether to retry, give up, or discard a
    // "successful" attempt whose socket died on the way up.
    if (this.reconnecting) {
      this.attemptClose = err;
      return;
    }
    if (this.shouldReconnect(err)) {
      void this.reconnectLoop(err);
    } else if (!this.userClosing) {
      notifyListeners(this.disconnectedListeners, 'onDisconnected', err);
    }
  }

  private shouldReconnect(err: ConnectionClosedError): boolean {
    if (!this.reconnectConfig || this.userClosing || this.reconnecting) return false;
    if (!this.credentialsProvider) return false;
    return !isTerminalClose(err);
  }

  private async reconnectLoop(err: ConnectionClosedError): Promise<void> {
    if (this.reconnecting || !this.reconnectConfig || !this.credentialsProvider) return;
    this.reconnecting = true;
    const cfg = this.reconnectConfig;
    // A 4003 close carries an authoritative retry_after hint from the
    // server — honor it for the first attempt instead of guessing with
    // exponential backoff, which risks retrying before the server's window
    // has actually rolled over and tripping the same limit again.
    const retryAfterMs = retryAfterMsFromClose(err);
    for (let attempt = 1; attempt <= cfg.maxRetries; attempt++) {
      if (this.userClosing) {
        this.reconnecting = false;
        return;
      }
      notifyListeners(this.reconnectingListeners, 'onReconnecting', attempt);
      const backoff =
        attempt === 1 && retryAfterMs !== undefined
          ? retryAfterMs
          : Math.min(cfg.baseDelayMs * 2 ** (attempt - 1), cfg.maxDelayMs);
      await delay(backoff);
      if (this.userClosing) {
        this.reconnecting = false;
        return;
      }
      this.attemptClose = null;
      try {
        await this.reconnectOnce();
        // A close can still land after reconnectOnce resolves.
        if (!this.attemptClose) {
          this.reconnecting = false;
          notifyListeners(this.reconnectedListeners, 'onReconnected');
          return;
        }
      } catch {
        // fall through: retry, or give up on a terminal close below
      }
      if (this.attemptClose && isTerminalClose(this.attemptClose)) break;
    }
    const finalErr = this.attemptClose && isTerminalClose(this.attemptClose) ? this.attemptClose : err;
    this.reconnecting = false;
    // A deliberate `close()` is terminal but silent — same as the
    // non-reconnecting path in `handleClose`.
    if (!this.userClosing) notifyListeners(this.disconnectedListeners, 'onDisconnected', finalErr);
  }

  /**
   * Reconnect this account's underlying connection in place: a fresh socket,
   * re-authenticated, subscriptions restored — while preserving this
   * instance's identity (cache, correlator, every wired listener). A single
   * attempt with no internal retry/backoff; the caller owns retry pacing
   * (this account's own `reconnectLoop`, or `SpacemoltClient`'s rate-limited
   * queue for a client-managed account — see `handleAccountDisconnected`).
   * Requires `credentials` (constructor option).
   *
   * Closes the current socket first — a no-op on the normal disconnect path
   * (already closed), but avoids orphaning a still-open one if this is ever
   * called outside that path (e.g. a future forced reconnect while a socket
   * is technically still alive but not receiving pushes).
   */
  async reconnectOnce(): Promise<void> {
    if (!this.credentialsProvider) throw new Error('reconnectOnce requires credentials');
    // A caller may run this long after it was scheduled (SpacemoltClient's
    // queue), and close() may land mid-way. A closed account must not log
    // back in: that session would replace any newer one for the player.
    const stopIfClosed = (): void => {
      if (!this.userClosing) return;
      this.socket.close();
      throw new ConnectionClosedError('account was closed');
    };
    stopIfClosed();
    this.socket.close();
    // The old socket's close event is ignored once makeSocket below replaces
    // `this.socket` (the identity guard in makeSocket), so handleClose never
    // runs for it and anything still in flight on it -- a query/mutation, a
    // stranded `welcome` wait, a stranded login/register -- would otherwise
    // hang until its own timeout. `failPendingWork` (shared with handleClose)
    // rejects all of it now, before the new socket exists, so nothing sent on
    // it is caught up in this and, critically, `pendingAuth` is free before
    // `authenticate` below tries to claim it -- otherwise that call finds
    // `beginAuth` already occupied by the stranded attempt and rejects with
    // `auth_in_progress` while the stranded promise resolves later off the
    // new socket's reply instead.
    //
    // `failPendingWork` clears `_authenticated` first: rejecting a mutation's
    // correlator entry frees `enqueueMutation`'s lane, so a queued mutation's
    // task can run on the very next microtask -- before `makeSocket`/
    // `authenticate` below have run. `sendFrame`'s guard (reconnectsPending &&
    // !_authenticated) is what stops it from reaching the new, not-yet-
    // authenticated socket instead of hanging on it; the guard lifts at
    // logged_in, so the post-auth seed runs.
    //
    // `reconnectsPending` is a narrower guard than "not authenticated" — it's
    // only true for this window, so it can't reject a query/mutation any
    // other caller (including tests that drive query/mutate directly,
    // without a full auth handshake) legitimately sends on a connection this
    // method never touched.
    this.reconnectsPending++;
    this.failPendingWork(new ConnectionClosedError('account is reconnecting'));
    try {
      this.makeSocket();
      const signal = this.transportAbort.signal;
      await this.open();
      stopIfClosed();
      await this.authenticate(await this.credentialsProvider());
      stopIfClosed();
      // A station can refuse a watch without failing the reconnect. Losing
      // this socket during the state seed or watch restore must trigger a retry.
      signal.throwIfAborted();
      await this.resubscribe();
      signal.throwIfAborted();
    } finally {
      this.reconnectsPending--;
    }
  }

  private async resubscribe(): Promise<void> {
    for (const baseId of this.subscribedMarkets.keys()) {
      try {
        await this.subscribeMarket(baseId);
      } catch (err) {
        if (err instanceof ConnectionClosedError) throw err;
        this.dropMarkets(baseId);
      }
    }
    if (this.observationSubscribed) {
      try {
        await this.subscribeObservation(this.observationActiveScanState);
      } catch {
        /* best-effort */
      }
    }
    if (this.battleFeed) {
      try {
        await this.subscribeBattles(this.battleFeed.categories);
      } catch (err) {
        if (err instanceof ConnectionClosedError) throw err;
        this.battleFeed = null;
      }
    }
  }

  /**
   * Runs `fn`, retrying on a `rate_limited` `SpacemoltError` up to
   * `maxRateLimitRetries` times. The wait is jittered (see `jitteredDelayMs`)
   * so accounts rate-limited together don't all retry in lockstep, and fires
   * `onRateLimited` before each sleep. `command` identifies the call for that
   * listener (`tool.action`, or `'authenticate'`).
   */
  private async withRateLimitRetry<T>(command: string, fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (err instanceof SpacemoltError && err.code === 'rate_limited' && attempt < this.maxRateLimitRetries) {
          const delayMs = jitteredDelayMs(retryAfterMs(err));
          notifyListeners(this.rateLimitedListeners, 'onRateLimited', { command, attempt: attempt + 1, delayMs });
          await delay(delayMs);
          continue;
        }
        throw err;
      }
    }
  }

  /** Serialize mutations by default; caller-managed concurrency is opt-in. */
  private enqueueMutation<T>(task: () => Promise<T>): Promise<T> {
    if (!this.serializeMutations) return task();
    const run = this.mutationLane.then(task, task);
    this.mutationLane = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
