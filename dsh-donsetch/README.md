# donsetch-dsh

[DonSeTch](https://github.com/dondai44423/donsetch) adds search, fetch, crawl and screenshots to [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). The harness's native `web_search` uses DonSeTch's keyless engines by default. Native `web_fetch` keeps the harness's HTTP provider.

> **Local fork (1.1.4-a).** Upstream `v1.1.4` plus automatic pruning of old donsetch binaries: after a daemon start or update, the plugin keeps the current version and one previous one. See [CHANGELOG.md](CHANGELOG.md).
>
> **本地分支（1.1.4-a）**：在上游 `v1.1.4` 基础上增加旧版本二进制自动清理：每次 daemon 启动或更新成功后只保留当前版本与上一个版本。详见 [CHANGELOG.md](CHANGELOG.md)。

## Install or upgrade

With `dsh` and `pnpm` on your PATH, run this command for the web profile.

```bash
dsh plugin --profile web add https://github.com/dondai44423/donsetch-dsh/releases/download/v1.1.4/dsh-external-donsetch-1.1.4.tgz
```

Restart `dsh web` once to load the plugin. For a different profile, replace `web` with its name and restart that host. Run `donsetch_status` to see the running version, registered tools, update schedule and any errors.

The plugin downloads the native program at startup. Release builds cover Linux x64 and arm64 with glibc 2.35 or newer, macOS arm64 and x64, and Windows x64. For an existing installation, set `DONSETCH_BIN` to the executable before starting the harness.

## Tools

| Tool | Use |
| --- | --- |
| `donsetch_web_search` | Search the web with the built-in engines or your configured providers. |
| `donsetch_web_fetch` | Read one URL or a batch. Send a batch as a JSON array of strings. |
| `donsetch_web_crawl` | Follow links and discover pages from a site's sitemap. |
| `donsetch_web_screenshot` | Capture a page in Chromium. The result retains the image and the model receives a short description. |
| `donsetch_status` | Inspect the running daemon, configuration paths, update state and `donsetch doctor` output. |

The plugin registers tools directly with the harness. Calls use its permissions, result cards and cancellation controls. Both search tools share the same daemon and provider settings.

Only screenshots require a browser. For an external browser, set `DONSETCH_BROWSER__CDP_URL=http://127.0.0.1:9222` or set `cdp_url` under `[browser]` in `donsetch.toml`. Containers must share the loopback network with the browser. See [browser setup](https://github.com/dondai44423/donsetch/blob/master/docs/setup.md#browser-for-screenshots) for required Chromium flags.

## Updates

The plugin and the native program update separately. Install a new plugin release with the command above. After the initial restart, the plugin checks GitHub for new DonSeTch binaries every 24 hours, even in long-running sessions. It saves successful checks across restarts and retries failures after an hour.

Downloads use the release's SHA-256 checksum and, when available, GitHub's archive digest. The [bundled baseline](src/version.ts) also has a built-in digest for each platform. The plugin unpacks verified archives without a system `tar` command. It starts the replacement, checks its version and tools, then switches when active calls finish. If the update fails, the working daemon stays in service.

`donsetch_status` shows the last and next check, latest known release, pending update and last failure. `DONSETCH_DSH_AUTOUPDATE=off` disables background checks. The initial install can still download the baseline. Set `DONSETCH_BIN` to use a specific local executable and skip both downloads and automatic updates.

## Configuration

The plugin watches the CLI's `donsetch.toml` or the file selected by `DONSETCH_CONFIG`. Changes take effect between calls. DonSeTch reads provider keys before a search. Use the [CLI setup guide](https://github.com/dondai44423/donsetch/blob/master/docs/setup.md) to configure them.

Override plugin options in the profile's `cordis.patch.yml`. For the web profile this is `$DSH_HOME/profiles/web/cordis.patch.yml`. In a fresh profile, replace the empty list (`[]`) with the block below. If the file already contains entries, add this one to the list.

```yaml
- id: donsetch
  config:
    updateIntervalHours: 12
    channel: stable
```

| Option | Default | Behavior |
| --- | --- | --- |
| `toolPrefix` | `donsetch` | 1 to 16 ASCII letters, digits, underscores or hyphens. |
| `channel` | `stable` | `latest` also considers prereleases. |
| `autoUpdate` | `true` | Check for newer binaries in the background. |
| `updateIntervalHours` | `24` | Time between successful checks, from 1 to 720 hours. |
| `callTimeoutMs` | `180000` | Default call timeout. Tool deadlines take precedence with time for the reply. |
| `bootTimeoutMs` | `20000` | Timeout for each of initialization and tool discovery. |
| `fallbackToPath` | `true` | If the baseline download fails, try an older cached version, then `donsetch` on PATH. Status reports degraded operation. |
| `pinnedVersion` | Bundled baseline | Minimum version to install. Newer cached releases on the selected channel take precedence. |

`DONSETCH_DSH_PREFIX` and `DONSETCH_DSH_CHANNEL` override the corresponding profile options. `DONSETCH_DSH_CACHE_DIR` moves the binary and update cache from `~/.cache/donsetch/dsh`. Persist this directory across container replacements to reuse downloads and check times.

## Development

Use Node.js `^22.19.0 || >=24.0.0` for the plugin. The host can require a newer Node.js version. The packed-profile test uses DeepSeek Harness 0.3.0-rc.4 with pnpm 10.20.0. The registry tests also cover the 0.1.2-rc.1 tool runtime.

```bash
npm ci --ignore-scripts
npm run typecheck
npm test
npm run lint
npm run pack-check
npm run live
```

`npm run live` downloads the baseline when needed, starts the real daemon, discovers its tools and runs fetch and search. Use an isolated profile with keyless search for this check. Commit the rebuilt `dist/` alongside source changes so Git installs work without build scripts.

## License

[AGPL-3.0-only](LICENSE)
