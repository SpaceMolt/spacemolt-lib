/**
 * Correlates server response frames to in-flight requests by `request_id`.
 *
 * Two request shapes:
 *   - query    resolves on the synchronous `result` frame.
 *   - mutation is usually two-phase: a `result` ack (pending marker set)
 *              arrives first, then — possibly many ticks later — an
 *              `action_result` (resolve) or `action_error` (reject). A
 *              synchronous validation failure short-circuits to an `error`
 *              frame (reject).
 *              But some mutation-classified actions resolve synchronously in
 *              a single `result` frame with no pending marker anywhere —
 *              nothing was queued, so no `action_result` is ever coming (e.g.
 *              `craft`/`recycle` with `dry_run: true`, which explicitly
 *              queues nothing). That `result` frame is treated as the final
 *              outcome instead of an ack, or the request would wait forever
 *              for an `action_result` the server was never going to send.
 *
 * The pending marker's location in structuredContent is NOT consistent
 * across actions — verified live against the real server: `scan`/`undock`
 * carry it at the top level (`{pending: true, command, message}`), while
 * `jump` nests it under `details` (`{details: {pending: true, command,
 * message}, location: {...}, queue: {...}}`). Checking only the top level
 * (an earlier version of this file did) misreads a real jump ack as the
 * "nothing queued" case, resolving it immediately instead of waiting for the
 * real outcome — which released the next queued mutation before the
 * previous one actually executed, and the server correctly rejected it with
 * `action_pending`, collapsing a whole multi-hop route in milliseconds.
 *
 * Frames may interleave arbitrarily on the wire, so nothing here assumes
 * ordering beyond per-request_id sequencing.
 */

import type { MutationAck, MutationResult, QueryResult, RawFrame } from '../protocol.ts';
import { isActionErrorFrame, isActionResultFrame, isErrorFrame, isResultFrame } from '../protocol.ts';
import { type ConnectionClosedError, errorFromActionFrame, errorFromFrame, SpacemoltError } from '../errors.ts';
import { isRecord } from '../validation.ts';

export type RequestKind = 'query' | 'mutation';

/**
 * Extracts the pending ack from a mutation's `result` frame structuredContent,
 * checking both known locations the flag has been observed in (see the
 * module doc comment). Returns undefined if neither location flags pending —
 * meaning this frame is the final outcome, not an ack. The server's
 * `auto_docked`/`auto_undocked` flags are carried through when present, so a
 * caller learns at ack time that the server moved its ship.
 */
function extractPendingAck(structured: Record<string, unknown> | undefined): MutationAck | undefined {
  if (!structured) return undefined;
  const details = structured.details;
  const source =
    structured.pending === true ? structured : isRecord(details) && details.pending === true ? details : undefined;
  if (!source) return undefined;
  return {
    pending: true,
    command: String(source.command ?? ''),
    message: String(source.message ?? ''),
    ...(typeof source.auto_docked === 'boolean' && { auto_docked: source.auto_docked }),
    ...(typeof source.auto_undocked === 'boolean' && { auto_undocked: source.auto_undocked }),
  };
}

interface PendingBase {
  reject: (err: Error) => void;
}
interface PendingQuery extends PendingBase {
  kind: 'query';
  resolve: (value: QueryResult) => void;
  onResult?: (result: QueryResult) => void;
}
interface PendingMutation extends PendingBase {
  kind: 'mutation';
  resolve: (value: MutationResult) => void;
  ack?: MutationAck;
  /** Optional hook fired when the pending ack arrives, before the outcome. */
  onAck?: (ack: MutationAck) => void;
}
type Pending = PendingQuery | PendingMutation;

export class Correlator {
  private readonly pending = new Map<string, Pending>();

  /** Register a query request; resolves on its `result` frame. */
  awaitQuery(requestId: string, onResult?: (result: QueryResult) => void): Promise<QueryResult> {
    return new Promise<QueryResult>((resolve, reject) => {
      this.pending.set(requestId, { kind: 'query', resolve, reject, onResult });
    });
  }

  /** Register a mutation request; resolves on its `action_result` outcome. */
  awaitMutation(requestId: string, onAck?: (ack: MutationAck) => void): Promise<MutationResult> {
    return new Promise<MutationResult>((resolve, reject) => {
      this.pending.set(requestId, { kind: 'mutation', resolve, reject, onAck });
    });
  }

  has(requestId: string): boolean {
    return this.pending.has(requestId);
  }

  /** Drop a pending request without settling it (e.g. after the caller gave up on a timeout). */
  cancel(requestId: string): void {
    this.pending.delete(requestId);
  }

  /**
   * Feed a frame to the correlator. Returns true if the frame was consumed
   * (matched an in-flight request), false otherwise (caller treats it as a
   * push frame).
   */
  handle(frame: RawFrame): boolean {
    const requestId = frame.request_id;
    if (!requestId) return false;
    const pending = this.pending.get(requestId);
    if (!pending) return false;

    switch (frame.type) {
      case 'result': {
        if (!isResultFrame(frame)) return this.rejectInvalidResponse(requestId, pending, frame.type);
        const payload = frame.payload;
        if (pending.kind === 'query') {
          this.pending.delete(requestId);
          const result = { result: payload.result, structuredContent: payload.structuredContent };
          try {
            pending.onResult?.(result);
            pending.resolve(result);
          } catch (err) {
            pending.reject(err instanceof Error ? err : new Error(String(err)));
          }
          return true;
        }
        const structured = payload.structuredContent;
        const ack = extractPendingAck(structured);
        if (!ack) {
          // Not an ack — this mutation resolved synchronously and nothing was
          // queued (e.g. a dry_run quote), so there's no action_result to
          // wait for. Settle now with this frame as the whole answer: no
          // state changed, so the only meaningful content is structuredContent
          // itself, carried as delta.details same as a real outcome would.
          this.pending.delete(requestId);
          pending.resolve({
            command: String(structured?.command ?? ''),
            tick: 0,
            delta: { details: structured },
          });
          return true;
        }
        // mutation: this is the pending ack — record it and keep waiting for
        // the action_result outcome.
        pending.ack = ack;
        pending.onAck?.(ack);
        return true;
      }
      case 'action_result': {
        if (pending.kind !== 'mutation') return true;
        if (!isActionResultFrame(frame)) return this.rejectInvalidResponse(requestId, pending, frame.type);
        const payload = frame.payload;
        this.pending.delete(requestId);
        pending.resolve({
          command: payload.command,
          tick: payload.tick,
          delta: payload.result,
          autoDocked: payload.auto_docked,
          autoUndocked: payload.auto_undocked,
        });
        return true;
      }
      case 'action_error': {
        if (!isActionErrorFrame(frame)) return this.rejectInvalidResponse(requestId, pending, frame.type);
        this.pending.delete(requestId);
        pending.reject(errorFromActionFrame(frame));
        return true;
      }
      case 'error': {
        if (!isErrorFrame(frame)) return this.rejectInvalidResponse(requestId, pending, frame.type);
        this.pending.delete(requestId);
        pending.reject(errorFromFrame(frame));
        return true;
      }
      default:
        return false;
    }
  }

  /** Reject every in-flight request — used when the socket closes. */
  rejectAll(err: ConnectionClosedError | SpacemoltError): void {
    for (const pending of this.pending.values()) pending.reject(err);
    this.pending.clear();
  }

  private rejectInvalidResponse(requestId: string, pending: Pending, frameType: string): true {
    this.pending.delete(requestId);
    pending.reject(new SpacemoltError('invalid_response', `Malformed ${frameType} frame for request ${requestId}`));
    return true;
  }
}
