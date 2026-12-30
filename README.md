# Ollama for Claude Code, local only

A fork of [ollama/ollama-claude-code](https://github.com/ollama/ollama-claude-code) that only uses Ollama models running on this computer. It works in the terminal and Claude Desktop.

## What this fork blocks

| Blocked | How |
| --- | --- |
| Cloud models | Refuses names tagged `cloud` in any spelling, and local aliases that Ollama reports as remote. The check runs before any chat content is sent. |
| Remote servers | Accepts only `localhost`, `127.x.x.x` and `[::1]`, and does not follow redirects with chat content. |
| Default cloud models | Starts Off. You choose a local model before turning it on. |
| WebSearch by Ollama models | Refused, because Ollama runs searches in its cloud. |
| WebFetch in Full mode | Refused, because Ollama fetches pages from its cloud. |
| The public model list | The picker reads only the local server. `OLLAMA_API_KEY` is never read. |

Chats and subagents on Claude still go to Anthropic as usual.

### What it cannot block

A plugin is not a security boundary. It cannot stop someone from installing the original plugin, using `ollama launch claude` or `ollama run` with a cloud model, or forwarding a localhost port to another machine. To enforce the policy:

1. Set `OLLAMA_NO_CLOUD=1` for the Ollama server. It then refuses cloud models, web search and web fetch itself.
2. Allow only this fork in [managed settings](#managed-installations).
3. Block `ollama.com` on the network, if you do not need it to download models.

To check the server, run `curl http://127.0.0.1:11434/api/status` and look for `"disabled":true`.

## Install

You need Claude Code v2.1.337 or later, a Claude account, and Ollama running on this computer. Remove the original plugin first.

```sh
claude plugin uninstall ollama@ollama --keep-data
claude plugin marketplace add AdelinaLuna/ollama-claude-code
claude plugin install ollama@ollama-local
```

## Usage

Run `/ollama model MODEL` to start using that model in **Full** mode. To browse your local models, run `/ollama model` or click the model name in the Ollama bar or terminal welcome header. Desktop lists up to 64 models; use `/ollama model MODEL` for any others.

Choosing a model in the picker also turns on **Full** for the chat and its subagents. To keep Claude in the main chat, switch to `/ollama subagent`.

Switch modes in the Ollama bar or with a command.

| Mode | Command | Chat | Subagents |
| --- | --- | --- | --- |
| **Subagents** | `/ollama subagent` | Claude | Ollama |
| **Full** | `/ollama full` | Ollama | Ollama |
| **Off** (default) | `/ollama off` | Claude | Claude |

Both modes use the model you choose. In **Subagents**, WebFetch runs through Claude as usual.

In the terminal, type to filter models and versions, use ↑ and ↓ to move, and press Enter to select or Esc to cancel. Open settings with `/ollama` or **…** in the bar.

Each chat remembers its mode, model, effort and Ollama address from the first turn. Changing the mode, model or effort also sets the defaults for new chats. Changing **Advanced → Ollama address** affects only the current chat. New chats use the address saved by earlier versions, then `OLLAMA_HOST`, then localhost. If that address is not on this computer, requests to Ollama are refused until you change it.

## Uninstall

```sh
claude plugin uninstall ollama@ollama-local --keep-data
```

This keeps your saved settings.

<a name="managed-installations"></a>

<details>
<summary>Managed installations</summary>

If your organization uses `cc-plugin-sec-default`, ask an administrator to [approve Ollama in managed settings](https://code.claude.com/docs/en/plugins/mods/admin#install-your-organizations-mods-and-set-the-order). Merge these entries with existing settings and preserve plugin order.

```json
{
  "extraKnownMarketplaces": {
    "ollama-local": {
      "source": { "source": "github", "repo": "AdelinaLuna/ollama-claude-code" }
    }
  },
  "enabledPlugins": { "ollama@ollama-local": true },
  "appendPlugins": ["ollama@ollama-local"]
}
```

If you use `strictKnownMarketplaces`, also add the following entry to the [marketplace allowlist](https://code.claude.com/docs/en/plugins/org#allowlist-with-strictknownmarketplaces).

```json
{ "source": "github", "repo": "AdelinaLuna/ollama-claude-code" }
```

</details>

<details>
<summary>Development</summary>

Use Node.js 22.18 or later and a Claude Code CLI that supports `claude plugin test`.

```sh
npm ci
npm test
npm run validate
```

To debug a failed request, run `claude --debug-file ./ollama-debug.log` and search for `Ollama failure:`. Check the log for sensitive data before sharing it.

</details>
