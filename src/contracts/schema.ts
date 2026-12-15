// Zero-dependency TypeScript-first schema validator & JSON Schema 2020-12 emitter.
// Browser- and Worker-safe (ES2022/Safari 16+, zero DOM, Node, or Cloudflare globals).

export interface SchemaIssue {
  path: string;
  message: string;
  code: string;
}

export class SchemaValidationError extends Error {
  constructor(public issues: SchemaIssue[], message?: string) {
    super(message || issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join('; ') || 'Validation failed');
    this.name = 'SchemaValidationError';
  }
}

export type ParseResult<T> =
  | { ok: true; data: T }
  | { ok: false; issues: SchemaIssue[] };

export type JsonSchema = Record<string, unknown>;

export interface Schema<T> {
  readonly _output?: T;
  readonly isOptional?: boolean;
  readonly description?: string;
  parse(input: unknown, path?: string): T;
  safeParse(input: unknown, path?: string): ParseResult<T>;
  toJsonSchema(): JsonSchema;
  optional(): Schema<T | undefined> & { readonly isOptional: true };
  nullable(): Schema<T | null>;
  default(fallback: T | (() => T)): Schema<T>;
  describe(description: string): Schema<T>;
}

export type Infer<S> = S extends Schema<infer T> ? T : never;

type OptionalKeys<Shape extends Record<string, Schema<any>>> = {
  [K in keyof Shape]: Shape[K] extends { readonly isOptional: true } ? K : never;
}[keyof Shape];

type RequiredKeys<Shape extends Record<string, Schema<any>>> = Exclude<keyof Shape, OptionalKeys<Shape>>;

type Simplify<T> = { [K in keyof T]: T[K] } & {};

export type InferObject<Shape extends Record<string, Schema<any>>> = Simplify<
  { [K in RequiredKeys<Shape>]: Infer<Shape[K]> } &
  { [K in OptionalKeys<Shape>]?: Infer<Shape[K]> }
>;

function makeSchema<T>(
  run: (input: unknown, path: string) => ParseResult<T>,
  json: () => JsonSchema,
  meta: { isOptional?: boolean; description?: string } = {},
): Schema<T> {
  const schema: Schema<T> = {
    ...(meta.isOptional ? { isOptional: true } : {}),
    ...(meta.description !== undefined ? { description: meta.description } : {}),
    safeParse(input: unknown, path = ''): ParseResult<T> {
      return run(input, path);
    },
    parse(input: unknown, path = ''): T {
      const r = run(input, path);
      if (!r.ok) throw new SchemaValidationError(r.issues);
      return r.data;
    },
    toJsonSchema(): JsonSchema {
      const base = json();
      return meta.description !== undefined ? { ...base, description: meta.description } : base;
    },
    optional() {
      return makeSchema<T | undefined>(
        (input, path) => (input === undefined ? { ok: true, data: undefined } : run(input, path)),
        () => schema.toJsonSchema(),
        { ...meta, isOptional: true },
      ) as Schema<T | undefined> & { readonly isOptional: true };
    },
    nullable() {
      return makeSchema<T | null>(
        (input, path) => (input === null ? { ok: true, data: null } : run(input, path)),
        () => {
          const inner = schema.toJsonSchema();
          if (typeof inner.type === 'string') return { ...inner, type: [inner.type, 'null'] };
          return { anyOf: [inner, { type: 'null' }] };
        },
        meta,
      );
    },
    default(fallback: T | (() => T)) {
      return makeSchema<T>(
        (input, path) => {
          if (input === undefined) {
            const val = typeof fallback === 'function' ? (fallback as () => T)() : fallback;
            return { ok: true, data: val };
          }
          return run(input, path);
        },
        () => {
          const base = schema.toJsonSchema();
          const defVal = typeof fallback === 'function' ? undefined : fallback;
          return defVal !== undefined ? { ...base, default: defVal } : base;
        },
        { ...meta, isOptional: true },
      );
    },
    describe(description: string) {
      return makeSchema<T>(run, json, { ...meta, description });
    },
  };
  return schema;
}

const joinPath = (base: string, key: string | number): string =>
  typeof key === 'number' ? `${base}[${key}]` : base ? `${base}.${key}` : key;

