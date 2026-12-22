<div align="center">
  <h1>@cyanheads/podcast-index-mcp-server</h1>
  <p><b>Search the 4.8-million-show Podcast Index catalog, list and search episodes, and read or search transcripts from each show's own feed via MCP. STDIO or Streamable HTTP.</b></p>
</div>

---

## Overview

[Podcast Index](https://podcastindex.org) publishes its whole catalog of podcasts every week. This server downloads that file, builds a searchable SQLite database from it, and finds shows in the local copy. Episodes, show notes, chapters, and transcripts are read live from each show's own RSS feed. It needs no account or API key, and it never calls the Podcast Index API.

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

A feed lists only what its publisher keeps in it, which can be just the recent episodes. The server keeps feeds and transcripts in memory for a short time and writes none of them to disk.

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

The two steps work in either order. Until the catalog exists, every lookup fails with the command to run, and the running server picks the catalog up when it is ready.

## Keeping the catalog current

A new snapshot appears each weekend. To follow it, run `mirror refresh` from a scheduler, or set `PODCAST_INDEX_REFRESH_CRON` on a server that stays up. A refresh builds a new database beside the one in use and switches over at the end, so searches keep working throughout. It needs 18 GB in total while it runs, and does nothing when the snapshot has not changed.

| Command | Does |
|:--------|:-----|
| `mirror init` | Builds the catalog, or stops early when it is already the newest snapshot |
| `mirror refresh` | The same, under the name to use in a scheduler |
| `mirror verify` | Prints the snapshot date, show count, and file, and checks the database for damage |

Each command prints the data directory first and exits 0 on success, 1 on failure or when a build is already running, and 2 on a usage error.

## Configuration

| Variable | Description | Default |
|:---------|:------------|:--------|
| `PODCAST_INDEX_DATA_DIR` | Directory for the catalog and its builds. The commands and the server must use the same one | `$XDG_DATA_HOME/podcast-index-mcp-server` (`~/.local/share` when `XDG_DATA_HOME` is unset, empty, or relative) |
| `PODCAST_INDEX_REFRESH_CRON` | Cron schedule for rebuilding the catalog in a child process, such as `0 6 * * 0`. Also builds it at startup when there is none | Unset: the server never downloads the catalog on its own |
| `PODCAST_INDEX_CLAMP_LIMITS` | `true` lowers a `limit` above a tool's cap to the cap and says so. `false` rejects it | `true` |
| `MCP_TRANSPORT_TYPE` | `stdio` or `http` | `stdio` |
| `MCP_HTTP_PORT` | Port for the HTTP server | `3010` |
| `MCP_AUTH_MODE` | `none`, `jwt`, or `oauth` | `none` |
| `MCP_LOG_LEVEL` | Log level | `info` |
| `MCP_USAGE_REPORTING` | `true` sends a daily summary of tool-call counts, failure types, and latency. Never arguments or results. Respects `DO_NOT_TRACK` | Unset (off) |

A blank value reads as unset. See [`.env.example`](.env.example) for the rest.

## Docker

The image serves HTTP on port 3010 and keeps the catalog in `/usr/src/app/.mirror`. Mount a volume there:

```sh
docker build -t podcast-index-mcp-server .
docker run -d --name podcast-index -p 3010:3010 -v podcast-index:/usr/src/app/.mirror podcast-index-mcp-server
docker exec podcast-index bun dist/index.js mirror init
```

## Development

```sh
git clone https://github.com/cyanheads/podcast-index-mcp-server.git
cd podcast-index-mcp-server && bun install
bun run rebuild
bun run mirror:init
bun run start:stdio
```

`bun run devcheck` lints, formats, and typechecks. `bun run test` runs the tests. [`CLAUDE.md`](./CLAUDE.md) holds the structure and the rules, and [`docs/design.md`](./docs/design.md) the reasoning.

## Data

Catalog data comes from [Podcast Index](https://podcastindex.org). Titles, descriptions, episodes, show notes, chapters, and transcripts belong to their publishers. Results carry the feed, page, or transcript URL to cite.

## License

Apache-2.0. See [LICENSE](./LICENSE).
