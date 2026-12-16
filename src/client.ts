/**
 * Multi-account client.
 *
 * Manages N authenticated `Account` connections, persisting their credentials
 * through a pluggable `CredentialStore`. Connecting many accounts is staggered
 * to stay under the server's per-IP login/connection rate limits — the server
 * itself advises "reuse one session per bot for its lifetime", so the intended
 * pattern is: add accounts once, `connectAll()` at startup, keep them open.
 */

import { Account, delay } from './account.ts';
import {
  type AuthCredentials,
  type CredentialStore,
  MemoryCredentialStore,
  type StoredAccount,
} from './auth/credentials.ts';
import type { WebSocketFactory } from './transport/socket.ts';
import type { InboundFrame, RawFrame } from './protocol.ts';
import type { AccountOptions, ReconnectOptions, RegisterParams, RegisterResult } from './account.ts';
import { CatalogCache } from './data/catalog.ts';
import type { FetchOptions } from './data/http.ts';
import { callHook, notifyListeners } from './events/emitter.ts';
import { MapCache, httpBaseFromWs } from './data/map.ts';
import { fetchMobileBase, type MobileBaseLocation } from './data/mobile-base.ts';
import { fetchStations, type StationList } from './data/stations.ts';
import { ClerkSource, type ClerkPlayer } from './auth/clerk.ts';
import { ConnectionClosedError, isTerminalClose, retryAfterMsFromClose } from './errors.ts';

const DEFAULT_HTTP_BASE = 'https://game.spacemolt.com';

/** Progress of one connection candidate, reported to `onConnectionStage`. */
export type ConnectionStage = 'connection_open' | 'authentication' | 'authenticated';

/**
 * `scheduleOpen`, `scheduleSend`, `serializeMutations` and `maxRateLimitRetries`
 * are forwarded to every managed account; see `AccountOptions`.
 */
