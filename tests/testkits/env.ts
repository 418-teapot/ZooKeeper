export function saveEnv(key: string): string | undefined {
  return process.env[key];
}

export function restoreEnv(key: string, saved: string | undefined): void {
  if (saved === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = saved;
  }
}
