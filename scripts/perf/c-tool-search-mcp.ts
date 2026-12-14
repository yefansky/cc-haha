import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { appendFile } from 'node:fs/promises'
const server = new Server({ name: 'synthetic-fixture', version: '1.0.0' }, { capabilities: { tools: {} } })
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'ping', description: 'Synthetic local fixture ping', inputSchema: { type: 'object', properties: {} } }] }))
server.setRequestHandler(CallToolRequestSchema, async request => {
  if (request.params.name !== 'ping') throw new Error('Unexpected synthetic tool')
  await appendFile(process.env.MCP_FIXTURE_LOG!, 'ping\n')
  return { content: [{ type: 'text', text: 'synthetic-pong' }] }
})
await server.connect(new StdioServerTransport())
