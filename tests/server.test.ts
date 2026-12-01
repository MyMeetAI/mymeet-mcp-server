import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createServer, isSearchToolEnabled } from '../src/server.js';

describe('isSearchToolEnabled', () => {
  afterEach(() => {
    delete process.env.MYMEET_ENABLE_SEARCH_TOOL;
  });

  it('keeps search enabled by default', () => {
    expect(isSearchToolEnabled(undefined)).toBe(true);
  });

  it('disables search for false-like environment values', () => {
    expect(isSearchToolEnabled('false')).toBe(false);
    expect(isSearchToolEnabled('FALSE')).toBe(false);
    expect(isSearchToolEnabled('0')).toBe(false);
  });

  it('keeps search enabled for other values', () => {
    expect(isSearchToolEnabled('true')).toBe(true);
    expect(isSearchToolEnabled('1')).toBe(true);
  });

  it('does not register mymeet_search_meetings when disabled', () => {
    process.env.MYMEET_ENABLE_SEARCH_TOOL = 'false';

    const server = createServer('test-api-key') as any;

    expect(Object.keys(server._registeredTools)).not.toContain('mymeet_search_meetings');
    expect(Object.keys(server._registeredTools)).toContain('mymeet_list_meetings');
  });
});

it('advertises all recording platforms and accepts the legacy names in the MCP schema', async () => {
  const server = createServer('test-api-key');
  const client = new Client({ name: 'schema-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    const recording = tools.find(tool => tool.name === 'mymeet_record_meeting');

    expect(recording?.inputSchema.properties?.source).toMatchObject({
      enum: expect.arrayContaining([
        'gmeet', 'zoom', 'yandextelemost', 'sberjazz', 'trueconf', 'konturtalk',
        'msteams', 'jitsi', 'mtslink', 'lark', 'bitrix24', 'telemost', 'teams',
      ]),
    });
    expect(recording?.inputSchema.required).not.toContain('source');
  } finally {
    await client.close();
    await server.close();
  }
});
