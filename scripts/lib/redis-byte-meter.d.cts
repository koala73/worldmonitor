export interface RedisByteRow {
  redis_command: string;
  key_family: string;
  calls: number;
  commands: number;
  redis_req_bytes: number;
  redis_res_bytes: number;
}

export interface RedisByteMeter {
  fetch: typeof fetch;
  wrapNodeHttp: <M extends { request: (...args: never[]) => unknown }>(httpModule: M) => Pick<M, 'request'>;
  drain: () => RedisByteRow[];
}

export function keyFamily(key: unknown): string;
export function createRedisByteMeter(options: { redisUrl: string | (() => string | undefined); fetchImpl: typeof fetch }): RedisByteMeter;
export function installRedisByteMeter(): RedisByteMeter | null;
export function buildRedisByteEvents<S extends Record<string, string>>(
  rows: RedisByteRow[],
  source: S,
): Array<RedisByteRow & S & { _time: string; event_type: 'redis_bytes' }>;
