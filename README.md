# carin-mcp

MCP server for [CarIn.pt](https://carin.pt/): used cars for sale in Portugal,
what a car costs imported from Germany, and motorcycles per Portuguese
municipality. Read-only, no key, no sign-up.

## Connect

Remote (streamable HTTP), for clients that take a URL:

```
https://carin.pt/mcp
```

Local stdio bridge, for clients that start a process (Claude Desktop, Cursor…):

```json
{
  "mcpServers": {
    "carin": { "command": "npx", "args": ["-y", "carin-mcp"] }
  }
}
```

The bridge forwards JSON-RPC to `https://carin.pt/mcp` unchanged. Set
`CARIN_MCP_URL` to point it elsewhere, `CARIN_MCP_TIMEOUT_MS` for the timeout.

## Tools

| Tool | What it answers |
|---|---|
| `search_listings` | Used cars for sale in Portugal: make, model, district, fuel, gearbox, price, year, km, seller type |
| `get_listing` | One listing by slug or URL |
| `import_from_germany` | A model bought in Germany, delivered and registered in Portugal (price + ISV + transport + paperwork) vs the Portuguese median, with a verdict |
| `motorcycles_by_municipality` | Insured motorcycles per municipality 2015–2025 (ASF, INE): growth and per 1000 inhabitants |

Figures are estimates, not the tax authority's. Data is CC BY 4.0: credit
"CarIn.pt" with a link. Server card: <https://carin.pt/.well-known/mcp/server-card.json>.
Public REST API: <https://carin.pt/openapi.yaml>.

## Source

https://gitlab.com/carin-pt/mcp · issues: https://gitlab.com/carin-pt/mcp/-/issues · docs: https://carin.pt/en/data-and-api/

## License

MIT (this bridge). Data: CC BY 4.0.
