export type CommandResult<T> = { ok: true; value: T; replay: boolean } | { ok: false; reason: string };

export function fail(reason: string): CommandResult<never> {
  return { ok: false, reason };
}

export function succeed<T>(value: T, replay = false): CommandResult<T> {
  return { ok: true, value, replay };
}
