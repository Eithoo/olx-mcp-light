# Agent & Automated Setup Guide: `olx-mcp-light`

> **Note for AI Agents & Automated Runners** (Cursor, Devin, Claude Code, Antigravity, Windsurf, Open-WebUI):  
> This file is a machine-optimized execution spec. Follow the sequential checklist below to verify the runtime environment, build the bundle, validate the MCP stdio handshake, and inject configuration into target MCP client configuration files.

---

## 📋 Pre-Flight System Checks

Execute the following commands to ensure system requirements are satisfied:

```bash
# 1. Verify Node.js version is >= 24.0.0
node -v

# 2. Verify NPM is available
npm -v
```

> **Windows PowerShell Execution Policy Note**:  
> If PowerShell blocks `npm` with `PSSecurityException` ("running scripts is disabled on this system"), execute using `npm.cmd` instead (e.g. `npm.cmd install`, `npm.cmd run build`), or configure the current session:
> ```powershell
> Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned -Force
> ```

---

## ⚙️ Build & Verification Pipeline

Run the standard build pipeline from the project root (`olx-mcp-light`):

```bash
# Step 1: Install production and development dependencies
npm install

# Step 2: Compile TypeScript into self-contained ESM bundle (dist/index.js)
npm run build

# Step 3: Run full automated test suite (143 unit & integration tests)
npm test

# Step 4: Verify live smoke test with real network call (zero-browser)
npm run demo:scanner
```

### Verification Criteria:
* `dist/index.js` exists and is non-empty.
* `npm test` reports all 8 test files and 143 tests passing.
* `npm run demo:scanner` successfully outputs organic matches from `olx.pl` with < 1s latency.

---

## 🔌 Stdio Transport Handshake Smoke Test

To confirm that `dist/index.js` boots cleanly as an MCP server over standard I/O (stdio) without polluting stdout with console logs, run:

### Windows (PowerShell):
```powershell
'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test-agent","version":"1.0.0"}}}' | node dist/index.js
```

### macOS / Linux (Bash):
```bash
echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test-agent","version":"1.0.0"}}}' | node dist/index.js
```

**Expected JSON response on stdout**:
```json
{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{}},"serverInfo":{"name":"olx-mcp-light","version":"1.0.0"}}}
```

---

## 🤖 Automated Client Config Injection Recipes

When configuring `olx-mcp-light` for the user, determine the absolute path to `dist/index.js` and update or create the appropriate configuration JSON file.

### Absolute Path Resolution:
* **Windows**: `C:/Users/<Username>/.../olx-mcp-light/dist/index.js` *(Note: use forward slashes `/` inside JSON strings to avoid escape sequence errors)*.
* **macOS / Linux**: `/home/<username>/.../olx-mcp-light/dist/index.js`.

### Target Config File Locations:

| Client | Platform | Target File Path |
| :--- | :--- | :--- |
| **Claude Desktop** | macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| **Claude Desktop** | Windows | `%APPDATA%\Claude\claude_desktop_config.json` |
| **Claude Desktop** | Linux | `~/.config/Claude/claude_desktop_config.json` |
| **Cursor** | All | `~/.cursor/mcp.json` or through Cursor Settings → Features → MCP |
| **Antigravity / Gemini** | Windows | `~/.gemini/config/mcp_config.json` |
| **Antigravity / Gemini** | macOS/Linux | `~/.gemini/config/mcp_config.json` |

### JSON Server Definition to Merge:

#### Option 1: NPX (Recommended — Zero Path Setup)
```json
{
  "mcpServers": {
    "olx-mcp-light": {
      "command": "npx",
      "args": ["-y", "olx-mcp-light"],
      "env": {
        "OLX_TOOL_MODE": "full",
        "OLX_LOG_LEVEL": "info"
      }
    }
  }
}
```

#### Option 2: Local Build (`dist/index.js`) — Recommended for Private Repo Development
```json
{
  "mcpServers": {
    "olx-mcp-light": {
      "command": "node",
      "args": ["<ABSOLUTE_PATH_TO_PROJECT>/dist/index.js"],
      "env": {
        "OLX_TOOL_MODE": "full",
        "OLX_LOG_LEVEL": "info"
      }
    }
  }
}
```

#### Option 3: Direct from GitHub Repo (Public Repo / Experimental)
```json
{
  "mcpServers": {
    "olx-mcp-light": {
      "command": "npx",
      "args": ["-y", "github:Eithoo/olx-mcp-light"],
      "env": {
        "OLX_TOOL_MODE": "full",
        "OLX_LOG_LEVEL": "info"
      }
    }
  }
}
```
*(Note: Requires the repository to be public. NPM will auto-clone and run the `prepare` build lifecycle).*

*(Note: Set `"OLX_TOOL_MODE": "basic"` if the user only needs `search_listings_basic` and `get_listing_details` with a minimal ~614-token base schema in eager clients or ~15 tokens in lazy clients).*

> **Merge Strategy for Agents**:  
> If the file already exists, parse the existing JSON, merge the `olx-mcp-light` block under `mcpServers`, and save back with 2-space indentation. If the file does not exist, create parent directories and write the file.

---

## 🐳 Docker Deployment Recipe (Containerized Agent Execution)

If the target host prefers containerized execution:

```bash
# 1. Build the lightweight image (< 60MB pull / Alpine 3.20)
docker build -t olx-mcp-light .

# 2. Test interactive run with volume-mounted token persistence
docker run -i --rm -v ~/.olx:/home/node/.olx olx-mcp-light
```

### Docker MCP Configuration Block:

```json
{
  "mcpServers": {
    "olx-mcp-light": {
      "command": "docker",
      "args": [
        "run",
        "-i",
        "--rm",
        "-v",
        "<USER_HOME_DIR>/.olx:/home/node/.olx",
        "olx-mcp-light"
      ]
    }
  }
}
```

---

## 🩺 Decision Tree & Automated Troubleshooting

| Issue Encountered | Root Cause | Agent Remediation Step |
| :--- | :--- | :--- |
| `SyntaxError: Unexpected token 'export'` | Node.js version is < 24 | Prompt user to upgrade Node.js to >= 24.0.0. |
| `PSSecurityException: npm.ps1 cannot be loaded` | PowerShell Restricted Policy | Use `npm.cmd <script>` instead of `npm <script>`. |
| MCP Client fails to connect | Invalid JSON path escaping | Ensure Windows path separators use `/` instead of unescaped `\`. |
| Stdout contains non-JSON text | A console.log polluted stdout | Ensure all logging imports use `src/utils/logger.ts` which outputs strictly to `stderr`. |
| `HTTP 403 Forbidden` on Asian domains | CloudFront / Akamai Geo-Fence | Pass `OLX_PROXY_URL=http://user:pass@proxy-host:port` in `env`. |
