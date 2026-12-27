import { McpServer } from '@modelcontextprotocol/server';
import { Sprut, Schema } from 'spruthub-client';
import Ajv from 'ajv';
import { z } from 'zod';
import { createRequire } from 'node:module';

const { name, version } = createRequire(import.meta.url)('../package.json');
const defaultMethods = new Set([
  'hub.list', 'accessory.list', 'accessory.search', 'characteristic.update',
  'scenario.list', 'scenario.get', 'room.list', 'room.get',
]);
const ajv = new Ajv({ strict: false });
const validateEnhanced = new Map(Schema.getAvailableMethods().flatMap(method => {
  const schema = Schema.getMethodSchema(method);
  return schema.enhanced
    ? [[method, ajv.compile({ ...schema.params, additionalProperties: false })]]
    : [];
}));
const methodName = z.string().min(1).max(128);
const reply = (message, data, metadata) => ({
  content: [
    { type: 'text', text: message },
    ...(data === undefined ? [] : [{ type: 'text', text: JSON.stringify(data, null, 2) }]),
  ],
  ...(metadata ? { _meta: metadata } : {}),
});
const failure = message => ({ ...reply(message), isError: true });

export function createHub(env) {
  let client;
  let connecting;
  let closed = false;

  return {
    async call(method, parameters) {
      if (closed) throw new Error('Hub connection closed');
      client ??= new Sprut({
        wsUrl: env.SPRUTHUB_WS_URL,
        token: env.SPRUTHUB_TOKEN,
        sprutEmail: env.SPRUTHUB_EMAIL,
        sprutPassword: env.SPRUTHUB_PASSWORD,
        serial: env.SPRUTHUB_SERIAL,
        strictValidation: true,
        defaultTimeout: 5000,
      });
      connecting ??= client.connected().finally(() => { connecting = undefined; });
      await connecting;
      return client.callMethod(method, parameters);
    },
    async close() {
      closed = true;
      await client?.close();
    },
  };
}

export function createServer(hub, { enableAdmin = false } = {}) {
  const server = new McpServer({ name, version }, { capabilities: { tools: {} } });
  const methods = new Set(Schema.getAvailableMethods().filter(
    method => enableAdmin || defaultMethods.has(method)
  ));

  server.registerTool('spruthub_list_methods', {
    description: 'List enabled Sprut.hub methods, optionally filtered by category.',
    inputSchema: z.strictObject({ category: z.enum(Schema.getCategories()).optional() }),
  }, async ({ category }) => {
    const summaries = [...methods].flatMap(name => {
      const schema = Schema.getMethodSchema(name);
      if (category && schema.category !== category) return [];
      return [{
        name,
        category: schema.category,
        description: schema.description,
        hasRest: Boolean(schema.rest),
        restMapping: schema.rest ? `${schema.rest.method} ${schema.rest.path}` : null,
      }];
    });
    return reply(`Found ${summaries.length} enabled API methods`, summaries, {
      methods: summaries,
      totalCount: summaries.length,
      category: category || 'all',
      availableCategories: Schema.getCategories(),
    });
  });

  server.registerTool('spruthub_get_method_schema', {
    description: 'Get the parameter schema for an enabled Sprut.hub method.',
    inputSchema: z.strictObject({ methodName }),
  }, async ({ methodName }) => {
    if (!methods.has(methodName)) return failure('Unknown or disabled Sprut.hub method');
    const schema = Schema.getMethodSchema(methodName);
    return reply(`Schema for ${methodName}`, schema, {
      methodName, schema, category: schema.category,
      hasRest: Boolean(schema.rest), hasExamples: Boolean(schema.examples?.length),
    });
  });

  server.registerTool('spruthub_call_method', {
    description: 'Call an enabled Sprut.hub method. Consult its schema before calling.',
    inputSchema: z.strictObject({
      methodName,
      parameters: z.record(z.string(), z.unknown()).optional(),
    }),
  }, async ({ methodName, parameters = {} }) => {
    if (!methods.has(methodName)) return failure('Unknown or disabled Sprut.hub method');

    const validate = validateEnhanced.get(methodName);
    if (validate && !validate(parameters)) return failure('Invalid Sprut.hub method parameters');

    try {
      const result = await hub.call(methodName, parameters);
      if (result?.isSuccess !== true) {
        const code = Number.isInteger(result?.code) ? ` (code ${result.code})` : '';
        return failure(`Sprut.hub call failed${code}`);
      }
      return reply(`Called ${methodName} successfully`, result, {
        methodName, parameters, result, schema: Schema.getMethodSchema(methodName),
      });
    } catch {
      return failure('Sprut.hub connection or request failed');
    }
  });
  return server;
}