export interface SpacemoltClientOptions
  extends Pick<AccountOptions, 'scheduleOpen' | 'scheduleSend' | 'serializeMutations' | 'maxRateLimitRetries'> {
  /**
   * Host scheduling around each connection attempt: initial connects, every
   * connect retry, registrations and reconnects after a drop. When set, it
   * replaces the SDK start pacing (`connectStaggerMs`/`connectBatchSize`/
   * `connectBatchWaitMs`). Honor `signal` and await `attempt()`.
   */
  scheduleConnection?: <T>(id: string, attempt: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
  /** Observe each account before any connect/auth/seed work, including failed candidates. */
  onAccountCreated?: (account: Account) => void;
  /** Observe connection progress; exceptions from this observer are isolated. */
  onConnectionStage?: (account: Account, stage: ConnectionStage, error?: unknown) => void;
  /** WebSocket URL of the v2 endpoint. */
  url?: string;
  /** Where credentials live. Defaults to an in-memory store. */
  store?: CredentialStore;
  /** Inject a WebSocket implementation (tests, custom runtimes). */
  webSocketFactory?: WebSocketFactory;
  /** Observe every outbound frame on every managed account (see Account). */
  onSend?: (accountId: string, frame: InboundFrame) => void;
  /** Observe every inbound frame on every managed account (see Account). */
  onReceive?: (accountId: string, frame: RawFrame) => void;
  /** Seed each account's state cache after auth (see Account). Default true. */
  seedState?: boolean;
  /**
   * Delay between connecting accounts. Default is derived from
   * `connectBatchSize` (`60_000 / connectBatchSize` — 600ms for the default
   * batch size of 100), guaranteeing a batch can't finish in under a minute
   * regardless of how fast each connect() actually completes — a flat
   * 250ms doesn't guarantee that (see `connectIds`). Set explicitly to
   * override that computed default with your own value (trusted as-is, not
   * a floor) — e.g. for a smaller test fleet where finishing fast is fine.
   */
  connectStaggerMs?: number;
  /**
   * Max connection starts in any `connectBatchWaitMs` window, so a fleet
   * never actually trips the server's per-IP WS-connection rate limit
   * (hitting it risks an IP-level timeout/ban on repeat offense — better to
   * never ask). Matches the server's default connection cap (100/min). Every
   * socket open the SDK paces counts: bulk connects, their retries and
   * reconnects after a drop. Default 100. Set `0` to turn batching off.
   */
  connectBatchSize?: number;
  /**
   * Length of the sliding window that `connectBatchSize` counts starts in.
   * Default 65000 (65s — a margin over the server's 1-minute window). The
   * count is shared by every bulk call, retry and reconnect on this client.
   * A slow authentication does not hold a start slot.
   */
  connectBatchWaitMs?: number;
  /**
   * Reconnect an account after an unexpected disconnect (a dropped
   * WebSocket after it was already connected — see `connectRetry` for the
   * initial connect instead). Default `true`. Driven by the client itself
   * (not each `Account`'s own standalone reconnect logic), reconnecting the
   * *same* `Account` instance in place (`Account.reconnectOnce` — fresh
   * socket, re-authenticated, subscriptions restored) rather than replacing
   * it, so anything holding a direct reference (e.g. a running loop) keeps
   * working transparently. Paced through the same rate-limited queue used
   * for the initial connect — see `handleAccountDisconnected` — so a mass
   * disconnect (e.g. every account dropped at once by a game-server restart)
   * reconnects the fleet through the same `connectBatchSize`/
   * `connectStaggerMs`/`connectBatchWaitMs` pacing, instead of every account
   * racing an independent timer. Pass `false` to leave a dropped account
   * disconnected instead (see `onAccountDisconnected`). If you pass a
   * `ReconnectOptions` object, only its truthiness matters — reconnect
   * pacing comes from `connectRetry` (the same backoff config used for the
   * initial connect), not this option's own `maxRetries`/`baseDelayMs`/
   * `maxDelayMs`. Never reconnects after a deliberate `close()`/`remove()`,
   * a `session_replaced`, or an `auth_timeout`. Token-only accounts can't
   * reconnect (the token is single-use).
   */
  reconnect?: boolean | ReconnectOptions;
  /** HTTP origin for bulk data fetches. Defaults to the origin of `url`. */
  httpBaseUrl?: string;
  /**
   * How long `catalog()` serves its cached copy before revalidating against the
   * server. The catalog only changes on a server release, but a long-lived
   * client that fetched it once at startup would otherwise keep serving that
   * copy indefinitely — days stale across a release. Past this age the next
   * `catalog()` call revalidates conditionally (`If-None-Match`): an unchanged
   * catalog is a ~0-byte `304` (near-free), a changed one is re-downloaded.
   * Matches the server's own `max-age`. Default 3600000 (1h). Set `0` to
   * revalidate on every call, or `Infinity` to cache for the client's lifetime
   * (the old fetch-once behavior).
   */
  catalogMaxAgeMs?: number;
  /**
   * Clerk API key for `connectOwned()` / `listOwnedPlayers()` — connect every
   * game account the Clerk user owns without storing per-account passwords.
   * Generate one from the website; keep it secret.
   */
  clerkApiKey?: string;
  /**
   * Inject a `fetch` implementation (tests, custom runtimes). The per-call
   * timeout is delivered via `init.signal` (an `AbortSignal`), not a
   * separate argument — a wrapper must pass `init` through to the real
   * `fetch` unchanged or it silently loses the timeout.
   */
  fetchImpl?: typeof fetch;
  /**
   * Abort each HTTP data fetch (catalog, map, stations, mobile base) after this
   * many ms, body included. Default 30000. Raise it on a slow link: the catalog
   * is several MB.
   */
  httpTimeoutMs?: number;
  /**
   * How long to wait for the server's `welcome` frame (post-WS-upgrade) and
   * for a `logged_in`/error response to an auth attempt, before giving up.
   * Without this, a connection the server silently never completes (accepts
   * the WS upgrade but never responds) hangs forever with no error and no
   * retry — this can't be told apart from "still connecting" from the
   * outside. Default 15000 (15s — generous over the ~150-300ms a healthy
   * connect actually takes, per live measurement).
   */
  connectTimeoutMs?: number;
  /**
   * How long to wait for a query's response before giving up. Unlike a
   * mutation (which can legitimately take minutes, e.g. a travel/jump's
   * transit time), a query has no legitimate reason to take long — bounding
   * it turns a silently-dropped response into a clean error instead of a
   * permanent hang. Default 15000 (15s).
   */
  queryTimeoutMs?: number;
  /**
   * How long to wait, after a mutation's pending ack arrives, for its final
   * `action_result`/`action_error` outcome before giving up. Generous by
   * design — some mutations legitimately take many ticks (a jump/travel's
   * transit time is distance-based and can run minutes) — but not infinite:
   * without this, a single silently-dropped outcome frame hangs forever AND
   * wedges every subsequent mutation on that account behind it (mutations
   * are serialized per account). Default 600000 (10 minutes).
   */
  mutationTimeoutMs?: number;
  /**
   * Fallback safety net: retry a failed `connect()` (the raw WebSocket
   * handshake, before any auth frame) with backoff instead of dropping the
   * account. `connectBatchSize`/`connectBatchWaitMs` above are the primary
   * defense — they're sized to avoid ever tripping the server's per-IP
   * WS-connection rate limit in the first place — but this covers the
   * unexpected case anyway (e.g. other traffic sharing the IP eating into
   * the budget), since a 429 on the handshake surfaces as a plain
   * `ConnectionClosedError` — not a `SpacemoltError` with `code:
   * 'rate_limited'` — so it can't be told apart from a genuine connection
   * failure and isn't covered by `Account`'s targeted rate-limit retry.
   * Default `true` (enabled). Pass `false` to disable and fail fast instead.
   */
  connectRetry?: boolean | ReconnectOptions;
}

const DEFAULT_CONNECT_RETRY: Required<ReconnectOptions> = { maxRetries: 8, baseDelayMs: 2000, maxDelayMs: 60_000 };

/** Assumed length of the server's per-IP WS-connection rate-limit window. */
const CONNECT_RATE_WINDOW_MS = 60_000;

export class SpacemoltClient {
  private readonly store: CredentialStore;
  private readonly connected = new Map<string, Account>();
  /** One per-IP backoff deadline for every managed account; see `AccountOptions.ipBackoff`. */
  private readonly ipBackoff = { until: 0 };
  /** The pending connect or register for each id, and the controller that cancels it. */
  private readonly pending = new Map<string, { task: Promise<Account>; controller: AbortController }>();
  /** Reconnect chains in flight, keyed by the exact `Account` they restore. */
  private readonly reconnects = new Map<Account, AbortController>();
  /** Times of the starts inside the current `connectBatchWaitMs` window, oldest first. */
  private readonly recentStarts: number[] = [];
  private nextConnectStartAt = 0;
  /** A 4003 limits socket opens on this IP. Existing sessions can keep playing. */
  private openAfter = 0;
  /** The latest client-initiated credential write per id; see `persist`. */
  private readonly storeWrites = new Map<string, Promise<void>>();
  private catalogCache?: CatalogCache;
  private catalogFetchedAt = 0;
  private mapCache?: MapCache;
  private clerkSource?: ClerkSource;
  private readonly accountConnectedListeners = new Set<(account: Account) => void>();
  private readonly accountReconnectedListeners = new Set<(account: Account) => void>();
  private readonly accountDisconnectedListeners = new Set<(id: string, err: ConnectionClosedError) => void>();
  /** Attempts waiting for a start slot; see `startSlot`. */
  private readonly startQueue: Array<{ start: () => void; signal?: AbortSignal }> = [];
  private startQueueDraining = false;

  constructor(private readonly opts: SpacemoltClientOptions = {}) {
    this.store = opts.store ?? new MemoryCredentialStore();
  }

  /**
   * Fires the first time an id becomes a connected+authenticated `Account`
   * instance — the initial connect (`connect`/`connectAll`/`connectOwned`/
   * `register`). Does NOT fire again for a later reconnect after an
   * unexpected disconnect — that reuses the same instance in place (see
   * `Account.reconnectOnce`) rather than creating a new one, so there's
   * nothing new to index/re-wire; see `onAccountReconnected` for that event
   * instead. Unlike `connectAll`'s/`connectOwned`'s per-call `onConnect`
   * option (scoped to that one call), this is a persistent subscription.
   * Returns an unsubscribe function.
   */
  onAccountConnected(listener: (account: Account) => void): () => void {
    this.accountConnectedListeners.add(listener);
    return () => this.accountConnectedListeners.delete(listener);
  }

  /**
   * Fires after an already-connected account's connection is restored
   * following an unexpected disconnect — the same `Account` instance
   * throughout, reconnected in place. Purely informational (e.g. logging);
   * nothing needs re-indexing since the instance never changed. Returns an
   * unsubscribe function.
   */
  onAccountReconnected(listener: (account: Account) => void): () => void {
    this.accountReconnectedListeners.add(listener);
    return () => this.accountReconnectedListeners.delete(listener);
  }

  /**
   * Fires when an account is dropped for good: a terminal close (session
   * replaced by another connection, or an auth timeout) that this client
   * deliberately does not reconnect after, or a reconnect attempt that
   * exhausted its retries. Silent otherwise today — this is the only
   * visibility a caller has into that. Returns an unsubscribe function.
   */
  onAccountDisconnected(listener: (id: string, err: ConnectionClosedError) => void): () => void {
    this.accountDisconnectedListeners.add(listener);
    return () => this.accountDisconnectedListeners.delete(listener);
  }

  private notifyAccountConnected(account: Account): void {
    notifyListeners(this.accountConnectedListeners, 'onAccountConnected', account);
  }

  private notifyAccountReconnected(account: Account): void {
    notifyListeners(this.accountReconnectedListeners, 'onAccountReconnected', account);
  }

  private notifyAccountDisconnected(id: string, err: ConnectionClosedError): void {
    notifyListeners(this.accountDisconnectedListeners, 'onAccountDisconnected', id, err);
  }

  /** HTTP origin used for bulk data fetches (catalog, map). */
  get httpBaseUrl(): string {
    return this.opts.httpBaseUrl ?? (this.opts.url ? httpBaseFromWs(this.opts.url) : DEFAULT_HTTP_BASE);
  }

  private get httpOptions(): FetchOptions {
    return { fetchImpl: this.opts.fetchImpl, timeoutMs: this.opts.httpTimeoutMs };
  }

  /**
   * The bulk catalog. Fetched on first use and cached, then revalidated against
   * the server once the cache is older than `catalogMaxAgeMs` (default 1h) so a
   * long-lived client picks up a new catalog after a server release instead of
   * serving a days-stale copy. Revalidation is conditional (`If-None-Match`), so
   * an unchanged catalog costs a ~0-byte `304` and the cached instance is kept.
   * Pass `force` to refetch unconditionally now.
   */
  async catalog(force = false): Promise<CatalogCache> {
    const maxAgeMs = this.opts.catalogMaxAgeMs ?? 3_600_000;
    const cached = this.catalogCache;
    const fresh = cached && !force && Date.now() - this.catalogFetchedAt < maxAgeMs;
    if (fresh) return cached;

    this.catalogCache =
      !this.catalogCache || force
        ? await CatalogCache.load(this.httpBaseUrl, this.httpOptions)
        : await this.catalogCache.revalidate(this.httpBaseUrl, this.httpOptions);
    this.catalogFetchedAt = Date.now();
    return this.catalogCache;
  }

  /** The static galaxy map, fetched once and cached. Pass `force` to refetch. */
  async map(force = false): Promise<MapCache> {
    if (force || !this.mapCache) this.mapCache = await MapCache.load(this.httpBaseUrl, this.httpOptions);
    return this.mapCache;
  }

  /** The live station directory. Not cached — it changes as the game runs. */
  stations(): Promise<StationList> {
    return fetchStations(this.httpBaseUrl, this.httpOptions);
  }

  /** The mobile base's current system. Not cached — it moves. */
  mobileBase(): Promise<MobileBaseLocation> {
    return fetchMobileBase(this.httpBaseUrl, this.httpOptions);
  }

  /** The credential store backing this client. */
  get credentialStore(): CredentialStore {
    return this.store;
  }

  // --- credential management (persist; does not connect) ---

  /** Persist username/password credentials. Returns the account id (username). */
  async addLogin(username: string, password: string): Promise<string> {
    await this.store.put({ id: username, credentials: { kind: 'login', username, password } });
    return username;
  }

  /** Persist a login-token credential under an explicit id. */
  async addToken(id: string, token: string): Promise<string> {
    await this.store.put({ id, credentials: { kind: 'login_token', token } });
    return id;
  }

  // --- connecting ---

  /**
   * Register a brand-new account: connect, register, and persist the generated
   * password as login credentials (keyed by username) for future sessions.
   * Rejects if the username already has a pending or live connection.
   */
  async register(params: RegisterParams): Promise<{ account: Account; result: RegisterResult }> {
    const id = params.username;
    if (this.pending.has(id) || this.connected.has(id))
      throw new Error(`account "${id}" is already connecting or connected`);
    return this.trackPending(
      id,
      (signal) => this.scheduleConnection(id, () => this.registerAccount(params, signal), signal),
      ({ account }) => account,
    );
  }

  private async registerAccount(
    params: RegisterParams,
    signal: AbortSignal,
  ): Promise<{ account: Account; result: RegisterResult }> {
    const id = params.username;
    const account = this.createAccount(id);
    this.connected.set(id, account);
    try {
      await account.connect();
      const result = await account.register(params);
      // Persist before any cancellation check: the player now exists on the
      // server, and its generated password is shown only once.
      await this.persist({
        id,
        credentials: { kind: 'login', username: id, password: result.password },
        playerId: result.player_id,
      });
      this.assertCandidate(id, account, signal);
      account.onDisconnected((err) => this.handleAccountDisconnected(id, account, err));
      this.notifyAccountConnected(account);
      return { account, result };
    } catch (error) {
      account.close();
      if (this.connected.get(id) === account) this.connected.delete(id);
      throw error;
    }
  }

  /** Resolves `connectRetry` into a concrete backoff config. */
  private connectRetryConfig(): Required<ReconnectOptions> {
    const retryOpt = this.opts.connectRetry ?? true;
    if (retryOpt === false) return { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 };
    return { ...DEFAULT_CONNECT_RETRY, ...(retryOpt === true ? {} : retryOpt) };
  }

  /**
   * Retry `attempt` with the shared `connectRetry` backoff, honoring a 4003
   * `connection_rate_limited` close's `retry_after` hint over the
   * exponential fallback. Shared by the initial connect (`connect`) and an
   * in-place reconnect (`handleAccountDisconnected`) so both back off
   * identically. With `paced`, every attempt — retries included — waits for
   * its own start slot, so retries stay inside the per-IP budget. A
   * session_replaced or auth_timeout close is terminal and not retried.
   */
  private async withConnectRetry<T>(
    attempt: () => Promise<T>,
    { signal, paced = false }: { signal?: AbortSignal; paced?: boolean } = {},
  ): Promise<T> {
    const retry = this.connectRetryConfig();
    let lastErr: unknown;
    for (let i = 0; i <= retry.maxRetries; i++) {
      // With a host open hook, reserve the slot when the host releases the socket.
      if (paced && !this.opts.scheduleOpen) await this.startSlot(signal);
      else signal?.throwIfAborted();
      try {
        return await attempt();
      } catch (err) {
        signal?.throwIfAborted();
        if (isTerminalClose(err)) throw err;
        lastErr = err;
        if (i < retry.maxRetries) {
          const retryAfterMs = retryAfterMsFromClose(err);
          await delay(retryAfterMs ?? Math.min(retry.baseDelayMs * 2 ** i, retry.maxDelayMs), signal);
        }
      }
    }
    throw lastErr;
  }

  /**
   * Connect and authenticate one stored account. Idempotent per id:
   * concurrent calls share one attempt.
   *
   * Retries the whole connect+authenticate sequence with backoff on failure
   * (see `connectRetry`) — a fleet large enough to exceed the per-IP
   * WS-connection rate limit sees some accounts rejected at the handshake,
   * which self-heals once the server's rate-limit window rolls over.
   */
  async connect(id: string): Promise<Account> {
    return this.connectTracked(id, false);
  }

  private connectTracked(id: string, paced: boolean): Promise<Account> {
    return (
      this.pending.get(id)?.task ??
      this.trackPending(
        id,
        (signal) => this.connectAccount(id, signal, paced),
        (account) => account,
      )
    );
  }

  /** Register one connect/register for `id` so `cancelConnection`/`closeAll` can stop it. */
  private async trackPending<T>(
    id: string,
    run: (signal: AbortSignal) => Promise<T>,
    toAccount: (value: T) => Account,
  ): Promise<T> {
    const controller = new AbortController();
    const result = run(controller.signal);
    const task = result.then(toAccount);
    void task.catch(() => {});
    this.pending.set(id, { task, controller });
    try {
      return await result;
    } finally {
      if (this.pending.get(id)?.task === task) this.pending.delete(id);
    }
  }

  private async connectAccount(id: string, signal: AbortSignal, paced: boolean): Promise<Account> {
    const existing = this.connected.get(id);
    if (existing) return existing;
    const stored = await this.store.get(id);
    if (!stored) throw new Error(`no stored credentials for account "${id}"`);
    return this.withConnectRetry(
      () => this.scheduleConnection(id, () => this.connectCandidate(id, stored, signal, paced), signal),
      { signal, paced },
    );
  }

  /** One connect+authenticate attempt with a fresh `Account`. */
  private async connectCandidate(
    id: string,
    stored: StoredAccount,
    signal: AbortSignal,
    paced: boolean,
  ): Promise<Account> {
    const account = this.createAccount(id, paced);
    this.connected.set(id, account);
    // A close that does not reject an await (for example one that lands
    // during credential persistence) still decides whether to retry.
    let closed: ConnectionClosedError | undefined;
    const stopWatchingClose = account.onDisconnected((err) => {
      closed = err;
    });
    let stage: ConnectionStage = 'connection_open';
    try {
      this.connectionStage(account, stage);
      await account.connect();
      stage = 'authentication';
      this.connectionStage(account, stage);
      await account.authenticate(stored.credentials);
      this.assertCandidate(id, account, signal, closed);
      stage = 'authenticated';
      this.connectionStage(account, stage);
      await this.capturePlayerId(stored);
      // Credential persistence may yield while the host cancels or
      // replaces this candidate. Do not publish it after that await.
      this.assertCandidate(id, account, signal, closed);
      stopWatchingClose();
      // Only start listening for a later drop once the account has
      // actually completed its first successful connect — a close
      // *during* this attempt is `connectRetry`'s job (the catch block
      // below), not a reconnect-after-established-connection event; wiring
      // this any earlier raced this same attempt's own retry loop with a
      // second, uncoordinated one triggered by the very close that just
      // failed it.
      account.onDisconnected((err) => this.handleAccountDisconnected(id, account, err));
      this.notifyAccountConnected(account);
      return account;
    } catch (err) {
      stopWatchingClose();
      this.connectionStage(account, stage, err);
      if (this.connected.get(id) === account) this.connected.delete(id);
      account.close();
      throw err;
    }
  }

  /** Throws unless `account` is still the live, wanted candidate for `id`. */
  private assertCandidate(id: string, account: Account, signal: AbortSignal, closed?: ConnectionClosedError): void {
    signal.throwIfAborted();
    if (this.connected.get(id) !== account || !account.authenticated)
      throw closed ?? new ConnectionClosedError('connection candidate cancelled');
  }

  private connectionStage(account: Account, stage: ConnectionStage, error?: unknown): void {
    callHook(this.opts.onConnectionStage, 'onConnectionStage', account, stage, error);
  }

  /**
   * Run `attempt` through the host scheduler, if any. Rejects as soon as
   * `signal` aborts, so a cancelled caller never waits on the host queue;
   * `attempt` itself refuses to start after that.
   */
  private async scheduleConnection<T>(id: string, attempt: () => Promise<T>, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    const run = () => {
      signal.throwIfAborted();
      return attempt();
    };
    const operation = this.opts.scheduleConnection ? this.opts.scheduleConnection(id, run, signal) : run();
    let abort = () => {};
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    });
    try {
      return await Promise.race([operation, cancelled]);
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  /** Connect every stored account, staggered to respect rate limits. */
  async connectAll(
    opts: { onConnect?: (account: Account) => void; onError?: (id: string, error: unknown) => void } = {},
  ): Promise<Account[]> {
    const stored = await this.store.list();
    return this.connectIds(
      stored.map((s) => s.id),
      opts.onConnect,
      opts.onError,
    );
  }

  // --- Clerk multi-account (connect every account you own) ---

  /** List the player accounts the Clerk user owns. Requires `clerkApiKey`. */
  async listOwnedPlayers(): Promise<ClerkPlayer[]> {
    return this.requireClerkAuth().source.listPlayers();
  }

  /**
   * Connect every account the Clerk user owns (optionally filtered), staggered
   * to respect rate limits. Stores a `clerk` credential per player — each
   * account mints a fresh single-use WS token on connect and reconnect, so no
   * passwords are persisted. Requires `clerkApiKey`.
   *
   * A fleet-wide call can legitimately take minutes (see `connectIds`'s
   * pacing) — `onConnect` fires as each account finishes, so a caller can
   * index/use accounts incrementally instead of only after the whole batch
   * settles (the returned promise still doesn't resolve until every account
   * has been attempted).
   */
  async connectOwned(
    opts: {
      filter?: (player: ClerkPlayer) => boolean;
      onConnect?: (account: Account) => void;
      onError?: (id: string, error: unknown) => void;
    } = {},
  ): Promise<Account[]> {
    const { source, apiKey } = this.requireClerkAuth();
    const players = await source.listPlayers();
    const selected = opts.filter ? players.filter(opts.filter) : players;
    const ids: string[] = [];
    for (const player of selected) {
      await this.store.put({
        id: player.username,
        credentials: {
          kind: 'clerk',
          apiKey,
          playerId: player.id,
          httpBaseUrl: source.httpBaseUrl,
        },
        playerId: player.id,
      });
      ids.push(player.username);
    }
    return this.connectIds(ids, opts.onConnect, opts.onError);
  }

  private requireClerkAuth(): { source: ClerkSource; apiKey: string } {
    const apiKey = this.opts.clerkApiKey;
    if (!apiKey) {
      throw new Error('connectOwned/listOwnedPlayers require `clerkApiKey` in SpacemoltClientOptions');
    }
    this.clerkSource ??= new ClerkSource({
      apiKey,
      httpBaseUrl: this.httpBaseUrl,
      fetchImpl: this.opts.fetchImpl,
    });
    return { source: this.clerkSource, apiKey };
  }

  /**
   * Connect the given stored ids. Without `scheduleConnection`, every
   * attempt (retries included) waits for a start slot under
   * `connectStaggerMs`/`connectBatchSize`/`connectBatchWaitMs`; with it, the
   * host schedules the attempts instead. A single account failing to
   * connect must not abort the rest of the batch — it's logged, reported to
   * `onError` and skipped, so the caller still gets every account that
   * succeeded.
   *
   * `onConnect` fires synchronously as each id finishes (success only) so a
   * caller managing many accounts (e.g. indexing them for lookup) doesn't
   * have to wait for the entire — potentially minutes-long — batch before
   * any single account becomes usable.
   */
  private async connectIds(
    ids: string[],
    onConnect?: (account: Account) => void,
    onError?: (id: string, error: unknown) => void,
  ): Promise<Account[]> {
    const accounts: Account[] = [];
    await Promise.all(
      ids.map((id) =>
        this.connectTracked(id, !this.opts.scheduleConnection)
          .then((account) => {
            accounts.push(account);
            onConnect?.(account);
          })
          .catch((err: unknown) => {
            console.warn(`[spacemolt] failed to connect "${id}": ${err}`);
            callHook(onError, 'onError', id, err);
          }),
      ),
    );
    return accounts;
  }

  /**
   * Wait for one connection start slot. The single rate limiter shared by
   * bulk connects (`connectIds`), their retries and every later reconnect
   * (`handleAccountDisconnected`), so the server's per-IP WS-connection cap
   * is respected by one mechanism. Rejects with the signal's reason if it
   * aborts first; an aborted waiter takes no slot.
   */
  private startSlot(signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const abort = () => reject(signal?.reason);
      if (signal?.aborted) {
        abort();
        return;
      }
      signal?.addEventListener('abort', abort, { once: true });
      this.startQueue.push({
        signal,
        start: () => {
          signal?.removeEventListener('abort', abort);
          resolve();
        },
      });
      void this.drainStartQueue();
    });
  }

  private async drainStartQueue(): Promise<void> {
    if (this.startQueueDraining) return;
    this.startQueueDraining = true;
    // Default stagger is derived from batchSize so a full batch can never
    // finish in under a minute regardless of how fast each connect() call
    // actually completes. A flat 250ms alone doesn't guarantee this: 100
    // accounts at 250ms apart, plus a healthy ~150-300ms connect time each,
    // finishes in ~45s — silently exceeding the server's 100/min per-IP
    // WS-connection cap (verified live: connecting 100 accounts this fast
    // trips it, hanging accounts 101+ instead of a clean rejection). An
    // explicit connectStaggerMs is trusted as the caller's deliberate
    // override, same as connectBatchSize <= 0 already opts out of batching
    // protection entirely.
    const batchSize = this.opts.connectBatchSize ?? 100;
    const stagger = this.opts.connectStaggerMs ?? (batchSize > 0 ? Math.ceil(CONNECT_RATE_WINDOW_MS / batchSize) : 250);
    const windowMs = this.opts.connectBatchWaitMs ?? 65_000;
    for (let next = this.startQueue.shift(); next; next = this.startQueue.shift()) {
      if (next.signal?.aborted) continue;
      await this.waitForStartBudget(batchSize, windowMs, next.signal);
      if (next.signal?.aborted) continue;
      const now = Date.now();
      this.nextConnectStartAt = now + stagger;
      if (batchSize > 0) this.recentStarts.push(now);
      next.start();
    }
    this.startQueueDraining = false;
  }

  /** Wait until the stagger has passed and the sliding window has room for one more start. */
  private async waitForStartBudget(batchSize: number, windowMs: number, signal?: AbortSignal): Promise<void> {
    for (;;) {
      const now = Date.now();
      while ((this.recentStarts[0] ?? now) <= now - windowMs) this.recentStarts.shift();
      const oldest = this.recentStarts[0] ?? now;
      const windowWait = batchSize > 0 && this.recentStarts.length >= batchSize ? oldest + windowMs - now : 0;
      const wait = Math.max(this.nextConnectStartAt - now, this.openAfter - now, windowWait);
      if (wait <= 0) return;
      try {
        await delay(wait, signal);
      } catch {
        // startSlot already rejected this waiter on abort. Drain the next one.
        return;
      }
    }
  }

  // --- access ---

  /** The connected account for an id, if connected. */
  account(id: string): Account | undefined {
    return this.connected.get(id);
  }
  /** All currently-connected accounts. */
  accounts(): Account[] {
    return [...this.connected.values()];
  }
  /** Ids of all currently-connected accounts. */
  ids(): string[] {
    return [...this.connected.keys()];
  }

  /**
   * Cancel the pending connect/register for `id` (queued, retrying or in
   * flight) and close its current account. Returns once the cancelled call
   * has settled; an abandoned attempt can no longer publish an account, but
   * a credential write it already started can still finish. Keeps
   * credentials. A later `connect(id)` can start a replacement.
   */
  async cancelConnection(id: string): Promise<void> {
    const pending = this.pending.get(id);
    pending?.controller.abort(new ConnectionClosedError('connection cancelled'));
    this.pending.delete(id);
    const account = this.connected.get(id);
    if (account) this.releaseAccount(account);
    await pending?.task.catch(() => {});
  }

  /** Close this exact account without deleting a newer connection or its stored credentials. */
  releaseAccount(account: Account): void {
    const { id } = account;
    if (id !== undefined && this.connected.get(id) === account) {
      this.pending.get(id)?.controller.abort(new ConnectionClosedError('account released'));
      this.connected.delete(id);
    }
    this.reconnects.get(account)?.abort(new ConnectionClosedError('account released'));
    account.close();
  }

  /** Close and forget an account, and remove its stored credentials. */
  async remove(id: string): Promise<void> {
    await this.cancelConnection(id);
    // An abandoned attempt's credential write must not land after the delete.
    await this.storeWrites.get(id)?.catch(() => {});
    await this.store.remove(id);
  }

  /** Close every connection and cancel every pending connect and reconnect (credentials remain in the store). */
  closeAll(): void {
    const err = new ConnectionClosedError('client closed');
    for (const { controller } of this.pending.values()) controller.abort(err);
    for (const controller of this.reconnects.values()) controller.abort(err);
    this.pending.clear();
    for (const account of this.connected.values()) account.close();
    this.connected.clear();
  }

  // --- internals ---

  /**
   * Reconnection for a client-managed account is driven here, not by the
   * `Account`'s own (disabled — see `createAccount`) reconnect logic: an
   * unexpected disconnect closes every affected account at once (e.g. a
   * game-server restart), and reconnecting through the same rate-limited
   * queue used for the initial connect — instead of each account racing its
   * own independent timer — is what keeps a mass reconnect from re-tripping
   * the server's per-IP WS-connection rate limit right as it recovers.
   *
   * Reconnects in place (`Account.reconnectOnce`, same instance) rather than
   * replacing the account with a new one: anything holding a direct
   * reference to this `Account` (e.g. a running loop, which captures it once
   * at start) keeps working transparently once the connection is restored,
   * instead of being welded to a now-dead instance nobody is driving.
   */
  private handleAccountDisconnected(id: string, account: Account, err: ConnectionClosedError): void {
    // A newer instance (the account was removed) has already superseded
    // this one, or a reconnect is already in flight for it — a socket
    // dropping again *during* reconnectOnce (e.g. another rate-limit close
    // before auth completes) re-fires this same listener on the same
    // persistent instance; without this check it would start a second,
    // parallel reconnect chain instead of letting the one already running
    // retry it. Keyed by instance, so a stale chain for a released account
    // cannot block a newer account with the same id.
    if (this.connected.get(id) !== account || this.reconnects.has(account)) {
      return;
    }

    if (isTerminalClose(err) || this.opts.reconnect === false) {
      this.connected.delete(id);
      this.notifyAccountDisconnected(id, err);
      return;
    }

    const controller = new AbortController();
    this.reconnects.set(account, controller);
    const { signal } = controller;
    // remove()/releaseAccount()/closeAll() can drop the account while this
    // waits or retries; from then on there is nothing to reconnect or report.
    const wanted = (): boolean => !signal.aborted && this.connected.get(id) === account;
    void this.withConnectRetry(
      () =>
        this.scheduleConnection(
          id,
          async () => {
            if (wanted()) await account.reconnectOnce();
          },
          signal,
        ),
      { signal, paced: !this.opts.scheduleConnection },
    )
      .then(() => {
        if (wanted()) this.notifyAccountReconnected(account);
      })
      .catch((reconnectErr: unknown) => {
        if (!wanted()) return;
        console.warn(`[spacemolt] failed to reconnect "${id}": ${reconnectErr}`);
        this.connected.delete(id);
        this.notifyAccountDisconnected(
          id,
          reconnectErr instanceof ConnectionClosedError && isTerminalClose(reconnectErr) ? reconnectErr : err,
        );
      })
      .finally(() => {
        if (this.reconnects.get(account) === controller) this.reconnects.delete(account);
      });
  }

  private createAccount(id: string, paced = false): Account {
    const account = new Account({
      id,
      url: this.opts.url,
      webSocketFactory: this.opts.webSocketFactory,
      onSend: this.opts.onSend && ((f) => this.opts.onSend?.(id, f)),
      onReceive: this.opts.onReceive && ((f) => this.opts.onReceive?.(id, f)),
      seedState: this.opts.seedState,
      serializeMutations: this.opts.serializeMutations,
      scheduleOpen: (request, open) => {
        // A host can hold a socket across a cooldown. Count its actual open
        // once, alongside the rest of the fleet.
        if (this.opts.scheduleOpen && !this.opts.scheduleConnection && (paced || this.reconnects.has(account))) {
          return this.opts.scheduleOpen(request, async () => {
            await this.startSlot(request.signal);
            await open();
          });
        }
        // Direct connects and host-paced attempts still share the retry deadline.
        const start = (): Promise<void> => {
          const wait = this.openAfter - Date.now();
          return wait > 0 ? delay(wait, request.signal).then(start) : open();
        };
        return this.opts.scheduleOpen ? this.opts.scheduleOpen(request, start) : start();
      },
      scheduleSend: this.opts.scheduleSend,
      maxRateLimitRetries: this.opts.maxRateLimitRetries,
      ipBackoff: this.ipBackoff,
      // The client owns reconnection for its managed accounts (see
      // handleAccountDisconnected) instead of each Account reconnecting
      // independently — always false here regardless of
      // SpacemoltClientOptions.reconnect, which now only controls whether
      // the *client* reconnects a dropped account, not how the Account
      // itself would.
      reconnect: false,
      fetchImpl: this.opts.fetchImpl,
      connectTimeoutMs: this.opts.connectTimeoutMs,
      queryTimeoutMs: this.opts.queryTimeoutMs,
      mutationTimeoutMs: this.opts.mutationTimeoutMs,
      credentials: async () => {
        const stored = await this.store.get(id);
        if (!stored) throw new Error(`no stored credentials for account "${id}"`);
        return stored.credentials;
      },
    });
    // Observe every refusal, including a failed registration or final retry.
    account.onDisconnected((err) => {
      const wait = retryAfterMsFromClose(err);
      if (wait !== undefined) this.openAfter = Math.max(this.openAfter, Date.now() + wait);
    });
    callHook(this.opts.onAccountCreated, 'onAccountCreated', account);
    return account;
  }

  private async capturePlayerId(stored: StoredAccount): Promise<void> {
    const playerId = this.connected.get(stored.id)?.player?.id;
    if (playerId && playerId !== stored.playerId) {
      await this.persist({ ...stored, playerId });
    }
  }

  /** `store.put`, tracked so `remove` can wait for a write still in flight. */
  private persist(stored: StoredAccount): Promise<void> {
    const write = this.store.put(stored);
    this.storeWrites.set(stored.id, write);
    const forget = () => {
      if (this.storeWrites.get(stored.id) === write) this.storeWrites.delete(stored.id);
    };
    write.then(forget, forget);
    return write;
  }
}

export type { AuthCredentials, CredentialStore, StoredAccount };
