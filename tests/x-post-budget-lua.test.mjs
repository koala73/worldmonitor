import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { lua, lauxlib, lualib, to_luastring, to_jsstring } from 'fengari';
import {
  RESERVE_LUA,
  SETTLE_LUA,
  ACK_RECEIPTS_LUA,
  STATUS_LUA,
  DEFAULT_X_POST_DAILY_LIMIT,
  DEFAULT_X_POST_MONTHLY_LIMIT,
  DEFAULT_X_CURATED_DAILY_COVERAGE_POSTS,
  DEFAULT_X_DAILY_COVERAGE_POSTS,
  JAPAN_MOD_X_SLOT_POSTS,
  X_SHARED_COVERAGE_MODEL,
  createXPostBudget,
  xPostBudgetServiceStatus,
} from '../scripts/lib/x-post-budget.cjs';
import { pollXFeed } from '../scripts/lib/x-news-accounts.cjs';
import { fetchJapanXOutcome, JAPAN_X_ACCOUNT_ID } from '../scripts/cross-strait-activity/japan-x.mjs';
import { MAX_COMPANY_MONITORING_X_RETURNED_POSTS } from '../scripts/lib/company-monitoring-x-provider.mjs';

const DAY_KEY = 'intelligence:x-post-budget:v1:day:2026-09-02';
const MONTH_KEY = 'intelligence:x-post-budget:v1:month:2026-09';
const RESERVATION_KEY = 'intelligence:x-post-budget:v1:reservation:test';
const ONCE_KEY = 'intelligence:x-post-budget:v1:once:2026-09-02:curated-feed:deletion-audit';
const COVERAGE_HOLD_KEY = 'intelligence:x-post-budget:v1:coverage-held:2026-09-02';
const COVERAGE_MODEL_KEY = 'intelligence:x-post-budget:v1:coverage-model:2026-09-02';
const COVERAGE_MARKER_KEY = 'intelligence:x-post-budget:v1:coverage-accounted:2026-09-02:timeline-a';
const RECEIPT_KEY = 'intelligence:x-post-budget:v1:receipt:timeline-a';
const INFLIGHT_KEY = 'intelligence:x-post-budget:v1:receipt-inflight:timeline-a';
const DAY_EXPIRES_AT = 1_788_566_400;
const MONTH_EXPIRES_AT = 1_791_158_400;

function makeRedis(initial = {}, nowMs = Date.parse('2026-09-02T12:00:00.000Z')) {
  const store = new Map(Object.entries(initial).map(([key, value]) => [key, String(value)]));
  const expirations = new Map();
  const commands = [];
  return {
    store,
    expirations,
    commands,
    call(command, args) {
      const verb = String(command).toUpperCase();
      commands.push([verb, ...args]);
      if (verb === 'GET') return store.has(args[0]) ? store.get(args[0]) : false;
      if (verb === 'TIME') {
        return [Math.floor(nowMs / 1000), (nowMs % 1000) * 1000];
      }
      if (verb === 'EXISTS') return store.has(args[0]) ? 1 : 0;
      if (verb === 'INCRBY') {
        const next = Number(store.get(args[0]) ?? 0) + Number(args[1]);
        store.set(args[0], String(next));
        return next;
      }
      if (verb === 'EXPIREAT') {
        expirations.set(args[0], Number(args[1]));
        return 1;
      }
      if (verb === 'DEL') return store.delete(args[0]) ? 1 : 0;
      if (verb === 'SET') {
        store.set(args[0], String(args[1]));
        if (args[2]) expirations.set(args[0], { mode: args[2], value: Number(args[3]) });
        return 'OK';
      }
      throw new Error(`Redis double does not implement ${verb}`);
    },
  };
}

function pushValue(L, value) {
  if (value === null || value === undefined) { lua.lua_pushnil(L); return; }
  if (typeof value === 'number') { lua.lua_pushnumber(L, value); return; }
  if (typeof value === 'boolean') { lua.lua_pushboolean(L, value); return; }
  if (typeof value === 'string') { lua.lua_pushstring(L, to_luastring(value)); return; }
  lua.lua_createtable(L, value.length, 0);
  value.forEach((entry, index) => {
    pushValue(L, entry);
    lua.lua_seti(L, -2, index + 1);
  });
}

function runScript(script, keys, args, redis, returnLength) {
  const L = lauxlib.luaL_newstate();
  lualib.luaL_openlibs(L);
  lua.lua_createtable(L, 0, 1);
  lua.lua_pushjsclosure(L, (state) => {
    const command = to_jsstring(lua.lua_tostring(state, 1));
    const commandArgs = [];
    for (let index = 2; index <= lua.lua_gettop(state); index += 1) {
      commandArgs.push(to_jsstring(lua.lua_tostring(state, index)));
    }
    pushValue(state, redis.call(command, commandArgs));
    return 1;
  }, 0);
  lua.lua_setfield(L, -2, to_luastring('call'));
  lua.lua_setglobal(L, to_luastring('redis'));
  pushValue(L, keys);
  lua.lua_setglobal(L, to_luastring('KEYS'));
  pushValue(L, args.map(String));
  lua.lua_setglobal(L, to_luastring('ARGV'));

  const luaError = () => {
    const raw = lua.lua_tostring(L, -1);
    return raw ? to_jsstring(raw) : '<no Lua error text>';
  };
  if (lauxlib.luaL_loadstring(L, to_luastring(script)) !== lua.LUA_OK) {
    assert.fail(`script failed to compile: ${luaError()}`);
  }
  if (lua.lua_pcall(L, 0, 1, 0) !== lua.LUA_OK) {
    assert.fail(`script failed: ${luaError()}`);
  }
  if (returnLength == null) return lua.lua_tonumber(L, -1);
  assert.equal(lua.lua_type(L, -1), lua.LUA_TTABLE);
  const returned = [];
  for (let index = 1; index <= returnLength; index += 1) {
    lua.lua_geti(L, -1, index);
    const type = lua.lua_type(L, -1);
    returned.push(type === lua.LUA_TNIL
      ? ''
      : type === lua.LUA_TNUMBER
        ? lua.lua_tonumber(L, -1)
        : to_jsstring(lua.lua_tostring(L, -1)));
    lua.lua_pop(L, 1);
  }
  return returned;
}

const reserveArgs = (
  requested,
  coverageTotal = 0,
  coverageUnit = 0,
  oncePerDay = false,
  hasReceipt = false,
  deadlineMs = 0,
) => [
  requested,
  coverageTotal,
  600,
  20_000,
  DAY_EXPIRES_AT,
  MONTH_EXPIRES_AT,
  3600,
  oncePerDay ? 1 : 0,
  coverageUnit,
  coverageUnit > 0 ? 1 : 0,
  hasReceipt ? 1 : 0,
  `fixed-slots-v1:${coverageTotal}`,
  deadlineMs,
];

const budgetKeys = (
  reservationKey = RESERVATION_KEY,
  coverageMarkerKey = COVERAGE_MARKER_KEY,
  receiptKey = RECEIPT_KEY,
  inflightKey = INFLIGHT_KEY,
) => [
  DAY_KEY,
  MONTH_KEY,
  reservationKey,
  ONCE_KEY,
  COVERAGE_HOLD_KEY,
  coverageMarkerKey,
  receiptKey,
  inflightKey,
  COVERAGE_MODEL_KEY,
];

