/**
 * Per-account local cache of the nine game-state sections.
 *
 * Seeded canonically from a full `V2GameState` snapshot (the `get_status`
 * query returns exactly this shape) and kept current by applying the section
 * deltas carried on every `action_result`. Each present delta section is a
 * complete replacement for that section — absent sections are left untouched
 * (the server's "absent means unchanged" contract).
 */

import type { GameState, StateDelta, StateSection } from '../protocol.ts';
import { STATE_SECTIONS } from '../protocol.ts';
import type { V2GameState, V2Location } from '../generated/openapi/types.gen.ts';

export class StateCache {
  private readonly state: GameState = {};
  private readonly lastWrite: Partial<Record<StateSection, number>> = {};
  private balance?: { order: number; credits: number };
  private pendingMove?: (location: V2Location) => V2Location;
  private sequence = 0;

  /** Order reads at send time, so a delayed reply cannot undo a newer read or push. */
  beginRead(): number {
    return ++this.sequence;
  }

  /** Block older reads even when the push lacks enough data for a patch. */
  invalidate(section: StateSection): void {
    if (section === 'location') this.pendingMove = undefined;
    this.lastWrite[section] = ++this.sequence;
  }

  /** A relocation can arrive before the first read supplies the system details. */
  moveLocation(move: (location: V2Location) => V2Location): StateSection[] {
    this.invalidate('location');
    if (!this.location) {
      this.pendingMove = move;
      return [];
    }
    this.state.location = move(this.location);
    return ['location'];
  }

  /**
   * Merge a query response. A full snapshot clears omitted sections, while
   * a partial read leaves them alone. Equal sections keep their identity and
   * wake no listener, but still prevent an older read from replacing them.
   */
  seed(snapshot: V2GameState, order = this.beginRead(), partial = false): StateSection[] {
    // A lean read can supply newer credits while a full read is still
    // fetching the rest of the player, including the first login snapshot.
    if (snapshot.player && this.balance && this.balance.order > order) {
      snapshot = { ...snapshot, player: { ...snapshot.player, credits: this.balance.credits } };
    }
    const changed = this.write(snapshot, order, partial ? 'partial' : 'full');
    const credits = snapshot.credits;
    if (
      partial &&
      typeof credits === 'number' &&
      order > Math.max(this.lastWrite.player ?? 0, this.balance?.order ?? 0)
    ) {
      this.balance = { order, credits };
      if (this.player && this.player.credits !== credits) {
        this.state.player = { ...this.player, credits };
        changed.unshift('player');
      }
    }
    return changed;
  }

  /**
   * Apply a delta, replacing each present section. Returns the sections that
   * changed (in `STATE_SECTIONS` order).
   */
  applyDelta(delta: StateDelta): StateSection[] {
    return this.write(delta, ++this.sequence, 'delta');
  }

  private write(snapshot: GameState, order: number, mode: 'full' | 'partial' | 'delta'): StateSection[] {
    const changed: StateSection[] = [];
    const switchedShip = this.ship && (snapshot.ship || mode === 'full') && this.ship.id !== snapshot.ship?.id;
    for (const section of STATE_SECTIONS) {
      if (section === 'location' && snapshot.location && this.pendingMove) {
        // Only an older snapshot needs the move. A newer read or delta stands alone.
        if ((this.lastWrite.location ?? 0) > order) {
          this.state.location = this.pendingMove(structuredClone(snapshot.location));
          changed.push(section);
        }
        this.pendingMove = undefined;
      }
      if ((this.lastWrite[section] ?? 0) > order) continue;
      // STATE_SECTIONS visits ship first. Never attach another ship's hold
      // or fit to a protected ship, or keep the old ones after a switch.
      if (
        section === 'ship' &&
        switchedShip &&
        Math.max(this.lastWrite.cargo ?? 0, this.lastWrite.modules ?? 0) > order
      ) {
        continue;
      }
      const shipData = section === 'cargo' || section === 'modules';
      if (shipData && (snapshot.ship || mode === 'full') && snapshot.ship?.id !== this.ship?.id) continue;
      const value = snapshot[section];
      if (value === undefined && mode !== 'full' && !(shipData && switchedShip)) continue;
      this.lastWrite[section] = order;
      const prev = this.state[section];
      if (value === undefined) {
        if (prev === undefined) continue;
        delete this.state[section];
      } else {
        if (mode !== 'delta' && prev && JSON.stringify(prev) === JSON.stringify(value)) continue;
        // A query's caller can edit its result independently of the cache.
        Object.assign(this.state, { [section]: mode === 'delta' ? value : structuredClone(value) });
      }
      changed.push(section);
    }
    return changed;
  }

  /**
   * Merge a partial patch into a single section in place, preserving that
   * section's other fields — unlike `applyDelta`/`seed`, which always
   * replace a section wholesale. For bridging data from outside the normal
   * action_result delta flow (e.g. observation pushes patching
   * `location`'s nearby-player fields) into the corresponding section.
   * No-ops (returns `[]`) if the section hasn't been seeded yet, since a
   * partial patch can't stand in for a section's required fields.
   */
  patchSection<S extends StateSection>(section: S, patch: Partial<GameState[S]>): StateSection[] {
    const current = this.state[section];
    if (current !== undefined || section === 'location') this.invalidate(section);
    if (current === undefined) return [];
    this.state[section] = { ...current, ...patch };
    return [section];
  }

  /** Live view of the cached state. Treat as read-only — do not mutate. */
  snapshot(): Readonly<GameState> {
    return this.state;
  }

  get player(): GameState['player'] {
    return this.state.player;
  }
  get ship(): GameState['ship'] {
    return this.state.ship;
  }
  get location(): GameState['location'] {
    return this.state.location;
  }
  get cargo(): GameState['cargo'] {
    return this.state.cargo;
  }
  get modules(): GameState['modules'] {
    return this.state.modules;
  }
  get missions(): GameState['missions'] {
    return this.state.missions;
  }
  get skills(): GameState['skills'] {
    return this.state.skills;
  }
  /**
   * Active intact-ship recovery operations assigned to this player, including
   * prizes in transit or stalled outside the current POI. Refreshed by the
   * deltas of the player's own prize commands (`claim_prize`, `service_prize`)
   * and by `refresh()` — the `prize_update`/`ship_captured` pushes do not carry
   * a delta, so this is not a live feed.
   */
  get prizeRecoveries(): GameState['prize_recoveries'] {
    return this.state.prize_recoveries;
  }
  /** True when a tick-deferred action is queued for this account. */
  get hasPendingAction(): boolean {
    return this.state.queue?.has_pending ?? false;
  }
  get credits(): number | undefined {
    return this.state.player?.credits;
  }
}
