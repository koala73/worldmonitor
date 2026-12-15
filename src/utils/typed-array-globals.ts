/**
 * luma.gl keeps the typed-array constructors it saw at load and throws the bare
 * constructor name ("Uint32Array") when deck.gl later builds an array from a
 * different global of the same name. Sentry WORLDMONITOR-1KQ and -1DH came from
 * browsers where something outside our bundle had replaced the global. These
 * helpers describe the replacement so the next report names its source.
 */

const TYPED_ARRAY_NAMES = [
  'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array',
  'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array',
  'BigInt64Array', 'BigUint64Array',
] as const;

const SOURCE_PREFIX_LENGTH = 300;
const MAX_SCRIPT_ORIGINS = 10;

interface ReplacedTypedArray {
  /** `Function.prototype.toString` ends in `[native code]`. */
  native: boolean;
  /** Name of the constructor's parent: `TypedArray` for the browser's own. */
  parent: string;
  /** The global is an accessor property rather than a plain value. */
  accessor: boolean;
  /** Start of the replacement's source, only when it is not native. */
  sourcePrefix?: string;
  /** An array built from the global has the global as its constructor. */
  instanceMatches?: boolean;
  /** Start of that array's constructor source, when it is a different one. */
  instanceSource?: string;
  /** Building that array threw; the constructor details above still hold. */
  instanceError?: string;
  /** Inspecting the global threw (a hostile getter or proxy trap). */
  error?: string;
}

/** A thrown value can itself throw when read or converted, so fall back to a fixed string. */
function describeThrown(thrown: unknown): string {
  try {
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    return typeof message === 'string' ? message.slice(0, SOURCE_PREFIX_LENGTH) : 'unprintable thrown value';
  } catch {
    return 'unprintable thrown value';
  }
}

/**
 * Flat on purpose: Sentry normalizes `contexts` three levels deep, so objects
 * nested inside an array arrive as "[Object]". Per-constructor details use
 * dotted keys such as `Uint32Array.native`.
 */
export type TypedArrayGlobalsReport = Record<string, string | boolean | string[]> & {
  replaced: string[];
  /** Origins of `<script src>` tags that are not this page's origin. */
  foreignScriptOrigins: string[];
};

export function isTypedArrayNameMessage(message: string): boolean {
  return (TYPED_ARRAY_NAMES as readonly string[]).includes(message);
}

function constructorSource(ctor: unknown): string {
  try {
    return Function.prototype.toString.call(ctor);
  } catch {
    return '';
  }
}

function isAccessor(scope: Record<string, unknown>, name: string): boolean {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(scope, name);
    return !!descriptor && ('get' in descriptor || 'set' in descriptor);
  } catch {
    return false;
  }
}

function parentName(ctor: unknown): string {
  const parent = (Object.getPrototypeOf(ctor) as { name?: unknown } | null)?.name;
  return typeof parent === 'string' ? parent : '';
}

function describeGlobal(name: string, scope: Record<string, unknown>): ReplacedTypedArray | null {
  const accessor = isAccessor(scope, name);
  try {
    const ctor = scope[name];
    // An engine without this type (BigInt arrays on old WebViews) has nothing to replace.
    if (ctor === undefined && !accessor) return null;
    if (typeof ctor !== 'function') {
      return { native: false, parent: ctor === null ? 'object' : typeof ctor, accessor };
    }
    const source = constructorSource(ctor);
    const native = /\{\s*\[native code\]\s*\}\s*$/.test(source);
    const parent = parentName(ctor);
    // deck.gl builds arrays with `new Uint32Array(n)`, and luma.gl checks the
    // resulting array's constructor. A proxy can look native and still return
    // another class's instances, so build one and compare.
    let instanceMatches = true;
    let instanceSource: string | undefined;
    let instanceError: string | undefined;
    try {
      const instanceCtor: unknown = new (ctor as new (length: number) => { constructor: unknown })(0).constructor;
      if (instanceCtor !== ctor) {
        instanceMatches = false;
        instanceSource = constructorSource(instanceCtor).slice(0, SOURCE_PREFIX_LENGTH);
      }
    } catch (error) {
      instanceError = describeThrown(error);
    }
    if (
      native && parent === 'TypedArray' && (ctor as { name?: unknown }).name === name
      && !accessor && instanceMatches && instanceError === undefined
    ) {
      return null;
    }
    return {
      native,
      parent,
      accessor,
      ...(native ? {} : { sourcePrefix: source.slice(0, SOURCE_PREFIX_LENGTH) }),
      ...(instanceMatches ? {} : { instanceMatches, instanceSource }),
      ...(instanceError === undefined ? {} : { instanceError }),
    };
  } catch (error) {
    return {
      native: false,
      parent: '',
      accessor,
      error: describeThrown(error),
    };
  }
}

function foreignScriptOrigins(doc: Pick<Document, 'scripts'> | undefined, pageOrigin: string): string[] {
  if (!doc?.scripts) return [];
  const origins = new Set<string>();
  for (const script of Array.from(doc.scripts)) {
    const src = script.getAttribute?.('src');
    if (!src) continue;
    try {
      const url = new URL(src, pageOrigin === 'null' ? undefined : pageOrigin);
      const origin = url.origin === 'null' ? `${url.protocol}//${url.host}` : url.origin;
      if (origin !== pageOrigin) origins.add(origin);
    } catch {
      // An unparsable src tells us nothing about where it came from.
    }
    if (origins.size >= MAX_SCRIPT_ORIGINS) break;
  }
  return [...origins];
}

export function describeTypedArrayGlobals(
  scope: Record<string, unknown> = globalThis as unknown as Record<string, unknown>,
  doc: Pick<Document, 'scripts'> | undefined = typeof document === 'undefined' ? undefined : document,
  pageOrigin: string = typeof location === 'undefined' ? 'null' : location.origin,
): TypedArrayGlobalsReport {
  const report: TypedArrayGlobalsReport = {
    replaced: [],
    foreignScriptOrigins: foreignScriptOrigins(doc, pageOrigin),
  };
  for (const name of TYPED_ARRAY_NAMES) {
    const entry = describeGlobal(name, scope);
    if (!entry) continue;
    report.replaced.push(name);
    report[`${name}.native`] = entry.native;
    report[`${name}.parent`] = entry.parent;
    report[`${name}.accessor`] = entry.accessor;
    if (entry.sourcePrefix !== undefined) report[`${name}.source`] = entry.sourcePrefix;
    if (entry.instanceMatches !== undefined) report[`${name}.instanceMatches`] = entry.instanceMatches;
    if (entry.instanceSource !== undefined) report[`${name}.instanceSource`] = entry.instanceSource;
    if (entry.instanceError !== undefined) report[`${name}.instanceError`] = entry.instanceError;
    if (entry.error !== undefined) report[`${name}.error`] = entry.error;
  }
  return report;
}
