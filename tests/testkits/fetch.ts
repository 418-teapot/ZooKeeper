export type FetchHandler = (url: string) => Response;

export interface FetchMock {
  calls: string[];
  restoreFetch(): void;
}

const originalFetch = globalThis.fetch;

export function restoreFetch(): void {
  globalThis.fetch = originalFetch;
}

export function installFetchMock(handler: FetchHandler): FetchMock {
  const calls: string[] = [];
  globalThis.fetch = ((input: Parameters<typeof fetch>[0]) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    calls.push(url);
    return Promise.resolve(handler(url));
  }) as typeof fetch;
  return { calls, restoreFetch };
}