const settleKeys = (
  reservationKey = RESERVATION_KEY,
  onceKey = ONCE_KEY,
  coverageMarkerKey = COVERAGE_MARKER_KEY,
) => [
  DAY_KEY,
  MONTH_KEY,
  reservationKey,
  COVERAGE_HOLD_KEY,
  RECEIPT_KEY,
  INFLIGHT_KEY,
  onceKey,
  coverageMarkerKey,
];
const settleArgs = (actual, receiptJson = '', receiptHash = '-', options = {}) => {
  const normalized = typeof options === 'boolean'
    ? { hasReceiptScope: options, storeReceipt: options }
    : options;
  return [
    actual,
    DAY_EXPIRES_AT,
    normalized.hasReceiptScope ? 1 : 0,
    receiptJson,
    receiptHash,
    normalized.storeReceipt ? 1 : 0,
    normalized.hasOnce ? 1 : 0,
    normalized.completeOnce ? 1 : 0,
    normalized.hasCoverageUnit ? 1 : 0,
    normalized.completeCoverage ? 1 : 0,
    normalized.coverageUnit ?? 0,
  ];
};

describe('X Post budget Lua, executed', () => {
  it('admits a reservation that lands exactly on both limits', () => {
    const redis = makeRedis({ [DAY_KEY]: 590, [MONTH_KEY]: 19_990 });
    const returned = runScript(RESERVE_LUA, budgetKeys(), reserveArgs(10), redis, 6);
    assert.deepEqual(returned, [1, 600, 20_000, 0, 0, '']);
    assert.equal(redis.store.get(DAY_KEY), '600');
    assert.equal(redis.store.get(MONTH_KEY), '20000');
    assert.equal(redis.store.get(RESERVATION_KEY), '10');
  });

  it('rejects an over-limit reservation without moving either counter', () => {
    const redis = makeRedis({ [DAY_KEY]: 591, [MONTH_KEY]: 10_000 });
    const returned = runScript(RESERVE_LUA, budgetKeys(), reserveArgs(10), redis, 6);
    assert.deepEqual(returned, [0, 591, 10_000, 1, 0, '']);
    assert.equal(redis.store.get(DAY_KEY), '591');
    assert.equal(redis.store.get(MONTH_KEY), '10000');
    assert.equal(redis.store.has(RESERVATION_KEY), false);
    assert.equal(redis.commands.some(([verb]) => verb === 'INCRBY'), false);
  });

  it('rejects a reservation when only the monthly limit binds', () => {
    const redis = makeRedis({ [DAY_KEY]: 100, [MONTH_KEY]: 19_991 });
    const returned = runScript(RESERVE_LUA, budgetKeys(), reserveArgs(10), redis, 6);
    assert.deepEqual(returned, [0, 100, 19_991, 2, 0, '']);
    assert.equal(redis.store.get(DAY_KEY), '100');
    assert.equal(redis.store.get(MONTH_KEY), '19991');
    assert.equal(redis.store.has(RESERVATION_KEY), false);
    assert.equal(redis.commands.some(([verb]) => verb === 'INCRBY'), false);
  });

  it('refunds unused capacity once and makes identical settlement retries idempotent', () => {
    const redis = makeRedis({
      [DAY_KEY]: 10,
      [MONTH_KEY]: 110,
      [RESERVATION_KEY]: 10,
    });
    const first = runScript(SETTLE_LUA, settleKeys(), settleArgs(3), redis, 6);
    assert.deepEqual(first, [1, 3, 103, 10, 3, 0]);
    const incrementsAfterFirst = redis.commands.filter(([verb]) => verb === 'INCRBY').length;
    const retry = runScript(SETTLE_LUA, settleKeys(), settleArgs(3), redis, 6);
    assert.deepEqual(retry, [2, 3, 103, 0, 3, 0]);
    assert.equal(redis.commands.filter(([verb]) => verb === 'INCRBY').length, incrementsAfterFirst);
    assert.equal(redis.store.get(RESERVATION_KEY), 'settled:3:-');
  });

  it('never refunds a conflicting retry or an impossible returned count', () => {
    const settledRedis = makeRedis({
      [DAY_KEY]: 3,
      [MONTH_KEY]: 103,
      [RESERVATION_KEY]: 'settled:3:-',
    });
    assert.deepEqual(
      runScript(SETTLE_LUA, settleKeys(), settleArgs(4), settledRedis, 6),
      [-2, 3, 103, 0, 3, 0],
    );
    assert.equal(settledRedis.commands.some(([verb]) => verb === 'INCRBY'), false);

    const overMaxRedis = makeRedis({
      [DAY_KEY]: 10,
      [MONTH_KEY]: 110,
      [RESERVATION_KEY]: 10,
    });
    assert.deepEqual(
      runScript(SETTLE_LUA, settleKeys(), settleArgs(11), overMaxRedis, 6),
      [-1, 10, 110, 10, 11, 0],
    );
    assert.equal(overMaxRedis.store.get(DAY_KEY), '10');
    assert.equal(overMaxRedis.store.get(MONTH_KEY), '110');
  });

  it('claims the deletion audit once per UTC day without charging a second replica', () => {
    const redis = makeRedis();
    const first = runScript(RESERVE_LUA, budgetKeys('reservation:a', 'coverage:audit'), reserveArgs(25, 25, 25, true), redis, 6);
    const settled = runScript(
      SETTLE_LUA,
      settleKeys('reservation:a', ONCE_KEY, 'coverage:audit'),
      settleArgs(25, '', '-', {
        hasOnce: true,
        completeOnce: true,
        hasCoverageUnit: true,
        completeCoverage: true,
        coverageUnit: 25,
      }),
      redis,
      6,
    );
    const second = runScript(RESERVE_LUA, budgetKeys('reservation:b', 'coverage:audit'), reserveArgs(25, 25, 25, true), redis, 6);
    assert.deepEqual(first, [1, 25, 25, 0, 0, '']);
    assert.deepEqual(settled, [1, 25, 25, 25, 25, 0]);
    assert.deepEqual(second, [0, 25, 25, 3, 0, '']);
    assert.equal(redis.store.get(DAY_KEY), '25');
    assert.equal(redis.store.get(MONTH_KEY), '25');
    assert.equal(redis.store.has('reservation:b'), false);
  });

  it('refunds a completed failure without reopening once-per-day work', () => {
    const redis = makeRedis();
    runScript(RESERVE_LUA, budgetKeys('reservation:a', 'coverage:audit'), reserveArgs(25, 25, 25, true), redis, 6);
    const settled = runScript(
      SETTLE_LUA,
      settleKeys('reservation:a', ONCE_KEY, 'coverage:audit'),
      settleArgs(0, '', '-', {
        hasOnce: true,
        completeOnce: false,
        hasCoverageUnit: true,
        completeCoverage: false,
        coverageUnit: 25,
      }),
      redis,
      6,
    );
    assert.deepEqual(settled, [1, 0, 0, 25, 0, 0]);
    assert.equal(redis.store.get(ONCE_KEY), 'done');
    assert.equal(redis.store.get(COVERAGE_HOLD_KEY), '0');
    assert.deepEqual(
      runScript(RESERVE_LUA, budgetKeys('reservation:b', 'coverage:audit'), reserveArgs(25, 25, 25, true), redis, 6),
      [0, 0, 0, 3, 0, ''],
    );
  });

  it('does not admit the same coverage slot again after an unknown outcome', () => {
    const redis = makeRedis();
    assert.deepEqual(
      runScript(RESERVE_LUA, budgetKeys('reservation:first'), reserveArgs(5, 505, 5), redis, 6),
      [1, 5, 5, 0, 500, ''],
    );
    assert.equal(redis.store.get(COVERAGE_MARKER_KEY), '1');
    assert.equal(redis.store.get(COVERAGE_HOLD_KEY), '500');
    assert.deepEqual(
      runScript(RESERVE_LUA, budgetKeys('reservation:retry'), reserveArgs(5, 505, 5), redis, 6),
      [0, 5, 5, 3, 500, ''],
    );
    assert.equal(redis.store.get(DAY_KEY), '5');
  });

  it('rejects an expired source slot before it initializes or spends the daily hold', () => {
    const deadlineMs = Date.parse('2026-09-02T12:15:00.000Z');
    const redis = makeRedis({}, deadlineMs);
    assert.deepEqual(
      runScript(
        RESERVE_LUA,
        budgetKeys('reservation:expired', 'coverage:expired'),
        reserveArgs(5, 505, 5, false, true, deadlineMs),
        redis,
        6,
      ),
      [0, 0, 0, 7, 0, ''],
    );
    assert.equal(redis.store.size, 0);
  });

  it('refuses to convert a legacy coverage hold before the staged UTC rollover', () => {
    const redis = makeRedis({
      [DAY_KEY]: 3,
      [MONTH_KEY]: 103,
      [COVERAGE_HOLD_KEY]: 500,
    });
    const returned = runScript(
      RESERVE_LUA,
      budgetKeys('reservation:list-slot', 'coverage:list-slot'),
      reserveArgs(5, 505, 5, false, true),
      redis,
      6,
    );
    assert.deepEqual(returned, [0, 3, 103, 6, 500, '']);
    assert.equal(redis.store.has('reservation:list-slot'), false);
    assert.equal(redis.store.get(DAY_KEY), '3');
    assert.equal(redis.store.get(COVERAGE_HOLD_KEY), '500');
  });

  it('migrates a lower same-day fixed-slots model without reclaiming spent Posts', () => {
    const redis = makeRedis({
      [DAY_KEY]: 5,
      [MONTH_KEY]: 105,
      [COVERAGE_HOLD_KEY]: 592,
      [COVERAGE_MODEL_KEY]: 'fixed-slots-v1:597',
    });
    const returned = runScript(
      RESERVE_LUA,
      budgetKeys('reservation:new-model', 'coverage:new-model'),
      reserveArgs(5, 505, 5, false, true),
      redis,
      6,
    );
    assert.deepEqual(returned, [1, 10, 110, 0, 495, '']);
    assert.equal(redis.store.get(DAY_KEY), '10');
    assert.equal(redis.store.get(MONTH_KEY), '110');
    assert.equal(redis.store.get(COVERAGE_HOLD_KEY), '495');
    assert.equal(redis.store.get(COVERAGE_MODEL_KEY), 'fixed-slots-v1:505');

    const second = runScript(
      RESERVE_LUA,
      budgetKeys(
        'reservation:second-poller',
        'coverage:second-poller',
        'receipt:second-poller',
        'inflight:second-poller',
      ),
      reserveArgs(5, 505, 5, false, true),
      redis,
      6,
    );
    assert.deepEqual(second, [1, 15, 115, 0, 490, '']);
    assert.equal(redis.store.get(COVERAGE_HOLD_KEY), '490');
    assert.equal(redis.store.get(COVERAGE_MODEL_KEY), 'fixed-slots-v1:505');
  });

  it('rejects unsafe coverage states without changing Redis', () => {
    const cases = [
      ['upward model', 495, 'fixed-slots-v1:500'],
      ['cross-version model', 592, 'fixed-slots-v2:597'],
      ['malformed model', 592, 'not-a-model'],
      ['hold without model', 592, undefined],
      ['model without hold', undefined, 'fixed-slots-v1:597'],
      ['noncanonical model', 592, 'fixed-slots-v1:0597'],
      ['noncanonical hold', '0592', 'fixed-slots-v1:597'],
      ['negative hold', -1, 'fixed-slots-v1:597'],
      ['fractional hold', 592.5, 'fixed-slots-v1:597'],
      ['hold over stored total', 598, 'fixed-slots-v1:597'],
      ['spent Posts over new total', 91, 'fixed-slots-v1:597'],
      ['effective hold below the unit', 96, 'fixed-slots-v1:597'],
    ];

    for (const [label, hold, model] of cases) {
      const initial = { [DAY_KEY]: 5, [MONTH_KEY]: 105 };
      if (hold !== undefined) initial[COVERAGE_HOLD_KEY] = hold;
      if (model !== undefined) initial[COVERAGE_MODEL_KEY] = model;
      const redis = makeRedis(initial);
      const before = [...redis.store];
      const returned = runScript(
        RESERVE_LUA,
        budgetKeys(`reservation:unsafe:${label}`, `coverage:unsafe:${label}`),
        reserveArgs(5, 505, 5),
        redis,
        6,
      );
      assert.equal(returned[0], 0, label);
      assert.equal(returned[3], 6, label);
      assert.deepEqual([...redis.store], before, label);
      assert.equal(redis.expirations.size, 0, label);
    }
  });

  it('reads day and month counters without changing them', () => {
    const redis = makeRedis({ [DAY_KEY]: 25, [MONTH_KEY]: 425 });
    assert.deepEqual(
      runScript(STATUS_LUA, [DAY_KEY, MONTH_KEY, COVERAGE_HOLD_KEY, COVERAGE_MODEL_KEY], [], redis, 5),
      [25, 425, 0, 0, ''],
    );
    assert.deepEqual(redis.commands, [
      ['GET', DAY_KEY],
      ['GET', MONTH_KEY],
      ['GET', COVERAGE_HOLD_KEY],
      ['GET', COVERAGE_MODEL_KEY],
    ]);
  });

  it('reports partial coverage state as invalid to current and prior callers', () => {
    const redis = makeRedis({
      [DAY_KEY]: 3,
      [MONTH_KEY]: 103,
      [COVERAGE_HOLD_KEY]: 500,
    });
    assert.deepEqual(
      runScript(STATUS_LUA, [DAY_KEY, MONTH_KEY, COVERAGE_HOLD_KEY, COVERAGE_MODEL_KEY], [], redis, 5),
      [3, 103, 500, -1, ''],
    );

    const modelOnlyRedis = makeRedis({
      [DAY_KEY]: 3,
      [MONTH_KEY]: 103,
      [COVERAGE_MODEL_KEY]: 'fixed-slots-v1:505',
    });
    assert.deepEqual(
      runScript(STATUS_LUA, [DAY_KEY, MONTH_KEY, COVERAGE_HOLD_KEY, COVERAGE_MODEL_KEY], [], modelOnlyRedis, 5),
      [3, 103, 0, -1, 'fixed-slots-v1:505'],
    );
  });

  it('reports a malformed coverage hold through the existing status state field', () => {
    const redis = makeRedis({
      [DAY_KEY]: 5,
      [MONTH_KEY]: 105,
      [COVERAGE_HOLD_KEY]: '592.5',
      [COVERAGE_MODEL_KEY]: 'fixed-slots-v1:597',
    });
    assert.deepEqual(
      runScript(STATUS_LUA, [DAY_KEY, MONTH_KEY, COVERAGE_HOLD_KEY, COVERAGE_MODEL_KEY], [], redis, 5),
      [5, 105, 0, -1, 'fixed-slots-v1:597'],
    );
  });

  it('keeps unpolled coverage durable across replicas and other consumers', () => {
    const redis = makeRedis({ [DAY_KEY]: 580, [MONTH_KEY]: 580 });
    const first = runScript(
      RESERVE_LUA,
      budgetKeys('reservation:first', 'coverage:timeline-a'),
      reserveArgs(10, 20, 10),
      redis,
      6,
    );
    assert.deepEqual(first, [1, 590, 590, 0, 10, '']);
    assert.equal(redis.store.get(COVERAGE_HOLD_KEY), '10');

    const settled = runScript(
      SETTLE_LUA,
      settleKeys('reservation:first', ONCE_KEY, 'coverage:timeline-a'),
      settleArgs(10, '', '-', {
        hasCoverageUnit: true,
        completeCoverage: true,
        coverageUnit: 10,
      }),
      redis,
      6,
    );
    assert.deepEqual(settled, [1, 590, 590, 10, 10, 10]);

    const company = runScript(
      RESERVE_LUA,
      budgetKeys('reservation:company', 'coverage:none'),
      reserveArgs(1),
      redis,
      6,
    );
    assert.deepEqual(company, [0, 590, 590, 1, 10, ''], 'another consumer cannot spend held coverage');

    const second = runScript(
      RESERVE_LUA,
      budgetKeys('reservation:second', 'coverage:timeline-b'),
      reserveArgs(10, 20, 10),
      redis,
      6,
    );
    assert.deepEqual(second, [1, 600, 600, 0, 0, ''], 'a new replica can consume the remaining protected unit');
  });

  it('installs the curated hold before another consumer can spend after midnight', () => {
    const redis = makeRedis();
    const company = runScript(
      RESERVE_LUA,
      budgetKeys('reservation:company', 'coverage:none'),
      reserveArgs(95, 505),
      redis,
      6,
    );
    assert.deepEqual(company, [1, 95, 95, 0, 505, '']);
    assert.equal(redis.store.get(COVERAGE_HOLD_KEY), '505');

    const deniedRedis = makeRedis();
    assert.deepEqual(
      runScript(RESERVE_LUA, budgetKeys('reservation:denied', 'coverage:none'), reserveArgs(96, 505), deniedRedis, 6),
      [0, 0, 0, 1, 505, ''],
    );
    assert.equal(deniedRedis.store.has('reservation:denied'), false);
    assert.equal(deniedRedis.store.has(COVERAGE_HOLD_KEY), false);
    assert.equal(deniedRedis.store.has(COVERAGE_MODEL_KEY), false);

    const curated = runScript(
      RESERVE_LUA,
      budgetKeys('reservation:curated', 'coverage:timeline-a'),
      reserveArgs(5, 505, 5),
      redis,
      6,
    );
    assert.deepEqual(curated, [1, 100, 100, 0, 500, '']);
    assert.deepEqual(
      runScript(
        SETTLE_LUA,
        settleKeys('reservation:curated', ONCE_KEY, 'coverage:timeline-a'),
        settleArgs(5, '', '-', {
          hasCoverageUnit: true,
          completeCoverage: true,
          coverageUnit: 5,
        }),
        redis,
        6,
      ),
      [1, 100, 100, 5, 5, 500],
    );
  });

  it('stores a paid page with settlement, replays it without charging, and acknowledges once', () => {
    const receiptJson = JSON.stringify({
      version: 1,
      accountId: '1652541',
      sinceId: '100',
      body: { data: [{ id: '1999999999999999999' }] },
    });
    const redis = makeRedis();
    const first = runScript(RESERVE_LUA, budgetKeys(), reserveArgs(10, 0, 0, false, true), redis, 6);
    assert.deepEqual(first, [1, 10, 10, 0, 0, '']);
    assert.equal(redis.store.get(INFLIGHT_KEY), RESERVATION_KEY);

    const competing = runScript(
      RESERVE_LUA,
      budgetKeys('reservation:competitor'),
      reserveArgs(10, 0, 0, false, true),
      redis,
      6,
    );
    assert.deepEqual(competing, [0, 10, 10, 5, 0, '']);
    assert.equal(redis.store.get(DAY_KEY), '10');

    const settled = runScript(
      SETTLE_LUA,
      settleKeys(),
      settleArgs(1, receiptJson, 'abc123', true),
      redis,
      6,
    );
    assert.deepEqual(settled, [1, 1, 1, 10, 1, 0]);
    assert.equal(redis.store.get(RECEIPT_KEY), receiptJson);
    assert.equal(redis.expirations.has(RECEIPT_KEY), false, 'an unpublished paid receipt cannot expire into a duplicate X read');
    assert.equal(redis.store.has(INFLIGHT_KEY), false);

    const replay = runScript(
      RESERVE_LUA,
      budgetKeys('reservation:replay'),
      reserveArgs(10, 0, 0, false, true),
      redis,
      6,
    );
    assert.deepEqual(replay, [0, 1, 1, 4, 0, receiptJson]);
    assert.equal(redis.store.get(DAY_KEY), '1', 'receipt replay does not buy the page again');

    assert.equal(runScript(ACK_RECEIPTS_LUA, [RECEIPT_KEY], [receiptJson], redis, null), 1);
    assert.equal(redis.store.has(RECEIPT_KEY), false);
    assert.equal(runScript(ACK_RECEIPTS_LUA, [RECEIPT_KEY], [receiptJson], redis, null), 1,
      'acknowledgement is idempotent when a retry sees a missing receipt');
  });

  it('does not let one crashed slot block the next slot receipt scope', () => {
    const redis = makeRedis();
    const nextReservation = 'intelligence:x-post-budget:v1:reservation:next';
    const nextCoverageMarker = 'intelligence:x-post-budget:v1:coverage-accounted:2026-09-02:list-slot-next';
    const nextInflight = 'intelligence:x-post-budget:v1:receipt-inflight:list:next-slot';

    assert.deepEqual(
      runScript(RESERVE_LUA, budgetKeys(), reserveArgs(5, 505, 5, false, true), redis, 6),
      [1, 5, 5, 0, 500, ''],
    );
    assert.equal(redis.store.get(INFLIGHT_KEY), RESERVATION_KEY);

    assert.deepEqual(
      runScript(
        RESERVE_LUA,
        budgetKeys(nextReservation, nextCoverageMarker, RECEIPT_KEY, nextInflight),
        reserveArgs(5, 505, 5, false, true),
        redis,
        6,
      ),
      [1, 10, 10, 0, 495, ''],
    );
    assert.equal(redis.store.get(nextInflight), nextReservation);
    assert.equal(redis.store.get(INFLIGHT_KEY), RESERVATION_KEY);
  });

  it('settles a failed response at zero and releases its receipt in-flight lock', () => {
    const redis = makeRedis();
    runScript(RESERVE_LUA, budgetKeys(), reserveArgs(10, 0, 0, false, true), redis, 6);
    const settled = runScript(
      SETTLE_LUA,
      settleKeys(),
      settleArgs(0, '', '-', { hasReceiptScope: true, storeReceipt: false }),
      redis,
      6,
    );
    assert.deepEqual(settled, [1, 0, 0, 10, 0, 0]);
    assert.equal(redis.store.has(INFLIGHT_KEY), false);
    assert.equal(redis.store.has(RECEIPT_KEY), false);
  });

  it('releases only the owning receipt lock while retaining the unknown charge and slot marker', () => {
    const redis = makeRedis({
      [DAY_KEY]: 5,
      [MONTH_KEY]: 105,
      [RESERVATION_KEY]: 5,
      [COVERAGE_HOLD_KEY]: 500,
      [COVERAGE_MODEL_KEY]: 'fixed-slots-v1:505',
      [COVERAGE_MARKER_KEY]: 1,
      [INFLIGHT_KEY]: RESERVATION_KEY,
    });
    assert.equal(runScript(ACK_RECEIPTS_LUA, [INFLIGHT_KEY], ['reservation:other'], redis, null), 0);
    assert.equal(redis.store.get(INFLIGHT_KEY), RESERVATION_KEY);
    assert.equal(runScript(ACK_RECEIPTS_LUA, [INFLIGHT_KEY], [RESERVATION_KEY], redis, null), 1);
    assert.equal(redis.store.has(INFLIGHT_KEY), false);
    assert.equal(redis.store.get(DAY_KEY), '5');
    assert.equal(redis.store.get(MONTH_KEY), '105');
    assert.equal(redis.store.get(RESERVATION_KEY), '5');
    assert.equal(redis.store.get(COVERAGE_MARKER_KEY), '1');
  });

  it('does not let a stale acknowledgement delete a newer receipt', () => {
    const currentReceipt = '{"version":1,"accountId":"new"}';
    const redis = makeRedis({ [RECEIPT_KEY]: currentReceipt });
    const acknowledged = runScript(
      ACK_RECEIPTS_LUA,
      [RECEIPT_KEY],
      ['{"version":1,"accountId":"old"}'],
      redis,
      null,
    );
    assert.equal(acknowledged, 0);
    assert.equal(redis.store.get(RECEIPT_KEY), currentReceipt);
  });
});

