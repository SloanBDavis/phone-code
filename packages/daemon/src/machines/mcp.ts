/**
 * `wandr mcp`: wandr's tools for the agent of a chat, as a stdio MCP server
 * (JSON-RPC 2.0, one message per line). The daemon gives it to the agents it
 * starts, with the chat's id in WANDR_CHAT; it asks the running daemon
 * through the local control endpoint.
 *
 * computers  where work can go: this computer and the linked ones
 * delegate   start another agent on a task, here or on a linked computer
 * wait       how a delegated task is doing, and its answer once done
 */
import { createInterface } from 'node:readline';
import { ControlClient, waitSeconds } from '../control-client.ts';
import { isRecord, parseJson } from '../util/guards.ts';

/** The MCP versions this server speaks, newest first. */
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

/** The version to answer `initialize` with: the client's when we speak it, else our newest. */
export function protocolVersion(asked: unknown): string {
  return typeof asked === 'string' && PROTOCOLS.includes(asked) ? asked : (PROTOCOLS[0] ?? '2025-06-18');
}

const TOOLS = [
  {
    name: 'computers',
    description:
      'List the computers you can hand work to with `delegate`: this one ("here") and the computers linked to it in wandr, and whether each is connected.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'delegate',
    description:
      'Start another coding agent on a task, on this computer or on a linked one, in a chat of its own that the user can watch and answer. ' +
      'It returns at once with the chat id: call `wait` with it to get the answer. Use it to work in parallel, or to run work where the code, ' +
      'the hardware or the tools are (another computer). Give the task everything it needs: the other agent does not see this conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'What the other agent should do, in full.' },
        computer: {
          type: 'string',
          description: 'Where: "here" (default), or the id or name of a linked computer (see `computers`).',
        },
        folder: {
          type: 'string',
          description:
            "The folder it works in, on that computer. Default: this chat's folder here, the home folder elsewhere.",
        },
        agent: {
          type: 'string',
          description: 'Which agent (e.g. "claude", "codex"). Default: the same as yours.',
        },
      },
      required: ['task'],
      additionalProperties: false,
    },
  },
  {
    name: 'wait',
    description:
      'How a delegated task is doing: "running", "needs-you" (it waits for the user to approve or answer something in its chat), ' +
      '"offline" (its computer is not connected now), "done" with its answer, or "failed". ' +
      'Waits up to `seconds` (at most 90) for it to finish; call again while it is not done.',
    inputSchema: {
      type: 'object',
      properties: {
        chat: { type: 'string', description: 'The chat id `delegate` returned.' },
        seconds: { type: 'number', description: 'How long to wait for it to finish (0 to 90, default 60).' },
      },
      required: ['chat'],
      additionalProperties: false,
    },
  },
];

type Json = Record<string, unknown>;

const text = (t: string, isError = false): Json => ({
  content: [{ type: 'text', text: t }],
  ...(isError ? { isError: true } : {}),
});

async function callTool(home: string, chat: string, name: string, args: Json): Promise<Json> {
  const client = await ControlClient.connect(home);
  if (client === undefined) return text('wandr is not running on this computer.', true);
  try {
    if (name === 'computers') {
      const list = await client.agentMachines();
      return text(
        list
          .map(
            (m) =>
              `${m.here ? 'here' : m.id}: ${m.name}${m.here ? ' (this computer)' : ''}${m.online ? '' : ' (not connected)'}`,
          )
          .join('\n'),
      );
    }
    if (name === 'delegate') {
      const task = typeof args['task'] === 'string' ? args['task'] : '';
      const r = await client.delegate({
        from: chat,
        task,
        ...(typeof args['computer'] === 'string' ? { machine: args['computer'] } : {}),
        ...(typeof args['folder'] === 'string' ? { cwd: args['folder'] } : {}),
        ...(typeof args['agent'] === 'string' ? { agent: args['agent'] } : {}),
      });
      return text(`Started: chat ${r.chat}. Call \`wait\` with chat "${r.chat}" for its answer.`);
    }
    if (name === 'wait') {
      const id = typeof args['chat'] === 'string' ? args['chat'] : '';
      const r = await client.waitDelegated(id, waitSeconds(args['seconds']));
      if (r.state === 'done') return text(`done\n\n${r.answer ?? ''}`.trim());
      if (r.state === 'failed') return text(`failed: ${r.error ?? 'it did not finish'}`, true);
      if (r.state === 'needs-you')
        return text(
          'needs-you: it waits for the user to approve or answer something in its chat. Call wait again later, or tell the user.',
        );
      if (r.state === 'offline')
        return text(
          'offline: its computer is not connected now, so how it is doing is not known. Call wait again later, or tell the user.',
        );
      return text('running: not finished yet. Call wait again.');
    }
    return text(`No tool "${name}".`, true);
  } catch (err) {
    return text(err instanceof Error ? err.message : String(err), true);
  }
}

function out(msg: Json): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
}

/** Serves MCP on stdin/stdout until stdin closes. */
export async function runMcp(home: string, chat: string): Promise<number> {
  // Each tool call answers when it is done: a long `wait` holds up nothing else.
  const answer = async (id: unknown, name: string, args: Json): Promise<void> => {
    out({ id, result: await callTool(home, chat, name, args) });
  };
  const rl = createInterface({ input: process.stdin });
  for await (const line of rl) {
    const msg = parseJson(line);
    if (!isRecord(msg) || typeof msg['method'] !== 'string') continue;
    const id = msg['id'];
    const params = isRecord(msg['params']) ? msg['params'] : {};
    // Notifications (no id) need no answer.
    if (id === undefined) continue;
    switch (msg['method']) {
      case 'initialize':
        out({
          id,
          result: {
            protocolVersion: protocolVersion(params['protocolVersion']),
            capabilities: { tools: {} },
            serverInfo: { name: 'wandr', version: '1' },
          },
        });
        break;
      case 'ping':
        out({ id, result: {} });
        break;
      case 'tools/list':
        out({ id, result: { tools: TOOLS } });
        break;
      case 'tools/call': {
        const name = typeof params['name'] === 'string' ? params['name'] : '';
        const args = isRecord(params['arguments']) ? params['arguments'] : {};
        void answer(id, name, args);
        break;
      }
      default:
        out({ id, error: { code: -32601, message: `Method not found: ${msg['method']}` } });
    }
  }
  return 0;
}
