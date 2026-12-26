// Runs the real pool read script in a Lua 5.3 VM (fengari) against an
// in-memory Redis double. Only redis.call, redis.sha1hex and KEYS/ARGV are shimmed.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { lua, lauxlib, lualib, to_luastring, to_jsstring } from 'fengari';

import { COUNTRY_HEADLINE_POOL_SCRIPT } from '../shared/country-headline-pool-script.mjs';

const POOL = 'pool';
const FEEDS = ['feed-a', 'feed-b', 'feed-c'];

function run({ expiries = {}, pool = '', holding = '', listId = 'list' }) {
  const L = lauxlib.luaL_newstate();
  lualib.luaL_openlibs(L);
  const string = (index) => to_jsstring(lua.lua_tostring(L, index));
  const define = (name, fn) => {
    lua.lua_pushjsclosure(L, (S) => {
      const args = [];
      for (let i = 1; i <= lua.lua_gettop(S); i += 1) args.push(to_jsstring(lua.lua_tostring(S, i)));
      const value = fn(...args);
      if (typeof value === 'number') lua.lua_pushnumber(S, value);
      else lua.lua_pushstring(S, to_luastring(value));
      return 1;
    }, 0);
    lua.lua_setfield(L, -2, to_luastring(name));
  };
  lua.lua_newtable(L);
  define('sha1hex', (text) => createHash('sha1').update(text).digest('hex'));
  define('call', (verb, key, from, to) => {
    if (verb === 'PEXPIRETIME') return expiries[key] ?? -2;
    assert.equal(key, POOL);
    if (verb === 'GETRANGE') return pool.slice(Number(from), Number(to) + 1);
    if (verb === 'GET') return pool;
    throw new Error(`the script must only read: ${verb}`);
  });
  lua.lua_setglobal(L, to_luastring('redis'));
  for (const [name, values] of [['KEYS', [POOL, ...FEEDS]], ['ARGV', [holding, listId]]]) {
    lua.lua_newtable(L);
    values.forEach((value, index) => {
      lua.lua_pushstring(L, to_luastring(value));
      lua.lua_seti(L, -2, index + 1);
    });
    lua.lua_setglobal(L, to_luastring(name));
  }
  if (lauxlib.luaL_dostring(L, to_luastring(COUNTRY_HEADLINE_POOL_SCRIPT))) assert.fail(string(-1));
  const table = lua.lua_gettop(L);
  const result = [];
  for (let i = 1; i <= lua.lua_rawlen(L, table); i += 1) {
    lua.lua_rawgeti(L, table, i);
    result.push(lua.lua_type(L, -1) === lua.LUA_TNUMBER ? lua.lua_tonumber(L, -1) : string(-1));
  }
  return result;
}

describe('country headline pool script', () => {
  const expiries = { 'feed-a': 1_798_000_000_001, 'feed-b': 1_798_000_000_002, 'feed-c': 1_798_000_000_003 };
  const [version] = run({ expiries });

  it('returns the pool only while its version is current and the caller lacks it', () => {
    assert.match(version, /^[0-9a-f]{40}$/);
    assert.equal(version, createHash('sha1').update(['list', ...Object.values(expiries)].join(',')).digest('hex'), 'expiries keep every digit');
    assert.deepEqual(run({ expiries, pool: `${version}body` }), [version, 3, `${version}body`]);
    assert.deepEqual(run({ expiries, pool: `${version}body`, holding: version }), [version, 3]);
    assert.deepEqual(run({ expiries, pool: `${'0'.repeat(40)}body` }), [version, 3]);
  });

  it('changes version when a feed is rewritten, expires or comes back, or the list changes', () => {
    const seen = [
      version,
      run({ expiries: { ...expiries, 'feed-b': expiries['feed-b'] + 1 } })[0],
      run({ expiries: { ...expiries, 'feed-c': undefined } })[0],
      run({ expiries, listId: 'another list' })[0],
    ];
    assert.equal(new Set(seen).size, 4);
    assert.equal(run({ expiries: { ...expiries, 'feed-c': undefined } })[1], 2, 'an expired feed is not counted as present');
  });

  it('is pinned byte for byte in the self-hosted Redis proxy allowlist', () => {
    const proxy = readFileSync(new URL('../docker/redis-rest-proxy.mjs', import.meta.url), 'utf8');
    const block = proxy.match(/const COUNTRY_HEADLINE_POOL_SCRIPT = (\[[\s\S]*?\n\])\.join\('\\n'\);/);
    assert.ok(block, 'the proxy carries a pinned copy');
    // eslint-disable-next-line no-new-func
    assert.equal(new Function(`return ${block[1]}`)().join('\n'), COUNTRY_HEADLINE_POOL_SCRIPT);
    assert.match(proxy, /const ALLOWED_EVAL_SCRIPTS = new Set\(\[[\s\S]*?\n {2}COUNTRY_HEADLINE_POOL_SCRIPT,[\s\S]*?\]\);/);
  });
});
