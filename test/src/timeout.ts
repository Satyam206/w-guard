export class TimeoutError extends Error {
  constructor(label: string, ms: number) {
    super(`${label}_timeout_${ms}ms`);
    this.name = "TimeoutError";
  }
}

// Runs fn with a deadline. On expiry the signal is aborted (so a well-behaved call can cancel its
// request) and the returned promise rejects, even if fn ignores the signal. The abandoned call may
// still finish later: callers must treat a timeout as "outcome unknown", never as "did not happen".
export async function withTimeout<T>(
  ms: number,
  label: string,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort();
      reject(new TimeoutError(label, ms));
    }, ms);
  });
  try {
    return await Promise.race([fn(ctrl.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