const EMAIL_RX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function string(opts: {
  min?: number;
  max?: number;
  pattern?: RegExp;
  format?: 'email' | 'uri' | 'date-time' | 'uuid';
  trim?: boolean;
  description?: string;
} = {}): Schema<string> {
  return makeSchema<string>(
    (input, path) => {
      if (typeof input !== 'string') {
        return { ok: false, issues: [{ path, code: 'invalid_type', message: 'Expected a string' }] };
      }
      const val = opts.trim ? input.trim() : input;
      if (opts.min !== undefined && val.length < opts.min) {
        return { ok: false, issues: [{ path, code: 'too_small', message: `Must be at least ${opts.min} characters` }] };
      }
      if (opts.max !== undefined && val.length > opts.max) {
        return { ok: false, issues: [{ path, code: 'too_big', message: `Must be at most ${opts.max} characters` }] };
      }
      if (opts.pattern && !opts.pattern.test(val)) {
        return { ok: false, issues: [{ path, code: 'invalid_string', message: 'Invalid format' }] };
      }
      if (opts.format === 'email' && !EMAIL_RX.test(val)) {
        return { ok: false, issues: [{ path, code: 'invalid_string', message: 'Invalid email address' }] };
      }
      if (opts.format === 'uuid' && !UUID_RX.test(val)) {
        return { ok: false, issues: [{ path, code: 'invalid_string', message: 'Invalid UUID' }] };
      }
      if (opts.format === 'uri') {
        try { new URL(val); } catch {
          return { ok: false, issues: [{ path, code: 'invalid_string', message: 'Invalid URI' }] };
        }
      }
      if (opts.format === 'date-time' && Number.isNaN(Date.parse(val))) {
        return { ok: false, issues: [{ path, code: 'invalid_string', message: 'Invalid ISO date-time' }] };
      }
      return { ok: true, data: val };
    },
    () => ({
      type: 'string',
      ...(opts.min !== undefined ? { minLength: opts.min } : {}),
      ...(opts.max !== undefined ? { maxLength: opts.max } : {}),
      ...(opts.pattern ? { pattern: opts.pattern.source } : {}),
      ...(opts.format ? { format: opts.format } : {}),
    }),
    { description: opts.description },
  );
}

export function number(opts: {
  min?: number;
  max?: number;
  int?: boolean;
  coerce?: boolean;
  description?: string;
} = {}): Schema<number> {
  return makeSchema<number>(
    (input, path) => {
      const n = opts.coerce && typeof input === 'string' && input.trim() !== '' ? Number(input) : input;
      if (typeof n !== 'number' || !Number.isFinite(n)) {
        return { ok: false, issues: [{ path, code: 'invalid_type', message: 'Expected a finite number' }] };
      }
      if (opts.int && !Number.isInteger(n)) {
        return { ok: false, issues: [{ path, code: 'invalid_type', message: 'Expected an integer' }] };
      }
      if (opts.min !== undefined && n < opts.min) {
        return { ok: false, issues: [{ path, code: 'too_small', message: `Must be >= ${opts.min}` }] };
      }
      if (opts.max !== undefined && n > opts.max) {
        return { ok: false, issues: [{ path, code: 'too_big', message: `Must be <= ${opts.max}` }] };
      }
      return { ok: true, data: n };
    },
    () => ({
      type: opts.int ? 'integer' : 'number',
      ...(opts.min !== undefined ? { minimum: opts.min } : {}),
      ...(opts.max !== undefined ? { maximum: opts.max } : {}),
    }),
    { description: opts.description },
  );
}

export function integer(opts: {
  min?: number;
  max?: number;
  coerce?: boolean;
  description?: string;
} = {}): Schema<number> {
  return number({ ...opts, int: true });
}

export function boolean(opts: { coerce?: boolean; description?: string } = {}): Schema<boolean> {
  return makeSchema<boolean>(
    (input, path) => {
      if (typeof input === 'boolean') return { ok: true, data: input };
      if (opts.coerce) {
        if (input === 'true' || input === '1' || input === 1) return { ok: true, data: true };
        if (input === 'false' || input === '0' || input === 0) return { ok: true, data: false };
      }
      return { ok: false, issues: [{ path, code: 'invalid_type', message: 'Expected a boolean' }] };
    },
    () => ({ type: 'boolean' }),
    { description: opts.description },
  );
}

export function literal<const T extends string | number | boolean | null>(
  value: T,
  description?: string,
): Schema<T> {
  return makeSchema<T>(
    (input, path) =>
      input === value
        ? { ok: true, data: value }
        : { ok: false, issues: [{ path, code: 'invalid_literal', message: `Expected ${JSON.stringify(value)}` }] },
    () => ({ const: value }),
    { description },
  );
}

export function enumValues<const T extends readonly [string, ...string[]]>(
  values: T,
  description?: string,
): Schema<T[number]> {
  return makeSchema<T[number]>(
    (input, path) =>
      typeof input === 'string' && (values as readonly string[]).includes(input)
        ? { ok: true, data: input as T[number] }
        : { ok: false, issues: [{ path, code: 'invalid_enum', message: `Expected one of: ${values.join(', ')}` }] },
    () => ({ type: 'string', enum: [...values] }),
    { description },
  );
}

