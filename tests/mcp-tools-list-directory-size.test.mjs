// The Claude Connectors Directory refused the listing on 2026-12-11: "The
// listing is too large for us to check. Its text and your server's tool list
// can take 250 KB together, and the description, the form and each tool can
// take 100 KB each. Tool schemas can't nest very deep." tools/list was 775 KB:
// 515 KB of output schemas nested up to 20 levels, and a 29.5 KB, 8-level
// input schema on get_country_brief_section.
//
// tools/list now carries what an agent needs to pick a tool and fill its
// arguments. describe_tool returns the rest (outputSchema, per-branch argument
// schemas). These tests hold both halves: the list stays inside the directory
// limits, and nothing an agent needs to call a tool leaves it.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  TOOL_LIST_RESPONSE,
  CHATGPT_TOOL_LIST_RESPONSE,
  CLAUDE_DIRECTORY_TOOL_LIST_RESPONSE,
  TOOL_REGISTRY,
  LISTED_TOOL_REGISTRY,
  buildPublicTool,
} from '../api/mcp/registry/index.ts';
import {
  AGENT_GUIDE,
  TOOL_LIST_MAX_BYTES,
  TOOL_LIST_TOOL_MAX_BYTES,
  TOOL_LIST_SCHEMA_MAX_DEPTH,
} from '../api/mcp/constants.ts';
import { COUNTRY_READERS } from '../shared/country-brief-host.ts';
import * as z from 'zod';

const bytes = (value) => Buffer.byteLength(JSON.stringify(value, null, 2));

function depth(node) {
  if (Array.isArray(node)) return 1 + Math.max(0, ...node.map(depth));
  if (node && typeof node === 'object') return 1 + Math.max(0, ...Object.values(node).map(depth));
  return 0;
}

describe('tools/list fits the Claude Connectors Directory limits', () => {
  for (const [label, list] of [['default', TOOL_LIST_RESPONSE], ['Claude Directory', CLAUDE_DIRECTORY_TOOL_LIST_RESPONSE], ['ChatGPT', CHATGPT_TOOL_LIST_RESPONSE]]) {
    it(`${label} list stays under TOOL_LIST_MAX_BYTES`, () => {
      assert.ok(TOOL_LIST_MAX_BYTES <= 220_000, 'the cap must leave room for the listing text inside 250 KB');
      assert.ok(bytes(list) <= TOOL_LIST_MAX_BYTES, `${label} tools/list is ${bytes(list)} B, cap ${TOOL_LIST_MAX_BYTES} B`);
    });

    it(`${label} list has no oversized or deeply nested tool`, () => {
      assert.ok(TOOL_LIST_SCHEMA_MAX_DEPTH <= 5);
      for (const tool of list) {
        assert.ok(bytes(tool) <= TOOL_LIST_TOOL_MAX_BYTES, `${tool.name} is ${bytes(tool)} B`);
        assert.ok(
          depth(tool.inputSchema) <= TOOL_LIST_SCHEMA_MAX_DEPTH,
          `${tool.name} inputSchema nests ${depth(tool.inputSchema)} levels, cap ${TOOL_LIST_SCHEMA_MAX_DEPTH}`,
        );
        assert.equal(tool.outputSchema, undefined, `${tool.name} ships an outputSchema in tools/list`);
      }
    });
  }
});

