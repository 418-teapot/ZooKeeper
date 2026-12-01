/** Runs tasks one at a time; a queued task starts after the previous ends. */
export type Sequencer = <T>(fn: () => Promise<T>) => Promise<T>;

/** Creates a sequencer that dispatches queued tasks in arrival order. */
export function createSequencer(): Sequencer {
  const waiting: Array<() => void> = [];
  let busy = false;

  const release = (): void => {
    const next = waiting.shift();
    if (next === undefined) busy = false;
    else next();
  };

  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = async (): Promise<T> => {
      busy = true;
      try {
        return await fn();
      } finally {
        release();
      }
    };
    if (!busy) return run();
    return new Promise<void>((resolve) => waiting.push(resolve)).then(run);
  };
}
