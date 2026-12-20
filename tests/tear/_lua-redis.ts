// A Redis double that runs the real Lua scripts through fengari, with a clock
// the test controls (Redis TIME reads it). Mirrors tests/x-post-budget-lua.test.mjs.
// @ts-expect-error fengari ships no types
import { lua, lauxlib, lualib, to_luastring, to_jsstring } from "fengari";

export interface LuaRedis {
  store: Map<string, string>;
  clock: { nowMs: number };
  eval(script: string, keys: string[], args: string[]): unknown;
}

export function makeLuaRedis(nowMs: number): LuaRedis {
  const store = new Map<string, string>();
  const clock = { nowMs };
  const call = (verb: string, args: string[]): unknown => {
    switch (verb.toUpperCase()) {
      case "GET": return store.has(args[0]) ? store.get(args[0]) : false;
      case "TIME": return [Math.floor(clock.nowMs / 1000), (clock.nowMs % 1000) * 1000];
      case "EXISTS": return store.has(args[0]) ? 1 : 0;
      case "INCRBY": { const n = Number(store.get(args[0]) ?? 0) + Number(args[1]); store.set(args[0], String(n)); return n; }
      case "EXPIREAT": case "EXPIRE": return 1;
      case "DEL": return store.delete(args[0]) ? 1 : 0;
      case "SET": store.set(args[0], String(args[1])); return "OK";
      default: throw new Error("lua redis double: unsupported " + verb);
    }
  };
  const push = (L: unknown, v: unknown): void => {
    if (v === null || v === undefined) { lua.lua_pushnil(L); return; }
    if (typeof v === "number") { lua.lua_pushnumber(L, v); return; }
    if (typeof v === "boolean") { lua.lua_pushboolean(L, v); return; }
    if (typeof v === "string") { lua.lua_pushstring(L, to_luastring(v)); return; }
    const arr = v as unknown[];
    lua.lua_createtable(L, arr.length, 0);
    arr.forEach((e, i) => { push(L, e); lua.lua_seti(L, -2, i + 1); });
  };
  const toJs = (L: unknown, idx: number): unknown => {
    const t = lua.lua_type(L, idx);
    if (t === lua.LUA_TNIL) return null;
    if (t === lua.LUA_TNUMBER) return lua.lua_tonumber(L, idx);
    if (t === lua.LUA_TBOOLEAN) return lua.lua_toboolean(L, idx) ? 1 : null;
    if (t === lua.LUA_TSTRING) return to_jsstring(lua.lua_tostring(L, idx));
    if (t === lua.LUA_TTABLE) {
      const out: unknown[] = [];
      for (let i = 1; ; i++) {
        lua.lua_geti(L, idx, i);
        if (lua.lua_type(L, -1) === lua.LUA_TNIL) { lua.lua_pop(L, 1); break; }
        out.push(toJs(L, lua.lua_gettop(L)));
        lua.lua_pop(L, 1);
      }
      return out;
    }
    return null;
  };
  return {
    store,
    clock,
    eval(script, keys, args) {
      const L = lauxlib.luaL_newstate();
      lualib.luaL_openlibs(L);
      lua.lua_createtable(L, 0, 1);
      lua.lua_pushjsclosure(L, (S: unknown) => {
        const verb = to_jsstring(lua.lua_tostring(S, 1));
        const a: string[] = [];
        for (let i = 2; i <= lua.lua_gettop(S); i++) a.push(to_jsstring(lua.lua_tostring(S, i)));
        push(S, call(verb, a));
        return 1;
      }, 0);
      lua.lua_setfield(L, -2, to_luastring("call"));
      lua.lua_setglobal(L, to_luastring("redis"));
      push(L, keys); lua.lua_setglobal(L, to_luastring("KEYS"));
      push(L, args.map(String)); lua.lua_setglobal(L, to_luastring("ARGV"));
      if (lauxlib.luaL_loadstring(L, to_luastring(script)) !== lua.LUA_OK) throw new Error("lua compile failed");
      if (lua.lua_pcall(L, 0, 1, 0) !== lua.LUA_OK) throw new Error("lua failed: " + to_jsstring(lua.lua_tostring(L, -1)));
      return toJs(L, lua.lua_gettop(L));
    },
  };
}