export function array<T>(
  item: Schema<T>,
  opts: { min?: number; max?: number; description?: string } = {},
): Schema<T[]> {
  return makeSchema<T[]>(
    (input, path) => {
      if (!Array.isArray(input)) {
        return { ok: false, issues: [{ path, code: 'invalid_type', message: 'Expected an array' }] };
      }
      if (opts.min !== undefined && input.length < opts.min) {
        return { ok: false, issues: [{ path, code: 'too_small', message: `Expected at least ${opts.min} items` }] };
      }
      if (opts.max !== undefined && input.length > opts.max) {
        return { ok: false, issues: [{ path, code: 'too_big', message: `Expected at most ${opts.max} items` }] };
      }
      const out: T[] = [];
      const issues: SchemaIssue[] = [];
      for (let i = 0; i < input.length; i++) {
        const r = item.safeParse(input[i], joinPath(path, i));
        if (r.ok) out.push(r.data);
        else issues.push(...r.issues);
      }
      return issues.length ? { ok: false, issues } : { ok: true, data: out };
    },
    () => ({
      type: 'array',
      items: item.toJsonSchema(),
      ...(opts.min !== undefined ? { minItems: opts.min } : {}),
      ...(opts.max !== undefined ? { maxItems: opts.max } : {}),
    }),
    { description: opts.description },
  );
}

export function object<Shape extends Record<string, Schema<any>>>(
  shape: Shape,
  opts: { strict?: boolean; description?: string } = {},
): Schema<InferObject<Shape>> & { readonly shape: Shape } {
  const schema = makeSchema<InferObject<Shape>>(
    (input, path) => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return { ok: false, issues: [{ path, code: 'invalid_type', message: 'Expected an object' }] };
      }
      const rec = input as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      const issues: SchemaIssue[] = [];
      for (const [k, fieldSchema] of Object.entries(shape)) {
        const val = Object.hasOwn(rec, k) ? rec[k] : undefined;
        const r = fieldSchema.safeParse(val, joinPath(path, k));
        if (r.ok) {
          if (r.data !== undefined) {
            Object.defineProperty(out, k, { value: r.data, enumerable: true, writable: true, configurable: true });
          }
        } else {
          issues.push(...r.issues);
        }
      }
      if (opts.strict) {
        for (const k of Object.keys(rec)) {
          if (!Object.hasOwn(shape, k)) {
            issues.push({ path: joinPath(path, k), code: 'unrecognized_key', message: `Unrecognized field "${k}"` });
          }
        }
      }
      return issues.length ? { ok: false, issues } : { ok: true, data: out as InferObject<Shape> };
    },
    () => {
      const properties: Record<string, JsonSchema> = {};
      const required: string[] = [];
      for (const [k, fieldSchema] of Object.entries(shape)) {
        properties[k] = fieldSchema.toJsonSchema();
        if (!fieldSchema.isOptional) required.push(k);
      }
      return {
        type: 'object',
        properties,
        ...(required.length ? { required } : {}),
        ...(opts.strict ? { additionalProperties: false } : {}),
      };
    },
    { description: opts.description },
  ) as Schema<InferObject<Shape>> & { readonly shape: Shape };
  return Object.assign(schema, { shape });
}

export function record<V>(
  valueSchema: Schema<V>,
  opts: { description?: string } = {},
): Schema<Record<string, V>> {
  return makeSchema<Record<string, V>>(
    (input, path) => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return { ok: false, issues: [{ path, code: 'invalid_type', message: 'Expected a key-value object' }] };
      }
      const out: Record<string, V> = {};
      const issues: SchemaIssue[] = [];
      for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
          issues.push({ path: joinPath(path, k), code: 'invalid_key', message: `Forbidden key "${k}"` });
          continue;
        }
        const r = valueSchema.safeParse(v, joinPath(path, k));
        if (r.ok) {
          Object.defineProperty(out, k, { value: r.data, enumerable: true, writable: true, configurable: true });
        } else {
          issues.push(...r.issues);
        }
      }
      return issues.length ? { ok: false, issues } : { ok: true, data: out };
    },
    () => ({
      type: 'object',
      additionalProperties: valueSchema.toJsonSchema(),
    }),
    { description: opts.description },
  );
}

export function union<const Options extends readonly Schema<any>[]>(
  options: Options,
  description?: string,
): Schema<Infer<Options[number]>> {
  return makeSchema<Infer<Options[number]>>(
    (input, path) => {
      for (const opt of options) {
        const r = opt.safeParse(input, path);
        if (r.ok) return r;
      }
      return { ok: false, issues: [{ path, code: 'invalid_union', message: 'Value does not match any allowed type' }] };
    },
    () => ({ anyOf: options.map((o) => o.toJsonSchema()) }),
    { description },
  );
}

export function unknown(description?: string): Schema<unknown> {
  return makeSchema<unknown>(
    (input) => ({ ok: true, data: input }),
    () => ({}),
    { description },
  );
}

export function toJsonSchema(schema: Schema<any>): JsonSchema {
  return schema.toJsonSchema();
}

export const s = {
  string,
  number,
  integer,
  boolean,
  literal,
  enum: enumValues,
  array,
  object,
  record,
  union,
  unknown,
};