describe('X Post budget key scope', () => {
  it('runs transient List recovery through the real budget Lua without spending future coverage', async () => {
    // Leaves exactly the 500 held Posts, so the five-Post spare retry cannot fit.
    const retryDeniedDayUsed = DEFAULT_X_POST_DAILY_LIMIT - 500;
    for (const scenario of ['recovery', 'persistent', 'transport', 'malformed', 'credits', 'retry-denied']) {
      const nowMs = Date.parse('2026-09-02T12:00:00.000Z');
      const redis = makeRedis({}, nowMs);
      let id = 0;
      let fetches = 0;
      const budget = createXPostBudget({
        now: () => nowMs,
        idFactory: () => `retry-${++id}`,
        evalCommand: async (script, keys, args) => runScript(script, keys, args, redis,
          script === ACK_RECEIPTS_LUA ? null : script === STATUS_LUA ? 5 : 6),
      });
      const existing = { id: 'Reuters:7000000000000000001', postId: '7000000000000000001', ts: '2026-09-02T11:00:00Z' };
      const next = await pollXFeed({
        accounts: [{ handle: 'Reuters', accountId: '1652541' }],
        state: { items: [existing] },
        bearerToken: 'test-only', listId: '1234567890123456789',
        coverageId: 'list-slot:2026-09-02T12:00:00.000Z',
        now: () => nowMs, lookupDeletions: false, verifyMembership: false,
        withReturnedPosts: (request) => budget.withReturnedPosts(request),
        sleep: async () => {
          if (scenario === 'retry-denied') redis.store.set(DAY_KEY, String(retryDeniedDayUsed));
        },
        fetchImpl: async () => {
          fetches += 1;
          if (scenario === 'transport') throw new Error('socket closed');
          if (scenario === 'malformed') return new Response('invalid JSON');
          if (scenario === 'credits') return new Response(null, { status: 402 });
          if (scenario === 'recovery' && fetches === 2) return Response.json({ meta: { result_count: 0 } });
          return new Response(null, { status: 503 });
        },
      });
      assert.equal(fetches, ['recovery', 'persistent'].includes(scenario) ? 2 : 1, scenario);
      assert.equal(next.listAccepted, scenario === 'recovery', scenario);
      assert.equal(redis.store.get(COVERAGE_HOLD_KEY), '500', 'only the current five-Post slot was consumed');
      const charged = ['transport', 'malformed'].includes(scenario) ? '5' : scenario === 'retry-denied' ? String(retryDeniedDayUsed) : '0';
      assert.equal(redis.store.get(DAY_KEY), charged, scenario);
      assert.deepEqual(next.items, [existing], 'valid empty pages and failures both retain the timeline');
      if (scenario === 'retry-denied') assert.equal(next.errorCode, 'X_BUDGET_DEFERRED');
      if (scenario === 'recovery') {
        assert.equal(next.providerSuccessAt, nowMs);
        assert.equal(await budget.ackReceipts(next.receiptAcks), true);
      }
    }
  });

  it('makes every consumer share the same UTC day and month counters', async () => {
    let now = Date.parse('2026-09-30T23:59:59.000Z');
    let id = 0;
    const calls = [];
    const budget = createXPostBudget({
      now: () => now,
      idFactory: () => `id-${++id}`,
      evalCommand: async (script, keys) => {
        calls.push({ script, keys });
        return [1, 1, 1, 0, 0];
      },
    });
    await budget.reserve({ consumer: 'curated-feed', operation: 'timeline', requestedPosts: 1 });
    await budget.reserve({ consumer: 'company-monitoring', operation: 'search', requestedPosts: 1 });
    assert.deepEqual(calls[0].keys.slice(0, 2), calls[1].keys.slice(0, 2));

    now = Date.parse('2026-10-01T00:00:00.000Z');
    await budget.reserve({ consumer: 'curated-feed', operation: 'timeline', requestedPosts: 1 });
    assert.match(calls[2].keys[0], /:day:2026-10-01$/);
    assert.match(calls[2].keys[1], /:month:2026-10$/);
  });

  const sharedModelBudget = (redis, nowMs) => {
    let id = 0;
    return createXPostBudget({
      ...X_SHARED_COVERAGE_MODEL,
      now: () => nowMs,
      idFactory: () => `shared-${++id}`,
      evalCommand: async (script, keys, args) => runScript(script, keys, args, redis,
        script === ACK_RECEIPTS_LUA ? null : script === STATUS_LUA ? 5 : 6),
    });
  };
  const japanRead = (slot) => ({
    consumer: 'japan-mod',
    operation: 'x-candidate-discovery',
    requestedPosts: JAPAN_MOD_X_SLOT_POSTS,
    coverageId: `japan-mod:slot-${slot}`,
    coverageUnitPosts: JAPAN_MOD_X_SLOT_POSTS,
    previousModelCoverageUnit: false,
  });

  it('holds two Japan MOD reads a day that company monitoring cannot spend', async () => {
    const nowMs = Date.parse('2026-09-02T12:00:00.000Z');
    const redis = makeRedis({}, nowMs);
    const budget = sharedModelBudget(redis, nowMs);
    const spare = DEFAULT_X_POST_DAILY_LIMIT - DEFAULT_X_DAILY_COVERAGE_POSTS;
    assert.equal(spare, MAX_COMPANY_MONITORING_X_RETURNED_POSTS, 'one full Company Monitoring lease fits beside the hold');
    assert.ok(DEFAULT_X_POST_DAILY_LIMIT * 31 <= DEFAULT_X_POST_MONTHLY_LIMIT, 'the monthly limit never binds before the daily one');

    const company = await budget.reserve({ consumer: 'company-monitoring', operation: 'search', requestedPosts: spare });
    assert.equal(company.allowed, true);
    assert.equal(redis.store.get(COVERAGE_MODEL_KEY), `fixed-slots-v1:${DEFAULT_X_DAILY_COVERAGE_POSTS}`);
    const overflow = await budget.reserve({ consumer: 'company-monitoring', operation: 'search', requestedPosts: 1 });
    assert.equal(overflow.allowed, false);
    assert.equal(overflow.reason, 'daily_limit');

    for (const slot of [0, 1]) {
      const japan = await budget.reserve(japanRead(slot));
      assert.equal(japan.allowed, true, `slot ${slot}`);
    }
    const third = await budget.reserve(japanRead(1));
    assert.equal(third.allowed, false, 'one read per slot');
    assert.equal(redis.store.get(COVERAGE_HOLD_KEY), String(DEFAULT_X_CURATED_DAILY_COVERAGE_POSTS));
  });

  it('Japan retries a denied read through real admission but never spends an accounted slot twice', async () => {
    const nowMs = Date.parse('2026-09-02T12:00:00.000Z');
    const redis = makeRedis({ [DAY_KEY]: 650, [MONTH_KEY]: 9000,
      [COVERAGE_HOLD_KEY]: 50, [COVERAGE_MODEL_KEY]: 'fixed-slots-v1:555' }, nowMs);
    const budget = sharedModelBudget(redis, nowMs);
    let requests = 0;
    const fetchFn = async () => {
      requests++;
      return Response.json({
        data: [{ id: '123', author_id: JAPAN_X_ACCOUNT_ID, created_at: new Date(nowMs).toISOString(), text: 'Release' }],
        meta: { result_count: 1 },
      });
    };
    const first = await fetchJapanXOutcome({ token: 'test', now: nowMs, budget, fetchFn });
    assert.equal(first.ok, false);
    assert.equal(requests, 0);
    redis.store.set(DAY_KEY, '550');
    const recovered = await fetchJapanXOutcome({ token: 'test', now: nowMs + 3600000, budget, fetchFn,
      previousSource: { xDiscovery: first.xDiscovery } });
    assert.equal(recovered.ok, true);
    assert.equal(requests, 1);
    assert.equal(redis.store.get(COVERAGE_HOLD_KEY), '25');
    const replay = await fetchJapanXOutcome({ token: 'test', now: nowMs + 7200000, budget, fetchFn,
      previousSource: { xDiscovery: first.xDiscovery } });
    assert.equal(replay.ok, false);
    assert.deepEqual(replay.errorCodes, ['JMOD_X_BUDGET_ALREADY_RUN']);
    assert.equal(requests, 1, 'a stale failed snapshot cannot reuse the accounted slot');
    assert.equal(redis.store.get(COVERAGE_HOLD_KEY), '25');
  });

  // Redis commits the script, then the reply is lost on the way back.
  const lossyBudget = (redis, nowMs, loseReply) => {
    let id = 0;
    let reserveCalls = 0;
    const budget = createXPostBudget({
      ...X_SHARED_COVERAGE_MODEL,
      now: () => nowMs,
      idFactory: () => `lossy-${++id}`,
      evalCommand: async (script, keys, args) => {
        const result = runScript(script, keys, args, redis, script === ACK_RECEIPTS_LUA ? null : 6);
        return script === RESERVE_LUA && loseReply(++reserveCalls) ? null : result;
      },
    });
    return { budget, reserveCalls: () => reserveCalls };
  };

  const captureTrace = () => {
    const events = [];
    return { events, log: line => events.push(JSON.parse(line)) };
  };

  it('traces one Japan read without exposing credentials, Redis keys or response data', async () => {
    const now = Date.parse('2026-09-02T14:15:00Z');
    const { budget } = lossyBudget(makeRedis({}, now), now, () => false);
    const { events, log } = captureTrace();
    const outcome = await fetchJapanXOutcome({ token: 'private-token', now, budget, log,
      fetchFn: async () => Response.json({ meta: { result_count: 0 }, extra: 'private-body' }) });
    assert.equal(outcome.ok, true);
    assert.deepEqual(events.map(e => e.stage), ['reserve_start', 'reserve_reply', 'admission',
      'x_request', 'x_response', 'settle_start', 'settle_reply', 'settlement', 'outcome']);
    assert.ok(events[0].runId);
    assert.ok(events.every(e => e.runId === events[0].runId && e.slotUtc === '2026-09-02T12:00:00.000Z'));
    assert.equal(events[1].result, 'admitted');
    assert.equal(events[4].status, 200);
    assert.equal(events[6].result, 'settled');
    assert.doesNotMatch(JSON.stringify(events), /private-|lossy-|Authorization|api\.x\.com/);
  });

  it('leaves two missing replies ambiguous and never sends X a request', async () => {
    const now = Date.parse('2026-09-02T12:00:00Z');
    const { budget } = lossyBudget(makeRedis({}, now), now, () => true);
    const { events, log } = captureTrace();
    const outcome = await fetchJapanXOutcome({ token: 'test', now, budget, log, fetchFn: assert.fail });
    assert.deepEqual(outcome.errorCodes, ['JMOD_X_BUDGET_UNAVAILABLE']);
    assert.equal(outcome.requestCount, 0);
    assert.deepEqual(events.filter(e => e.stage === 'reserve_reply').map(e => e.result), ['unknown', 'unknown']);
    assert.equal(events.at(-2).result, 'budget_unavailable');
    assert.ok(!events.some(e => e.stage === 'x_request'));
  });

  it('reports an unknown settlement after two lost replies without repeating X', async () => {
    const now = Date.parse('2026-09-02T12:00:00Z');
    const { budget } = lossySettlementBudget(makeRedis({}, now), now, () => true);
    const { events, log } = captureTrace();
    const outcome = await fetchJapanXOutcome({ token: 'test', now, budget, log,
      fetchFn: async () => Response.json({ meta: { result_count: 0 } }) });
    assert.deepEqual(outcome.errorCodes, ['JMOD_X_BUDGET_UNSETTLED']);
    assert.equal(outcome.requestCount, 1);
    assert.deepEqual(events.filter(e => e.stage === 'settle_reply').map(e => e.result), ['unknown', 'unknown']);
    assert.equal(events.at(-2).result, 'budget_unavailable');
  });

  it('redacts transport errors and tolerates a broken log sink', async () => {
    const now = Date.parse('2026-09-02T12:00:00Z');
    const { events, log } = captureTrace();
    for (const sink of [log, () => { throw new Error('log unavailable'); }]) {
      const { budget } = lossyBudget(makeRedis({}, now), now, () => false);
      const outcome = await fetchJapanXOutcome({ token: 'test', now, budget, log: sink,
        fetchFn: async () => { throw new Error('JMOD_X_PRIVATE_TOKEN'); } });
      assert.equal(outcome.requestCount, 1);
      assert.equal(outcome.ok, false);
    }
    assert.equal(events.at(-3).stage, 'x_request');
    assert.equal(events.at(-2).result, 'skipped_request_failed');
    assert.equal(events.at(-1).result, 'failed');
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE_TOKEN/);
  });

  it('Japan reads X once when the admission commits but its reply is lost', async () => {
    const nowMs = Date.parse('2026-09-02T12:00:00.000Z');
    const redis = makeRedis({}, nowMs);
    const { budget, reserveCalls } = lossyBudget(redis, nowMs, (call) => call === 1);
    let requests = 0;
    const { events, log } = captureTrace();
    const read = () => fetchJapanXOutcome({ token: 'test', now: nowMs, budget, log, fetchFn: async () => {
      requests++;
      return Response.json({
        data: [{ id: '123', author_id: JAPAN_X_ACCOUNT_ID, created_at: new Date(nowMs).toISOString(), text: 'Release' }],
        meta: { result_count: 1 },
      });
    } });

    const outcome = await read();
    assert.deepEqual(outcome.errorCodes, []);
    assert.equal(requests, 1);
    assert.deepEqual(events.filter(e => e.stage === 'reserve_reply').map(e => [e.attempt, e.result]),
      [[1, 'unknown'], [2, 'admitted']]);
    assert.match(events[0].reservation, /^[a-f0-9]{16}$/);
    assert.equal(events[0].reservation, events[2].reservation);
    assert.equal(reserveCalls(), 2);
    assert.equal(redis.store.get(DAY_KEY), '1', 'one reservation, settled at one returned Post');
    assert.equal(redis.store.get(COVERAGE_HOLD_KEY), String(DEFAULT_X_DAILY_COVERAGE_POSTS - JAPAN_MOD_X_SLOT_POSTS));

    assert.deepEqual((await read()).errorCodes, ['JMOD_X_BUDGET_ALREADY_RUN'], 'another reservation cannot reuse the slot');
    assert.equal(events.at(-2).result, 'already_run');
    assert.notEqual(events.at(-1).runId, events[0].runId);
    assert.equal(requests, 1);
  });

  it('stays closed and charges one reservation when both admission replies are lost', async () => {
    const nowMs = Date.parse('2026-09-02T12:00:00.000Z');
    const redis = makeRedis({}, nowMs);
    const { budget, reserveCalls } = lossyBudget(redis, nowMs, () => true);
    const outcome = await budget.withReturnedPosts({ ...japanRead(1), execute: async () => assert.fail('X must not be called') });
    assert.equal(outcome.allowed, false);
    assert.equal(outcome.reason, 'budget_unavailable');
    assert.equal(reserveCalls(), 2);
    assert.equal(redis.store.get(DAY_KEY), String(JAPAN_MOD_X_SLOT_POSTS));
  });

  // #12702: the first RESERVE commits, its reply is lost, and the retry reaches
  // Redis after the source slot ended. The refusal stands, but X was never
  // called, so the committed charge and in-flight lock must not outlive it.
  for (const [label, coverage] of [
    ['the slot read', { coverageId: 'list-slot:2026-09-02T12:00:00.000Z', coverageUnitPosts: 5 }],
    ['the spare-capacity retry', {}],
  ]) {
    it(`releases ${label} when a lost reserve reply is retried after the slot ended`, async () => {
      const slotEndsAt = Date.parse('2026-09-02T12:15:00.000Z');
      const clock = { now: slotEndsAt - 2_000 };
      const base = makeRedis({}, clock.now);
      const redis = {
        ...base,
        call(command, args) {
          if (String(command).toUpperCase() === 'TIME') return [Math.floor(clock.now / 1000), (clock.now % 1000) * 1000];
          return base.call(command, args);
        },
      };
      let lost = 0;
      let id = 0;
      const budget = createXPostBudget({
        ...X_SHARED_COVERAGE_MODEL,
        now: () => clock.now,
        idFactory: () => `late-${++id}`,
        evalCommand: async (script, keys, args) => {
          const result = runScript(script, keys, args, redis, script === ACK_RECEIPTS_LUA ? null : 6);
          if (script === RESERVE_LUA && lost === 0) {
            lost += 1;
            clock.now += 5_000; // the relay's Upstash call times out after 5 s
            return null;
          }
          return result;
        },
      });
      const read = {
        consumer: 'curated-feed',
        operation: 'list-feed',
        requestedPosts: 5,
        coverageTotal: (96 * 5) + 25,
        receiptScope: 'list:123',
        deadlineMs: slotEndsAt,
        ...coverage,
      };

      const refused = await budget.reserve(read);
      assert.equal(refused.allowed, false);
      assert.equal(refused.reason, 'source_window_expired');
      assert.equal(refused.status.dailyUsed, 0, 'the returned status reflects the refund');
      assert.equal(refused.status.monthlyUsed, 0, 'the returned status reflects the refund');
      assert.equal(redis.store.get(DAY_KEY), '0', 'the day counter keeps no posts for a read that never ran');
      assert.equal(redis.store.get(MONTH_KEY), '0', 'the month counter keeps no posts for a read that never ran');
      const leftLocks = [...redis.store.keys()].filter(key => key.includes(':receipt-inflight:'));
      assert.deepEqual(leftLocks, [], 'no receipt-inflight lock outlives the refused read');
      assert.match(redis.store.get('intelligence:x-post-budget:v1:reservation:late-1'), /^settled:0:/);

      clock.now = slotEndsAt + 60_000;
      const next = await budget.reserve({
        ...read,
        deadlineMs: slotEndsAt + (15 * 60_000),
        ...(coverage.coverageId ? { coverageId: 'list-slot:2026-09-02T12:15:00.000Z' } : {}),
      });
      assert.equal(next.allowed, true, `the next slot is not blocked (${next.reason})`);
    });
  }

  it('replays an own receipt-scoped reservation but not after its source window ends', () => {
    const nowMs = Date.parse('2026-09-02T12:00:00.000Z');
    const redis = makeRedis({}, nowMs);
    const reserve = (deadlineMs, reservationKey = RESERVATION_KEY) => runScript(
      RESERVE_LUA, budgetKeys(reservationKey), reserveArgs(5, 500, 5, false, true, deadlineMs), redis, 6,
    );
    const first = reserve(nowMs + 1000);
    assert.equal(first[0], 1);
    const committed = new Map(redis.store);
    assert.deepEqual(reserve(nowMs + 1000), first);
    assert.equal(reserve(nowMs)[3], 7, 'an expired window is refused');
    assert.equal(reserve(nowMs + 1000, `${RESERVATION_KEY}-other`)[3], 5, 'another reservation still sees the in-flight lock');
    assert.deepEqual(redis.store, committed);
  });

  it('ignores a delayed first admission that reaches Redis after the retry settled', async () => {
    const nowMs = Date.parse('2026-09-02T12:00:00.000Z');
    const redis = makeRedis({}, nowMs);
    let delayed = null;
    const budget = createXPostBudget({
      ...X_SHARED_COVERAGE_MODEL,
      now: () => nowMs,
      idFactory: () => 'delayed',
      evalCommand: async (script, keys, args) => {
        if (script === RESERVE_LUA && !delayed) {
          delayed = () => runScript(script, keys, args, redis, 6);
          return null;
        }
        return runScript(script, keys, args, redis, 6);
      },
    });
    const outcome = await budget.withReturnedPosts({
      consumer: 'company-monitoring',
      operation: 'search',
      requestedPosts: 10,
      execute: async () => ({ response: { ok: true, status: 200 }, body: { data: [{}, {}] } }),
    });
    assert.equal(outcome.completed, true);
    const settled = new Map(redis.store);
    assert.equal(settled.get(DAY_KEY), '2');

    const late = delayed();
    assert.deepEqual([late[0], late[3]], [0, 3]);
    assert.deepEqual(redis.store, settled, 'no second charge and the settlement record survives');
  });

  // Settlement commits, then its reply is lost on the way back.
  const lossySettlementBudget = (redis, nowMs, loseReply) => {
    let settleCalls = 0;
    const budget = createXPostBudget({
      ...X_SHARED_COVERAGE_MODEL,
      now: () => nowMs,
      idFactory: () => 'lossy-settlement',
      evalCommand: async (script, keys, args) => {
        const result = runScript(script, keys, args, redis, script === ACK_RECEIPTS_LUA ? null : 6);
        return script === SETTLE_LUA && loseReply(++settleCalls) ? null : result;
      },
    });
    return { budget, settleCalls: () => settleCalls };
  };

  it('Japan keeps a completed read when the settlement commits but its reply is lost', async () => {
    const nowMs = Date.parse('2026-09-02T12:00:00.000Z');
    const redis = makeRedis({}, nowMs);
    const { budget, settleCalls } = lossySettlementBudget(redis, nowMs, (call) => call === 1);
    const { events, log } = captureTrace();
    let requests = 0;
    const outcome = await fetchJapanXOutcome({ token: 'test', now: nowMs, budget, log, fetchFn: async () => {
      requests++;
      return Response.json({
        data: [{ id: '123', author_id: JAPAN_X_ACCOUNT_ID, created_at: new Date(nowMs).toISOString(), text: 'Release' }],
        meta: { result_count: 1 },
      });
    } });
    assert.deepEqual(outcome.errorCodes, []);
    assert.equal(outcome.candidates.length, 1);
    assert.equal(requests, 1);
    assert.deepEqual(events.filter(e => e.stage === 'settle_reply').map(e => [e.attempt, e.result]),
      [[1, 'unknown'], [2, 'replayed']]);
    assert.equal(settleCalls(), 2);
    assert.equal(redis.store.get(DAY_KEY), '1', 'unused Posts are refunded once');
    assert.equal(redis.store.get(MONTH_KEY), '1');
  });

  it('returns the stored receipt when a receipt-scoped settlement reply is lost', async () => {
    const nowMs = Date.parse('2026-09-02T12:00:00.000Z');
    const redis = makeRedis({}, nowMs);
    const { budget } = lossySettlementBudget(redis, nowMs, (call) => call === 1);
    const receipt = { version: 1, posts: ['123'] };
    const outcome = await budget.withReturnedPosts({
      consumer: 'curated-feed',
      operation: 'list-feed',
      requestedPosts: 5,
      receiptScope: 'list:1',
      receiptFromResult: () => receipt,
      execute: async () => ({ response: { ok: true, status: 200 }, body: { data: [{}] } }),
    });
    assert.equal(outcome.completed, true);
    assert.deepEqual(outcome.receipt, receipt);
    assert.equal(redis.store.get(outcome.receiptAck.key), outcome.receiptAck.expected);
    assert.equal(redis.store.get(DAY_KEY), '1');
  });

  it('stays unsettled after two lost settlement replies and never repeats a refused one', async () => {
    const nowMs = Date.parse('2026-09-02T12:00:00.000Z');
    const read = (budget) => budget.withReturnedPosts({
      ...japanRead(1),
      execute: async () => ({ response: { ok: true, status: 200 }, body: { data: [{}] } }),
    });
    const lost = lossySettlementBudget(makeRedis({}, nowMs), nowMs, () => true);
    const outcome = await read(lost.budget);
    assert.equal(outcome.completed, false);
    assert.equal(outcome.reason, 'budget_unavailable');
    assert.equal(lost.settleCalls(), 2);

    const answered = lossySettlementBudget(makeRedis({}, nowMs), nowMs, () => false);
    const { reservation } = await answered.budget.reserve(japanRead(1));
    assert.equal((await answered.budget.settle(reservation, 1)).settled, true);
    assert.equal((await answered.budget.settle(reservation, 2)).reason, 'settlement_conflict');
    assert.equal(answered.settleCalls(), 2, 'a readable refusal is not retried');
  });

  it('keeps every producer admissible on the day the larger model deploys', async () => {
    const nowMs = Date.parse('2026-09-02T12:00:00.000Z');
    const redis = makeRedis({
      [DAY_KEY]: 300,
      [MONTH_KEY]: 9000,
      [COVERAGE_HOLD_KEY]: 170,
      [COVERAGE_MODEL_KEY]: `fixed-slots-v1:${DEFAULT_X_CURATED_DAILY_COVERAGE_POSTS}`,
    }, nowMs);
    const budget = sharedModelBudget(redis, nowMs);

    const status = await budget.status({ requestedPosts: 5, coverageUnitPosts: 5 });
    assert.equal(status.nextRequestAdmissible, true);
    assert.equal(xPostBudgetServiceStatus(status), 'ok');

    const curated = await budget.reserve({
      consumer: 'curated-feed', operation: 'list-feed', requestedPosts: 5,
      coverageId: 'list-slot:2026-09-02T12:00:00.000Z', coverageUnitPosts: 5,
    });
    assert.equal(curated.allowed, true);
    assert.equal(redis.store.get(COVERAGE_HOLD_KEY), '165');

    const japan = await budget.reserve(japanRead(1));
    assert.equal(japan.allowed, true);
    assert.equal(redis.store.get(COVERAGE_HOLD_KEY), '165', 'an unreserved Japan read cannot spend curated slots');
    assert.equal(redis.store.get(DAY_KEY), '330');
    assert.equal(redis.store.get(COVERAGE_MODEL_KEY), `fixed-slots-v1:${DEFAULT_X_CURATED_DAILY_COVERAGE_POSTS}`);
  });

  it('projects an unreserved Japan read on a previous-model day the way reserve admits it', async () => {
    const nowMs = Date.parse('2026-09-02T12:00:00.000Z');
    const exactDayUsed = DEFAULT_X_POST_DAILY_LIMIT - JAPAN_MOD_X_SLOT_POSTS - 165;
    for (const [dayUsed, admissible] of [[exactDayUsed, true], [exactDayUsed + 1, false]]) {
      const redis = makeRedis({
        [DAY_KEY]: dayUsed,
        [MONTH_KEY]: 9000,
        [COVERAGE_HOLD_KEY]: 165,
        [COVERAGE_MODEL_KEY]: `fixed-slots-v1:${DEFAULT_X_CURATED_DAILY_COVERAGE_POSTS}`,
      }, nowMs);
      const budget = sharedModelBudget(redis, nowMs);
      const status = await budget.status(japanRead(0));
      assert.equal(status.nextRequestDailyProjected, dayUsed + JAPAN_MOD_X_SLOT_POSTS + 165, `day ${dayUsed}`);
      assert.equal(status.nextRequestAdmissible, admissible, `day ${dayUsed}`);
      assert.equal((await budget.reserve(japanRead(0))).allowed, admissible, `day ${dayUsed}`);
    }
  });

  it('rejects a previous model that is not smaller than the current one', () => {
    assert.throws(() => createXPostBudget({
      evalCommand: async () => null,
      dailyCoveragePosts: 505,
      previousDailyCoveragePosts: 505,
    }), /previousDailyCoveragePosts/);
  });

  it('rejects a missing requested-Post maximum before Redis is called', async () => {
    let called = false;
    const budget = createXPostBudget({
      evalCommand: async () => { called = true; return null; },
    });
    await assert.rejects(() => budget.reserve({ consumer: 'curated-feed', operation: 'timeline' }),
      /requestedPosts must be a positive integer/);
    assert.equal(called, false);
  });
});
