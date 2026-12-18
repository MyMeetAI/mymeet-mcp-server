import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { MyMeetApiClient } from '../client.js';
import { RecordMeetingSchema } from '../types.js';
import { formatToolError } from '../errors.js';

export function registerRecordMeeting(server: McpServer, client: MyMeetApiClient): RegisteredTool {
  return server.tool(
    'mymeet_record_meeting',
    'Schedule or start recording in Google Meet, Zoom, Yandex Telemost, SberJazz, TrueConf, KonturTalk, Microsoft Teams, Jitsi, MTS Link, Lark, or Bitrix24. Use a cron expression for recurring recordings.',
    RecordMeetingSchema.shape,
    async (params) => {
      try {
        const result = await client.recordMeeting(params);
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );
}
