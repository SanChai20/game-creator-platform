// Worker-only OpenAPI 3.1 document builder & route registry.
// NEVER import this module from web/ (browser code only imports schema.ts, errors.ts, pagination.ts, game.ts, commerce.ts).
import { toJsonSchema, type JsonSchema, type Schema } from './schema.ts';

export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';
export type AuthMode = 'none' | 'session' | 'bearer' | 'admin' | 'webhook';

export interface OpenApiResponseDef {
  description: string;
  schema?: Schema<any>;
  contentType?: string;
}

export interface OpenApiRouteDef {
  method: HttpMethod;
  path: string;
  operationId?: string;
  summary: string;
  description?: string;
  tags?: string[];
  auth?: AuthMode;
  params?: Schema<any>;
  query?: Schema<any>;
  body?: Schema<any>;
  responses?: Record<number, OpenApiResponseDef>;
}

export interface OpenApiDocument {
  openapi: '3.1.0';
  jsonSchemaDialect: string;
  info: { title: string; version: string; description?: string };
  servers?: { url: string; description?: string }[];
  tags?: { name: string; description?: string }[];
  paths: Record<string, Record<string, unknown>>;
  components: {
    schemas: Record<string, JsonSchema>;
    securitySchemes: Record<string, unknown>;
  };
}

/** Converts `:param` path segments (Hono style) into OpenAPI `{param}` segments. */
export function normalizeOpenApiPath(path: string): string {
  const clean = path.startsWith('/') ? path : `/${path}`;
  return clean.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, '{$1}');
}

function objectPropsToParams(
  schema: Schema<any> | undefined,
  location: 'path' | 'query',
): Record<string, unknown>[] {
  if (!schema) return [];
  const js = toJsonSchema(schema);
  const props = (js.properties || {}) as Record<string, JsonSchema>;
  const reqSet = new Set(Array.isArray(js.required) ? (js.required as string[]) : []);
  return Object.entries(props).map(([name, propSchema]) => ({
    name,
    in: location,
    required: location === 'path' ? true : reqSet.has(name),
    ...(typeof propSchema.description === 'string' ? { description: propSchema.description } : {}),
    schema: propSchema,
  }));
}

const DEFAULT_ERROR_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['ok', 'error'],
  properties: {
    ok: { const: false },
    error: {
      type: 'object',
      required: ['code', 'message'],
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
        requestId: { type: 'string' },
        hint: { type: 'string' },
        key: { type: 'string' },
        params: { type: 'object', additionalProperties: { type: 'string' } },
        fields: {
          type: 'array',
          items: {
            type: 'object',
            required: ['path', 'message'],
            properties: {
              path: { type: 'string' },
              message: { type: 'string' },
              code: { type: 'string' },
            },
          },
        },
      },
    },
  },
};

export class OpenApiRegistry {
  private readonly routes: OpenApiRouteDef[] = [];
  private readonly schemas = new Map<string, JsonSchema>();
  private readonly tagList = new Map<string, string | undefined>();

  constructor() {
    this.schemas.set('ApiErrorEnvelope', DEFAULT_ERROR_SCHEMA);
  }

  tag(name: string, description?: string): this {
    this.tagList.set(name, description);
    return this;
  }

  component(name: string, schema: Schema<any> | JsonSchema): this {
    const js = typeof (schema as Schema<any>).toJsonSchema === 'function'
      ? (schema as Schema<any>).toJsonSchema()
      : (schema as JsonSchema);
    this.schemas.set(name, js);
    return this;
  }

  route(def: OpenApiRouteDef): OpenApiRouteDef {
    const exists = this.routes.findIndex(
      (r) => r.method === def.method && normalizeOpenApiPath(r.path) === normalizeOpenApiPath(def.path),
    );
    if (exists >= 0) this.routes[exists] = def;
    else this.routes.push(def);
    return def;
  }

  listRoutes(): readonly OpenApiRouteDef[] {
    return this.routes;
  }

  build(opts: {
    title?: string;
    version?: string;
    description?: string;
    serverUrl?: string;
  } = {}): OpenApiDocument {
    const paths: Record<string, Record<string, unknown>> = {};
    for (const r of this.routes) {
      const p = normalizeOpenApiPath(r.path);
      paths[p] ??= {};
      const parameters = [
        ...objectPropsToParams(r.params, 'path'),
        ...objectPropsToParams(r.query, 'query'),
      ];
      const responses: Record<string, unknown> = {};
      for (const [code, resp] of Object.entries(r.responses || { 200: { description: 'OK' } })) {
        const ct = resp.contentType || 'application/json';
        responses[code] = {
          description: resp.description,
          ...(resp.schema || resp.contentType
            ? { content: { [ct]: resp.schema ? { schema: toJsonSchema(resp.schema) } : {} } }
            : {}),
        };
      }
      if (!responses['400'] && (r.body || r.query || r.params)) {
        responses['400'] = {
          description: 'Validation or request error',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiErrorEnvelope' } } },
        };
      }
      if (!responses['401'] && r.auth && r.auth !== 'none' && r.auth !== 'webhook') {
        responses['401'] = {
          description: 'Authentication required',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiErrorEnvelope' } } },
        };
      }
      const security =
        r.auth === 'bearer' ? [{ bearerAuth: [] }]
          : r.auth === 'session' || r.auth === 'admin' ? [{ sessionCookie: [] }]
          : undefined;
      paths[p][r.method] = {
        ...(r.operationId ? { operationId: r.operationId } : {}),
        summary: r.summary,
        ...(r.description ? { description: r.description } : {}),
        ...(r.tags?.length ? { tags: r.tags } : {}),
        ...(parameters.length ? { parameters } : {}),
        ...(r.body
          ? {
              requestBody: {
                required: true,
                content: { 'application/json': { schema: toJsonSchema(r.body) } },
              },
            }
          : {}),
        ...(security ? { security } : {}),
        responses,
      };
    }

    const tags = [...this.tagList.entries()].map(([name, description]) => ({
      name,
      ...(description ? { description } : {}),
    }));

    return {
      openapi: '3.1.0',
      jsonSchemaDialect: 'https://json-schema.org/draft/2020-12/schema',
      info: {
        title: opts.title || 'HearthCade Platform API',
        version: opts.version || '1.0.0',
        ...(opts.description ? { description: opts.description } : {}),
      },
      ...(opts.serverUrl ? { servers: [{ url: opts.serverUrl }] } : {}),
      ...(tags.length ? { tags } : {}),
      paths,
      components: {
        schemas: Object.fromEntries(this.schemas),
        securitySchemes: {
          sessionCookie: { type: 'apiKey', in: 'cookie', name: 'sid' },
          bearerAuth: { type: 'http', scheme: 'bearer' },
        },
      },
    };
  }
}

export function createOpenApiRegistry(): OpenApiRegistry {
  return new OpenApiRegistry();
}

/** Shared registry populated by v1 route modules and served at GET /api/v1/openapi.json. */
export const apiV1Registry = createOpenApiRegistry();

export function defineApiRoute(def: OpenApiRouteDef): OpenApiRouteDef {
  return apiV1Registry.route(def);
}