describe('tools/list still lets an agent call every tool', () => {
  it('lists every public tool with a description and a described schema for each argument', () => {
    assert.deepEqual(TOOL_LIST_RESPONSE.map((tool) => tool.name), LISTED_TOOL_REGISTRY.map((tool) => tool.name));
    for (const tool of TOOL_LIST_RESPONSE) {
      assert.ok(tool.description.length >= 80, `${tool.name} has no usable description`);
      assert.equal(tool.inputSchema.type, 'object');
      for (const [name, schema] of Object.entries(tool.inputSchema.properties)) {
        assert.ok(typeof schema.description === 'string' && schema.description.length > 0, `${tool.name}.${name} has no description`);
      }
    }
  });

  it('keeps every top-level argument and required list the registry declares', () => {
    for (const tool of LISTED_TOOL_REGISTRY) {
      const listed = TOOL_LIST_RESPONSE.find((entry) => entry.name === tool.name);
      for (const name of Object.keys(tool.inputSchema.properties)) {
        assert.ok(name in listed.inputSchema.properties, `${tool.name}.${name} is missing from tools/list`);
      }
      if (tool.name === 'search_intel_history') {
        assert.deepEqual(listed.inputSchema.required, []);
        const full = buildPublicTool(tool, { compressDescriptions: false });
        assert.deepEqual(full.inputSchema.oneOf[0].required, tool.inputSchema.required);
      } else assert.deepEqual(listed.inputSchema.required, tool.inputSchema.required);
    }
  });

  it('keeps the travel item contract on demand and validates nested input', () => {
    const name = 'prepare_travel_risk_assessment';
    const tool = TOOL_REGISTRY.find(t => t.name === name);
    const listed = TOOL_LIST_RESPONSE.find(t => t.name === name).inputSchema.properties.countries;
    assert.deepEqual(listed.items.required, ['country_code']);
    assert.match(listed.description, /cities.*arrive.*depart/);
    const full = buildPublicTool(tool, { compressDescriptions: false });
    assert.deepEqual(full.inputSchema.properties.countries, tool.inputSchema.properties.countries);
    assert.throws(() => tool._validateArgs({ countries: [{ country_code: 'DE', cities: [42] }] }));
  });

  it('describe_tool keeps the outputSchema and the full input schema', () => {
    for (const tool of TOOL_REGISTRY) {
      const described = buildPublicTool(tool, { compressDescriptions: false });
      assert.ok(described.outputSchema && Array.isArray(described.outputSchema.anyOf), `${tool.name} describe_tool lost its outputSchema`);
      if (tool.inputSchema.oneOf) assert.ok(described.inputSchema.oneOf, `${tool.name} describe_tool lost its oneOf branches`);
    }
  });

  it('shows JSON enum values that the country section validator accepts as written', () => {
    const tool = TOOL_REGISTRY.find(t => t.name === 'get_country_brief_section');
    const doc = TOOL_LIST_RESPONSE.find(t => t.name === tool.name).inputSchema.properties.arguments.description;
    for (const [section, key, args] of [
      ['flows', 'anomalies_only', { reporter_code: '840' }],
      ['disruptions', 'ongoingOnly', {}],
      ['exposure', 'hs2', { iso2: 'DE' }],
    ]) {
      const entry = doc.split(`${section}: `)[1].split(';')[0];
      const choices = entry.match(new RegExp(`${key}[?]?=([^, ]+)`))[1].split('|');
      for (const choice of choices) {
        const value = JSON.parse(choice);
        assert.doesNotThrow(() => tool._validateArgs({ section, arguments: { ...args, [key]: value } }));
      }
    }
  });

  it('advertises the WORLD aggregate only for food and retains country-specific calls', () => {
    const tool = TOOL_REGISTRY.find(t => t.name === 'get_country_brief_section');
    const doc = TOOL_LIST_RESPONSE.find(t => t.name === tool.name).inputSchema.properties.arguments.description;
    assert.match(doc, /food[^.;]*countryCode[^.;]*"WORLD"/);
    for (const countryCode of ['WORLD', 'DE']) {
      assert.doesNotThrow(() => tool._validateArgs({ section: 'food', arguments: { countryCode } }));
    }
    assert.throws(() => tool._validateArgs({ section: 'demographics', arguments: { countryCode: 'WORLD' } }));
  });

  it('states fixed country coverage and omits unusable vessel and flight filters', () => {
    const listed = TOOL_LIST_RESPONSE.find(t => t.name === 'get_country_brief_section');
    const doc = listed.inputSchema.properties.arguments.description;
    assert.doesNotMatch(listed.description, /oneOf/);
    assert.match(AGENT_GUIDE, /describe_tool[^.]*get_country_brief_section[^.]*argument schema/);
    assert.match(doc, /monthlyTrade[^;]*Malaysia only/);
    assert.equal(COUNTRY_READERS.monthlyTrade.args.parse({}).country, 'MY');
    assert.match(doc, /; vessels: none;/);
    assert.doesNotMatch(doc, /; flights: [^;]*page_size/);
    assert.equal(COUNTRY_READERS.flights.args.parse({}).page_size, 100);
  });

  it('get_country_brief_section names every section and its configurable argument keys in tools/list', () => {
    const listed = TOOL_LIST_RESPONSE.find((tool) => tool.name === 'get_country_brief_section');
    assert.equal(listed.inputSchema.oneOf, undefined);
    assert.deepEqual(listed.inputSchema.properties.section.enum, Object.keys(COUNTRY_READERS));
    const doc = listed.inputSchema.properties.arguments.description;
    for (const [section, reader] of Object.entries(COUNTRY_READERS)) {
      const schema = z.toJSONSchema(reader.args, { io: 'input' });
      const keys = Object.keys(schema.properties ?? {});
      const entry = new RegExp(`(?:Keys per section: |; )${section}: ([^;]*)`).exec(doc);
      assert.ok(entry, `arguments description does not list section ${section}`);
      const listed = entry[1].split(', ');
      for (const key of keys) {
        const required = (schema.required ?? []).includes(key);
        const property = schema.properties[key];
        if (section === 'vessels' && /^(ne|sw)_(lat|lon)$/.test(key)) continue;
        if (section === 'flights' && key === 'page_size') continue;
        // A key with one fixed value: shown with that value when the call must
        // send it (housing, imf), left out when it is optional.
        if (property.const !== undefined) {
          const shown = `${key}="${property.const}"`;
          assert.equal(listed.includes(shown), required, `section ${section}: fixed argument ${key}`);
          continue;
        }
        const name = required ? key : `${key}?`;
        const expected = property.enum ? `${name}=${property.enum.map(value => JSON.stringify(value, null, 2)).join('|')}` : name;
        assert.ok(listed.includes(expected), `section ${section} does not list ${expected}`);
      }
    }
  });
});
