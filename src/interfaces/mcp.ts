import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { actions } from './api.ts';
import { access } from '../core/access.ts';
import { safeError } from '../core/model.ts';
import { rpc } from './ipc.ts';
import pkg from '../../package.json' with { type: 'json' };

export async function mcp(profile: string) {
  const server = new McpServer({ name: 'chatmirror', version: pkg.version });
  const invoke = rpc(profile);
  const rights = access(profile).permissions;
  for (const [method, action] of Object.entries(actions)) {
    if (!rights.includes(action.right) || (method === 'chats.map' && profile !== 'owner')) continue;
    server.registerTool(
      method.replace('.', '_'),
      {
        description: action.description,
        inputSchema: action.schema,
        annotations: {
          readOnlyHint:
            ['read', 'download'].includes(action.right) ||
            method.endsWith('.preview') ||
            ['chats.map', 'chats.reactions'].includes(method),
          destructiveHint: [
            'cleanup.confirm',
            'attachments.release',
            'messages.delete',
            'accounts.remove',
            'accounts.rename',
          ].includes(method),
          openWorldHint: true,
        },
      },
      async (args) => {
        try {
          const data = await invoke(method, args);
          return { content: [{ type: 'text', text: JSON.stringify(data) }] };
        } catch (e) {
          return { isError: true, content: [{ type: 'text', text: safeError(e) }] };
        }
      },
    );
  }
  await server.connect(new StdioServerTransport());
}
