// lib/peer/outbox-handover.ts — what happens to a person-level entry of this device's STORE outbox that
// this device may no longer write (it is not the master): it becomes a `person.write` call in the master's
// waiting-note queue (`PersonQueueKeeper.fromStoreOutbox`, files only), keeping the time it was made.
//
// The daemon wires `outboxHandOver(personQueue)` into `Outbox.onRefused`; `ks-flow port-store recopy`
// (lib/recopy.ts) wires the same function over a keeper it builds with `keeperForCli`, so the two cannot
// drift: `handed` → the outbox removes the entry; `later` → it stays (the settings here still name this
// device as the master, or the hand-over threw); `no` → the outbox moves it to failed/ (a write that
// `person.write` cannot carry).
import type { OutboxEntry, Refused } from '../db/outbox.js';
import { fileMasterId, readBoardSettings } from '../sharedsettings.js';
import { AwayQueue } from './away-queue.js';
import { outboxDir } from './layout.js';
import { PersonQueueKeeper } from './person-queue.js';

/** The answer the store outbox's flusher gets for a refused entry (`Outbox.onRefused`). */
export function outboxHandOver(keeper: Pick<PersonQueueKeeper, 'fromStoreOutbox'>): (e: OutboxEntry, file: string) => Refused {
  return (e, file) => keeper.fromStoreOutbox({ path: e.path, op: e.op, data: e.data, at: e.at, file });
}

/**
 * A keeper for a process that is not the daemon (the CLI): the master is read from board-settings.json the way
 * the store's `refuse` reads it (this device when none is named); nothing is sent (the daemon's net does that
 * when it runs: the call waits in `<dataDir>/peer-outbox/<master>/`), nothing is applied here.
 */
export function keeperForCli(o: { dataDir: string; self: string; log?: (msg: string) => void }): PersonQueueKeeper {
  return new PersonQueueKeeper({
    queue: new AwayQueue({ dir: outboxDir(o.dataDir), log: o.log }),
    self: o.self,
    master: () => fileMasterId(readBoardSettings(o.dataDir)) ?? o.self,
    taking: () => false,
    linked: () => false,
    apply: async () => {
      throw new Error('the CLI does not apply waiting notes');
    },
    kick: () => {},
    log: o.log,
  });
}
