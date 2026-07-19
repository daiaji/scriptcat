# Local experiment: ScriptCat MCP Bridge on Firefox

> **Not upstream.** Branch `local/mcp-bridge` currently stacks:
>
> 1. `main` + PR [#1573](https://github.com/scriptscat/scriptcat/pull/1573) (MCP bridge)
> 2. PR [#1561](https://github.com/scriptscat/scriptcat/pull/1561) (Firefox MV3 runtime / sandbox / keep-alive)
> 3. Local: drop Firefox MCP hard-gate + native host Firefox support
>
> **Browser requirement:** Firefox **≥ 154.0a1** (Nightly). Dev Edition 152 is below the bar and may fail sandbox paths from #1561.

## Build

```bash
# Extension (developer / MCP on)
cd /home/daiaji/repo/scriptcat
SC_ENABLE_MCP=true pnpm run build
# load dist/ext via about:debugging → This Firefox → Load Temporary Add-on
# pick dist/ext/manifest.json

# Native host
cd packages/native-messaging-host
pnpm install && pnpm build
./installers/install.sh \
  --extension-id '{44ab8538-2642-46b0-8a57-3942dbc1a33b}' \
  --browser firefox
node dist/host.js --doctor
```

Gecko IDs injected by the build (same as `scripts/pack.js`):

| Build | gecko.id | strict_min_version |
|-------|----------|--------------------|
| beta / dev (`version` has `-`) | `{44ab8538-2642-46b0-8a57-3942dbc1a33b}` | `154.0a1` |
| stable | `{8e515334-52b5-4cc5-b4e8-675d50af677d}` | `154.0a1` |

Current package version is `1.5.0-beta` → use the beta id.

## In Firefox

1. `about:debugging#/runtime/this-firefox` → Load Temporary Add-on → `dist/ext/manifest.json`
2. Open ScriptCat options → **Tools → MCP 桥接**
3. Enable bridge → status should become **已连接** (if not, check Browser Console for native messaging errors)
4. Pair:

```bash
node packages/native-messaging-host/dist/shim.js --pair --name "OpenCode" \
  --scopes scripts:list,scripts:metadata:read,scripts:source:read,scripts:install:request,scripts:toggle:request
```

5. Approve the pairing dialog in ScriptCat (match 8-char code).

## OpenCode MCP

```json
{
  "mcp": {
    "scriptcat": {
      "type": "local",
      "command": [
        "node",
        "/home/daiaji/repo/scriptcat/packages/native-messaging-host/dist/shim.js"
      ],
      "enabled": true
    }
  }
}
```

Write tools additionally require **Allow write requests for this session** in Tools → MCP, and each install/toggle/delete needs a human approval popup.

## What we changed (gate removal + FF host)

| Area | Change |
|------|--------|
| SW init | Dropped `!isFirefox()` before `McpController` |
| Tools UI | MCP section visible whenever `EnableMCP` |
| `manifest-gen` / `install.sh` | `--browser firefox` → `~/.mozilla/native-messaging-hosts/` + `allowed_extensions` |
| Host origin check | Accepts Firefox gecko id in argv (not only `chrome-extension://…`) |
| `rspack` manifest | Injects `browser_specific_settings.gecko.id` when MCP is on |

## Smoke checklist

- [ ] Temporary add-on loads without errors
- [ ] Tools shows **MCP 桥接**
- [ ] Enable → status **已连接**
- [ ] `shim.js --pair` shows code; ScriptCat dialog matches; approve works
- [ ] OpenCode `list_scripts` returns data
- [ ] Optional: `request_script_install` + human approve

If connectNative fails: Browser Console + `node dist/host.js --doctor` + confirm manifest path and gecko id match.
