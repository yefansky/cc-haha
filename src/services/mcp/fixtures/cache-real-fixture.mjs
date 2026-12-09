import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
const server = new McpServer({ name: 'fixture', version: '1.0.0' })
server.registerTool('lookup', { description: 'A local fixture tool', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: 'fixture' }] }))
await server.connect(new StdioServerTransport())
