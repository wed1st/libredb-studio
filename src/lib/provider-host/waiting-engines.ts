/**
 * The engines whose provider package was installed after this process started, so they open at its next start. A person
 * who picks one is told that it waits, in place of "unknown".
 *
 * They are read from the server store by whoever talks to it anyway, an apply in this process and the replica's report
 * every minute (src/lib/provider-install/waiting.ts), and never by a user's request. The record lives on `globalThis`
 * under a registered symbol, since Next.js bundles the instrumentation apart from the route handlers.
 */
import type { MissingEngine } from "./missing-engines";

interface Recorded {
  /** The digest of the set version it was read from, null where that version cannot be read. */
  readonly digest: string | null;
  readonly engines: readonly MissingEngine[];
}

const NONE: Recorded = Object.freeze({ digest: null, engines: Object.freeze([]) });

const KEY = Symbol.for("libredb-studio.waiting-engines");

type Holder = { [KEY]?: Recorded };

const recorded = (): Recorded => (globalThis as Holder)[KEY] ?? NONE;

/** Records `engines` as the ones that wait by the version of `digest`; the same ones stay the same list. */
export function recordWaitingEngines(digest: string | null, engines: readonly MissingEngine[]): void {
  const before = recorded().engines;
  const isSame = JSON.stringify(before) === JSON.stringify(engines);
  (globalThis as Holder)[KEY] = Object.freeze({ digest, engines: isSame ? before : Object.freeze([...engines]) });
}

/** The engines that wait for the restart: the same list, by reference, until they change. */
export const waitingEngines = (): readonly MissingEngine[] => recorded().engines;

/** The digest of the set version they were read from, or null. */
export const waitingSince = (): string | null => recorded().digest;

/** Test seam: forgets the record, as a new process would. */
export function forgetWaitingEngines(): void {
  delete (globalThis as Holder)[KEY];
}
