/**
 * Sends saves one after another when each replaces everything the one before it held. A save whose
 * turn comes with a newer one waiting is not sent: the newer one would replace it anyway.
 */
export function createSaves() {
  let turn: Promise<void> = Promise.resolve();
  let started = 0;
  let waiting = 0;
  let afterLast: (() => void) | undefined;
  return {
    /** How many saves were asked for so far, sent or not. */
    started: () => started,
    /** How many of them are on their way or waiting for their turn. */
    waiting: () => waiting,
    whenOver(read: () => void) {
      if (waiting === 0) read();
      else afterLast = read;
    },
    /** Resolves once this save is over. Only the latest one's answer or failure is passed on. */
    save<T>(send: () => Promise<T>, onAnswer: (answer: T) => void, onFailure: () => void): Promise<void> {
      const mine = ++started;
      const before = turn;
      waiting++;
      turn = (async () => {
        try {
          await before;
          // Asked now and not when the save was queued: only now is it known what came after it.
          if (mine !== started) return;
          const answer = await send();
          if (mine === started) onAnswer(answer);
        } catch {
          if (mine === started) onFailure();
        } finally {
          waiting--;
          if (waiting === 0) {
            const read = afterLast;
            afterLast = undefined;
            read?.();
          }
        }
      })();
      return turn;
    },
  };
}
