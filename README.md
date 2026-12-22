<div align="center">
  <h1>@cyanheads/podcast-index-mcp-server</h1>
  <p><b>Search the 4.8-million-show Podcast Index catalog, list and search episodes, and read or search transcripts from each show's own feed via MCP. STDIO or Streamable HTTP.</b>
  <div>8 Tools</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.1.0-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/podcast-index-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.5.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/podcast-index-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/podcast-index-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.4.4-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/podcast-index-mcp-server/releases/latest/download/podcast-index-mcp-server.mcpb) [![Install in Cursor](https://img.shields.io/badge/Install_in-Cursor-000000?style=for-the-badge&logo=cursor&logoColor=white)](https://cursor.com/en/install-mcp?name=podcast-index-mcp-server&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBjeWFuaGVhZHMvcG9kY2FzdC1pbmRleC1tY3Atc2VydmVyIl19) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in VS Code and GitHub Copilot](https://img.shields.io/badge/Install_in-VS_Code_·_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22podcast-index-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fpodcast-index-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

---

## Overview

[Podcast Index](https://podcastindex.org) publishes its whole catalog of podcasts every week. This server downloads that file, builds a searchable SQLite database from it, and finds shows in the local copy. Episodes, show notes, chapters, and transcripts are read live from each show's own RSS feed. It needs no account or API key, and it never calls the Podcast Index API. It runs over stdio or as a local Streamable HTTP server.

### Tools

| Tool | Description |
|:-----|:------------|
| `podcast_search_shows` | Search shows by words in the title, author, and description, with category, language, date, and episode-count filters |
| `podcast_get_shows` | Look up shows by feed ID, podcast GUID, feed URL, Apple Podcasts ID or link, or podcastindex.org link, and optionally read hosts, funding links, and trailers from their feeds |
| `podcast_get_related_shows` | Find shows recommended by the same podcasters, and other feeds of the same show |
| `podcast_list_episodes` | List or search the episodes of up to 25 shows by words, date, season, type, or whether they have a transcript |
| `podcast_get_episodes` | Get full show notes, credits, audio, transcript links, and chapters for up to 25 episodes |
| `podcast_search_transcripts` | Find where something was said in up to 25 episodes, with the speaker label, time, and source file |
| `podcast_get_transcript` | Read one episode's transcript as timed passages, from the start or from any second |
| `podcast_list_reference` | List categories, languages, and accepted identifiers, and report the catalog's date and build state |

To quote what someone said on a show, find the show, list its episodes with `has_transcript`, and search their transcripts. Only episodes whose publisher provides a transcript can be searched, about 5% of the index.

There is no search across every episode of every show: "which podcasts talked about X" is answered only within the shows you name, up to 25 a call. There are no trending charts, live-now listings, or play counts.

A feed lists only what its publisher keeps in it, which can be just the recent episodes. The server keeps feeds and transcripts in memory for a short time and writes none of them to disk.

The published [podcast-index-guide](./skills/podcast-index-guide/SKILL.md) skill covers picking the right feed among same-titled shows, finding a person's guest appearances, telling a real miss from an unread feed or transcript, quoting with a speaker and a time, comparing two feeds of one show, and building a shortlist from recommendations. Plugin installs and the `.mcpb` bundle include it, and MCP clients that support skills can read it from the server.

---

## Capability reference

### `podcast_search_shows` <sub>tool</sub>

- Optional `query` over title, author and description, or one of the last two with `search_in`. Omit it to browse
- Filters: `categories`, `exclude_categories`, `languages`, `published_since`, `added_since`, `min_episodes`, `exclude_explicit`. `sort` is `best` (default), `newest_episode`, `recently_added`, or `most_recommended`
- 25 shows per page, up to 750, with `total`, `next_offset`, and `snapshot_date`. A search that matches nothing returns `no_match`: the count for each word alone, and the total with each filter dropped

---

### `podcast_get_shows` <sub>tool</sub>

- `shows` takes feed IDs, podcast GUIDs, feed URLs, Apple Podcasts IDs or links, and podcastindex.org links. The first 100 are looked up and the rest come back in `deferred`
- Each result says `found` and `matched_by`, with the catalog record, a `copy_of` label when the feed is probably a re-host, and up to 25 other feeds that share the ID
- `feed_details: true` also reads the feeds of the first 10 shows found, for credited people, funding links, medium, license, location, trailers, and the live episode count

---

### `podcast_get_related_shows` <sub>tool</sub>

- Takes up to 25 show references. 10 shows per list, up to 250, with one `offset` across all lists
- `also_recommended` ranks shows by how many of the inputs' recommenders also recommend them. Each input lists who recommends it, what it recommends, and its `other_feeds`
- `other_feeds` carry Podcast Index's automated `label` (`copy`, `host_migration`, `same_owner_mirror`, `duplicate_listing`, `unclear`), a `confidence`, and `likely_original` unless the catalog's dates contradict it
- Only about 22,000 shows are recommended by anyone, so empty lists are common

---

### `podcast_list_episodes` <sub>tool</sub>

- Up to 25 shows, merged by date. 25 episodes per page, up to 1,250
- Optional `query` over titles, show notes and credited people; `since`, `until`, `season`, `type` (`full`, `trailer`, `bonus`), `has_transcript`; `order` is `newest` or `oldest`
- Each row carries the `episode` value the three episode tools take, its transcript formats and languages, and, with a query, `matched_in` and an `excerpt`
- `feeds` reports each show's `status` (`ok`, `stale`, `not_in_catalog`, `unreachable`, `timed_out`, `too_large`, `truncated`, `not_a_feed`), episode counts, and newest and oldest dates. The call fails with `feed_unavailable` only when no feed could be read

---

### `podcast_get_episodes` <sub>tool</sub>

- Up to 25 `episode` values (`{feed_id}/{guid}`)
- Returns full show notes as Markdown, credited people, audio URL, transcript links, soundbites, location, and license
- `include_chapters: true` also reads chapter lists. A missed episode has `found: false`, a `miss` (`not_listed`, `not_in_catalog`, `feed_unavailable`, `invalid_reference`), and `guidance`

---

### `podcast_search_transcripts` <sub>tool</sub>

- Up to 25 episodes and a required `query`; optional `language`. 5 matching passages per episode, up to 20 (`matches_per_episode`)
- All words must fall within one passage, at most a minute of one speaker. Each match gives the text, start and end times, the speaker label when the file has one, and the `passage` number; `source_url` names the file
- `status` is `searched`, `no_transcript`, `unavailable`, or one of the `miss` values above. Only `searched` says anything about what was said; with no match, `no_match` counts each word on its own

---

### `podcast_get_transcript` <sub>tool</sub>

- One `episode`. 40 passages per page, up to 1,000; start anywhere with `from_s` or `offset`, and pick a `language`
- Returns timed passages with speaker labels, `total_passages`, `next_offset`, `available_languages`, `format`, and `source_url`
- `found: false` with `guidance` when there is no transcript to read or the episode is not listed. Files that are linked but cannot be read fail with `transcript_unavailable`

---

### `podcast_list_reference` <sub>tool</sub>

- `topic` is `categories`, `languages`, `identifiers`, or `coverage`
- Categories and languages come with show counts, 100 per page, up to 1,000
- `coverage` reports the snapshot date, show count, build state, and what cannot be answered. It and `identifiers` work before the catalog is built

---

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), structured logging with optional OpenTelemetry tracing.

Podcast-specific:

- Show search runs on a local SQLite full-text index. The default order puts an exact title first, then ranks by popularity tier and how many podcasters recommend the show
- The three searching tools share one query syntax: every word must match, `"a phrase"`, `-word`, and `OR` between two terms
- Transcripts in WebVTT, SubRip, JSON, HTML, and plain text; when one linked file fails, the next is tried
- Fetches only addresses found in the catalog or in a publisher's feed, and refuses private network addresses

Agent-friendly output:

- Per-item results: a feed or episode that cannot be read gets its own `status` or `miss` while the rest are answered
- A miss, an unread feed, and an empty result are reported differently
- Inputs past a tool's per-call limit come back in `deferred`, ready to send again
- Results carry `snapshot_date`, `page_url`, `feed_url`, or `source_url` for dating and citing them

---

## Getting started

Runs on Node.js 24 or later, or Bun 1.4.4 or later.

**1. Build the catalog.** This is a one-time step before the first search:

```sh
npx -y @cyanheads/podcast-index-mcp-server mirror init
```

It downloads 1.9 GB, needs 13 GB of free disk while it runs, and leaves a 4.8 GB database. After the download it works for 7 to 30 minutes, depending mostly on the disk. An interrupted download resumes when you run the command again.

**2. Add the server to your client:**

```sh
claude mcp add podcast-index-mcp-server -- npx -y @cyanheads/podcast-index-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "podcast-index-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/podcast-index-mcp-server"]
    }
  }
}
```

The two steps work in either order. Until the catalog exists, every lookup fails with the command to run, and the running server picks the catalog up when it is ready. The install buttons at the top do step 2 only.

For Docker or a source build, see [Running the server](#running-the-server).

---

## Keeping the catalog current

A new snapshot appears each weekend. To follow it, run `mirror refresh` from a scheduler, or set `PODCAST_INDEX_REFRESH_CRON` on a server that stays up. A refresh builds a new database beside the one in use and switches over at the end, so searches keep working throughout. It needs 18 GB in total while it runs, and does nothing when the snapshot has not changed.

| Command | Does |
|:--------|:-----|
| `mirror init` | Builds the catalog, or stops early when it is already the newest snapshot |
| `mirror refresh` | The same, under the name to use in a scheduler |
| `mirror verify` | Prints the snapshot date, show count, and file, and checks the database for damage |

Each command prints the data directory first and exits 0 on success, 1 on failure or when a build is already running, and 2 on a usage error.

---

## Configuration

| Variable | Description | Default |
|:---------|:------------|:--------|
| `PODCAST_INDEX_DATA_DIR` | Directory for the catalog and its builds. The commands and the server must use the same one | `$XDG_DATA_HOME/podcast-index-mcp-server` (`~/.local/share` when `XDG_DATA_HOME` is unset, empty, or relative) |
| `PODCAST_INDEX_REFRESH_CRON` | Cron schedule for rebuilding the catalog in a child process, such as `0 6 * * 0`. Also builds it at startup when there is none | Unset: the server never downloads the catalog on its own |
| `PODCAST_INDEX_CLAMP_LIMITS` | `true` lowers a `limit` above a tool's cap to the cap and says so. `false` rejects it | `true` |
| `MCP_TRANSPORT_TYPE` | `stdio` or `http` | `stdio` |
| `MCP_HTTP_HOST` | Host the HTTP server binds | `127.0.0.1` |
| `MCP_HTTP_PORT` | Port for the HTTP server | `3010` |
| `MCP_AUTH_MODE` | `none`, `jwt`, or `oauth` | `none` |
| `MCP_LOG_LEVEL` | Log level (RFC 5424) | `info` |
| `LOGS_DIR` | Directory for log files | `<app-root>/logs` |
| `OTEL_ENABLED` | Enable [OpenTelemetry instrumentation](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry) | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports) | Unset (off) |

A blank value reads as unset. See [`.env.example`](.env.example) for the rest.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

---

## Running the server

### Local development

Requires [Bun v1.4.4](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/podcast-index-mcp-server.git
  cd podcast-index-mcp-server && bun install
  ```

- **Build and run:**

  ```sh
  bun run rebuild
  bun run mirror:init    # build the catalog: a 1.9 GB download

  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions
  ```

### Docker

The image serves HTTP on port 3010 and keeps the catalog in `/usr/src/app/.mirror`. Mount a volume there, then build the catalog in it:

```sh
docker run -d --name podcast-index -p 127.0.0.1:3010:3010 -v podcast-index:/usr/src/app/.mirror ghcr.io/cyanheads/podcast-index-mcp-server:latest
docker exec podcast-index bun dist/index.js mirror init
```

The server is then at `http://localhost:3010/mcp`. It has no authentication unless you set `MCP_AUTH_MODE`, so the command publishes the port to this machine only. The image uses stateless session mode and logs to `/var/log/podcast-index-mcp-server`.

To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "-v", "podcast-index:/usr/src/app/.mirror", "ghcr.io/cyanheads/podcast-index-mcp-server:latest"]`.

To build the image from a clone instead, run `docker build -t podcast-index-mcp-server .` and use that name in place of the `ghcr.io` one. OpenTelemetry peer dependencies are installed by default; `--build-arg OTEL_ENABLED=false` leaves them out.

---

## Project structure

| Path | Purpose |
|:-----|:--------|
| `src/index.ts` | `createApp()` entry point: registers the tools, starts the services, and runs the `mirror` commands |
| `src/config/` | The `PODCAST_INDEX_*` variables |
| `src/mcp-server/tools/` | Tool definitions (`definitions/*.tool.ts`) and their shared inputs and renderings |
| `src/services/catalog/` | The catalog store: build, schema, and queries |
| `src/services/feeds/` | Feed, transcript, and chapter reading |
| `src/services/text/` | Text folding, query syntax, and publishers' HTML |
| `skills/podcast-index-guide/` | Published agent skill, also served over MCP |
| `tests/` | Unit, integration, and fuzz tests |

---

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) / [`AGENTS.md`](./AGENTS.md) for development guidelines and architectural rules, and [`docs/design.md`](./docs/design.md) for the design and its reasons. The short version:

- Handlers throw, framework catches: no `try/catch` in tool logic
- The Podcast Index API is never called, and no tool takes a URL to fetch
- Services return data and statuses; tools write the words
- `content[]` and `structuredContent` carry the same data

---

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

---

## Data

Catalog data comes from [Podcast Index](https://podcastindex.org). Titles, descriptions, episodes, show notes, chapters, and transcripts belong to their publishers. Results carry the feed, page, or transcript URL to cite.

---

## License

Apache-2.0. See [LICENSE](./LICENSE).
