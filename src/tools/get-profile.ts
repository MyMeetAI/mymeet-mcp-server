import { z } from 'zod';
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { MyMeetApiClient, OAuthCredential } from '../client.js';
import { AccessDeniedError, formatToolError } from '../errors.js';

// ChatGPT validates the result against its own profile schema, so this mirrors it field for field.
const ProfileShape = {
  id: z.string().min(1).regex(/\S/),
  name: z.string().optional(),
  email: z.string().optional(),
  nickname: z.string().optional(),
};

export function registerGetProfile(
  server: McpServer,
  client: MyMeetApiClient,
  credential: OAuthCredential,
): RegisteredTool {
  return server.registerTool(
    'mymeet_get_profile',
    {
      description: 'Return the MyMeet account this connection is signed in as.',
      outputSchema: ProfileShape,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      _meta: { 'openai/profile': true },
    },
    async () => {
      try {
        await client.listMeetings(1, 1);
      } catch (error) {
        // A refused free seat still proves MyMeet knows the account; only an unknown identity has no profile.
        if (!(error instanceof AccessDeniedError)) return formatToolError(error);
      }
      const profile = { id: credential.subject, email: credential.email };
      return {
        structuredContent: profile,
        content: [{ type: 'text', text: JSON.stringify(profile) }],
      };
    },
  );
}
