import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Credential, OAuthCredential } from '../src/client.js';
import { createServer } from '../src/server.js';

const RESOURCE_METADATA = 'https://mcp.mymeet.ai/.well-known/oauth-protected-resource';
const OAUTH: OAuthCredential = {
  kind: 'oauth',
  email: 'user@mymeet.ai',
  subject: 'google-oauth2|1234567890',
  resourceMetadata: RESOURCE_METADATA,
};

const fetchBackend = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const connections: Array<{ client: Client; server: ReturnType<typeof createServer> }> = [];

async function connect(credential: Credential | string): Promise<Client> {
  vi.stubEnv('MYMEET_SERVICE_SECRET', 'svc-secret');
  vi.stubGlobal('fetch', fetchBackend);
  const server = createServer(credential, 'https://backend.example');
  const client = new Client({ name: 'oauth-tools-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  connections.push({ client, server });
  return client;
}

function respondWith(body: string, status: number) {
  fetchBackend.mockImplementation(async () => new Response(body, { status }));
}

function payloadOf(result: Awaited<ReturnType<Client['callTool']>>) {
  return JSON.parse((result.content as Array<{ text: string }>)[0].text);
}

afterEach(async () => {
  for (const { client, server } of connections.splice(0)) {
    await client.close();
    await server.close();
  }
  fetchBackend.mockReset();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('tools/list', () => {
  it('declares OAuth on every tool and adds the profile tool for an OAuth caller', async () => {
    const client = await connect(OAUTH);
    const { tools } = await client.listTools();

    expect(tools.length).toBeGreaterThan(1);
    for (const tool of tools) {
      expect(tool._meta?.securitySchemes).toEqual([
        { type: 'oauth2', scopes: ['openid', 'email', 'offline_access'] },
      ]);
    }
    const profile = tools.find(tool => tool.name === 'mymeet_get_profile');
    expect(profile?._meta?.['openai/profile']).toBe(true);
    expect(profile?.annotations?.readOnlyHint).toBe(true);
    expect(profile?.outputSchema?.required).toEqual(['id']);
  });

  it('keeps the API-key tool list unchanged', async () => {
    const client = await connect('test-api-key');
    const { tools } = await client.listTools();

    expect(tools.map(tool => tool.name)).not.toContain('mymeet_get_profile');
    expect(tools.some(tool => tool._meta?.securitySchemes)).toBe(false);
  });
});

describe('an OAuth account MyMeet does not know', () => {
  it('asks ChatGPT to offer reconnecting instead of blaming an API key', async () => {
    respondWith('Unauthorized', 401);
    const client = await connect(OAUTH);

    const result = await client.callTool({ name: 'mymeet_list_meetings', arguments: {} });

    expect(result.isError).toBe(true);
    expect(result._meta?.['mcp/www_authenticate']).toEqual([
      expect.stringContaining(`resource_metadata="${RESOURCE_METADATA}"`),
    ]);
    const payload = payloadOf(result);
    expect(payload.error).toBe('AccountMismatchError');
    expect(payload.message).toContain('user@mymeet.ai');
  });

  it('fails the profile with the same reconnect challenge', async () => {
    respondWith('Unauthorized', 401);
    const client = await connect(OAUTH);

    const result = await client.callTool({ name: 'mymeet_get_profile', arguments: {} });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result._meta?.['mcp/www_authenticate']).toHaveLength(1);
  });
});

it('does not attach a reconnect challenge to a rejected API key', async () => {
  respondWith('Unauthorized', 401);
  const client = await connect('bad-key');

  const result = await client.callTool({ name: 'mymeet_list_meetings', arguments: {} });

  expect(result.isError).toBe(true);
  expect(result._meta).toBeUndefined();
  expect(payloadOf(result).error).toBe('AuthError');
});

describe('mymeet_get_profile', () => {
  it('uses the stable subject as the id, not the email', async () => {
    respondWith(JSON.stringify({ meetings: [], total: 0 }), 200);
    const client = await connect(OAUTH);

    const result = await client.callTool({ name: 'mymeet_get_profile', arguments: {} });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ id: 'google-oauth2|1234567890', email: 'user@mymeet.ai' });
    expect(new URL(fetchBackend.mock.calls[0][0]).searchParams.get('perPage')).toBe('1');
  });

  it('still identifies an account whose seat is refused', async () => {
    respondWith(JSON.stringify({ message: 'Integrations require a paid seat' }), 403);
    const client = await connect(OAUTH);

    const result = await client.callTool({ name: 'mymeet_get_profile', arguments: {} });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ id: 'google-oauth2|1234567890' });
  });
});
