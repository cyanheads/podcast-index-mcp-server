<div align="center">
  <h1>@cyanheads/podcast-index-mcp-server</h1>
  <p><b>Find podcasts among the 4.8 million in Podcast Index, search a show's episodes by topic or guest, and read or search published transcripts via MCP. STDIO or Streamable HTTP.</b>
  <div>8 Tools</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.2.1-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/podcast-index-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/podcast-index-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/podcast-index-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/podcast-index-mcp-server/releases/latest/download/podcast-index-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22podcast-index-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fpodcast-index-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://podcast-index.caseyjhand.com/mcp](https://podcast-index.caseyjhand.com/mcp)

</div>

---

## Overview

4.8 million podcasts from the open [Podcast Index](https://podcastindex.org) catalog, searchable by topic, title, or host. Look for a guest across 25 shows at once, or find the minute something was said in an episode with a transcript. No account or API key needed.

Running the server yourself starts with building its catalog, a 1.9 GB download that needs about 13 GB of free disk. The hosted server above is ready to use.

### Tools

| Tool | Description |
|:---|:---|
| `podcast_search_shows` | Find shows by words in the title, author, or description, filtered by category, language, date, episode count, or newest episode length |
| `podcast_get_shows` | Look up a show from an Apple Podcasts link, feed URL, or ID, with hosts, funding links, and trailers from its feed on request |
| `podcast_get_related_shows` | Find shows recommended by the same podcasters, and other feeds of the same show |
| `podcast_list_episodes` | List the episodes of up to 25 shows, or search them by topic, guest, date, season, or episode number |
| `podcast_get_episodes` | Get show notes, credits, audio and transcript links, and chapters for up to 25 episodes |
| `podcast_search_transcripts` | Find where something was said in up to 25 episodes, with the speaker label and time |
| `podcast_get_transcript` | Read one episode's transcript, from the start or from any second |
| `podcast_list_reference` | List categories, languages, and accepted identifiers, and show the catalog's date and build state |

Ships the [`podcast-index-guide`](./skills/podcast-index-guide/SKILL.md) agent skill (`skill://podcast-index-guide/SKILL.md`): picking the right feed, finding guest appearances, and quoting with a speaker and a time.

## Capability reference

`podcast_search_shows`, `podcast_list_episodes`, and `podcast_search_transcripts` share one `query` syntax:

- Every word must match. `"a phrase"` matches in order, and `-word` excludes
- `OR` (uppercase) joins the two terms beside it, as in `beekeeping OR "urban farming"`. Parentheses do not group
- There is no stemming or wildcard matching. `beekeeper` does not find `beekeepers`. Case and Latin accents are ignored, and `intelligencia` also finds the Catalan `intel·ligència`
- `C`, `C++`, and `C#` are distinct. Unquoted terms also match Arabic and Persian keyboard variants and joined spellings such as `ecommerce` for `e-commerce`. Titles and names support `spiderman` for *Spider-Man* and `phd` for *Ph.D.*. Quote a term to skip these alternatives
- For a show title, plain words can also find different spacing, such as `radio lab` for *Radiolab*. Check the suggestions in the notice or quote the title to omit them

A missing feed ID can return a suggested `replaced_by` ID in any lookup, including an episode reference. Check the suggested show and list its episodes again. The server never follows a suggestion automatically, and episode GUIDs can change.

The three tools that take episodes accept `{feed_id}/{guid}`, `pod.link` and `episodes.fm` episode links, and Apple Podcasts `?i=` links with an episode title in the path. The server checks that title across the feed’s pages because feeds lack Apple’s episode numbers. If the title is missing, ambiguous, or the read was incomplete, follow the guidance to find the episode with `podcast_list_episodes`.

### `podcast_search_shows` <sub>tool</sub>

- `query` is optional and covers title, author, and description; `search_in` limits it to `title` or `author`. Without it, the filters alone browse the catalog
- Filters: `categories`, `exclude_categories`, `languages`, `published_since`, `added_since`, `min_episodes`, `min_minutes`, `max_minutes`, `exclude_explicit`
- `sort` is `best` (default), `newest_episode`, `recently_added`, or `most_recommended`. The catalog has no charts or play counts
- 25 shows per page, up to 750, with an exact `total`. When time permits, `no_match` counts each word alone and each filter removed. The `search_in` count widens both required and excluded terms to all fields
- `newest_episode` can be months old (`episodes_as_of` dates it), so `published_since` misses some shows that still publish. `episode_count` stops at 1,000 for most shows. Above that threshold, try `min_episodes: 1000` and check `episodes_in_feed` with `podcast_list_episodes` and `full_count: true`
- `min_minutes` and `max_minutes` are inclusive and accept nonnegative numbers. They compare the catalog’s newest enclosure length (`newest_duration_s` in seconds), excluding unknown lengths. Show lookup, alternative feeds and related shows also report this length. A reversed range gives `invalid_length`. Check individual episodes with `podcast_list_episodes` because the newest entry can be stale or atypical
- Dates use UTC unless a timestamp includes an offset. `published_since`, `added_since` and episode `since` round fractional seconds up. Episode `until` rounds down. The server checks the range before rounding
- English-language beekeeping shows with at least 100 episodes and a new one since October 2026: `{ "query": "beekeeping", "languages": ["en"], "min_episodes": 100, "published_since": "2026-10" }`

---

### `podcast_get_shows` <sub>tool</sub>

- `shows` takes feed IDs, podcast GUIDs, feed URLs, Apple Podcasts IDs or links, podcastindex.org links, and share links that hold the Apple ID, such as `pod.link/1402749634`. The first 100 are looked up and the rest returned in `deferred`. Feed URLs match equivalent UTF-8 percent escapes in paths and queries
- The catalog has no Spotify, YouTube, or Amazon Music IDs: find those shows by title with `podcast_search_shows`
- Each result has `found`, `matched_by`, and the catalog record, with `copy_of` when the feed is probably a re-host of another show and `other_matches` when several feeds share the identifier
- A shared identifier returns up to 25 alternatives. Pass `next_other_offset` as `other_offset` to continue without changing the chosen feed. Other tools tell you when a reference could name several feeds
- `feed_details: true` also reads the first 10 shows' feeds (page 1 only on paged feeds, with `has_more_pages: true` when more pages are linked) for credited people, funding links, medium, license, location, trailers, and the live episode count and newest date. The rest are listed in `feed_details_deferred`
- `feed.description` gives the channel’s Markdown description when different from the catalog’s. For `feed.show_type: "serial"`, try `order: "oldest"` in `podcast_list_episodes`. The publisher’s `ai_content` flag reports use of AI-generated content in production separately for the channel and each episode. An absent declaration means unknown
- `feed.new_feed_url` is a different address the publisher declares in `itunes:new-feed-url`. The server neither checks that address nor changes the catalog URL

---

### `podcast_get_related_shows` <sub>tool</sub>

- Up to 25 shows per call, in the forms `podcast_get_shows` takes. 10 shows per list, up to 250; one `offset` pages every list
- `also_recommended` ranks shows by how many of the podcasters who recommend yours also recommend them. Only about 22,000 shows are recommended by anyone, so empty lists are common
- Each input lists its `recommending_shows`, `recommended_shows`, and `other_feeds`
- `other_feeds` carry Podcast Index's automated `label` (`copy`, `host_migration`, `same_owner_mirror`, `duplicate_listing`, `unclear`), its `confidence`, and the `likely_original` unless the catalog's dates contradict it
- Shows recommended alongside *Lex Fridman Podcast*: `{ "shows": ["https://podcasts.apple.com/podcast/id1434243584"] }`

---

### `podcast_list_episodes` <sub>tool</sub>

- Up to 25 shows per call, merged by date (`order` is `newest` by default, or `oldest`); 25 episodes per page, up to 1,250
- `query` searches titles, show notes, and credited people in the shows you name, never the whole index. Narrow with `since`, `until`, `season`, `number`, `type` (`full`, `trailer`, `bonus`), and `has_transcript`. Use `number` for the publisher’s episode number (including zero and decimals), and `query` for a number written only in the title
- Each row has the `episode` value the other three episode tools take and, with a `query`, `matched_in` and an `excerpt`
- For a `people` hit, `people_from` distinguishes an episode credit (`episode`) from a regular credit inherited from the show (`show`). Neither establishes a guest appearance
- `feeds` gives each show's episode and transcript counts and a `status`: `ok`, `stale` for a copy up to a day old, or the reason the feed was not read, such as `unreachable`. For `not_in_catalog`, read the row’s `guidance` to distinguish an invalid reference from a lookup miss
- Newest-first calls without `until` usually stop when each feed supplies `offset + limit` matches. Counts and order cover the pages read. A later page can contain newer episodes. Set `full_count: true` for a full walk within the limits, as with `order: "oldest"` or `until`
- `has_more_pages: true` means some pages remain unread. Retry after a deadline, a failed read or the 40-fetch budget. At 20 pages or 50 MB per feed, check the publisher’s archive instead
- When `newest_in_feed` falls after today in UTC, `newest_to_date_in_feed` gives the latest date reached by the time of the call, if any, on the pages read. This also applies to `podcast_get_shows` feed details
- Where Cory Doctorow is a guest or gets a mention on *Tech Won't Save Us* and *Offline with Jon Favreau* since 2020: `{ "shows": ["669959", "5049631"], "query": "\"cory doctorow\"", "since": "2020" }`

---

### `podcast_get_episodes` <sub>tool</sub>

- Up to 25 episode references per call. Set `include_chapters: true` to read chapter lists
- Returns the full show notes as Markdown, credited people, audio URL, transcript links, soundbites, location, and license. `people_from` says whether the credits are the episode's own or the show's. An episode subtitle supplies notes only when other notes are missing or empty and it adds to the title
- An episode that cannot be returned has `found: false`, `guidance`, and a `miss`: `not_listed`, `not_in_catalog`, `feed_unavailable`, or `invalid_reference`
- A notice identifies returned episodes dated after the current UTC day. A future date alone says nothing about audio availability

---

### `podcast_search_transcripts` <sub>tool</sub>

- Runs `query` against up to 25 episodes, with an optional `language`. Returns 5 matching passages per episode, up to 20 with `matches_per_episode`; `total_matches` counts them all
- Pass `next_match_offset` as `match_offset` with the same query, language and page size. This skips matches per episode. An empty page with a positive `total_matches` means you reached the end
- About 5% of episodes in the index have a transcript. `podcast_list_episodes` with `has_transcript: true` lists a show's
- Words normally match within one passage. A quoted phrase can join two adjacent passages with the same speaker label or both unlabeled. The match gives the first `passage`. Read two passages from that `offset` with `podcast_get_transcript` to check the quote. Cite `start_s` for the matched words and `passage_start_s` for the opening words when timed
- `status` is `searched`, `no_transcript`, `unavailable`, or a `miss` value from `podcast_get_episodes`. Only `searched` means the words were looked for; with no match, `no_match` counts each word on its own
- How the International Maritime Organization's October 2025 vote on shipping emissions ended: `{ "episodes": ["7116756/Buzzsprout-18085699"], "query": "vote adjourn OR adjourned OR adjournment" }`

---

### `podcast_get_transcript` <sub>tool</sub>

- One `episode` per call, 40 passages per page, up to 1,000. Start at a second with `from_s` or at a passage with `offset`, and choose a `language`
- In both transcript tools, omit `language` or leave it blank to let the server choose. A nonblank filter needs a letter or digit, as in `en` or `en-GB`
- Passages carry times and speaker labels where available. Labels may be numbers. Both transcript tools return the episode’s `published` time and `page_url` when the feed supplies them. `source_url` identifies the transcript file
- `found: false` with `guidance` when the feed links no transcript or does not list the episode. Linked files that cannot be read fail with `transcript_unavailable`

---

### `podcast_list_reference` <sub>tool</sub>

- `topic` is `categories` or `languages` (filter values with show counts, 100 per page, up to 1,000), `identifiers` (the accepted forms of a show or episode reference), or `coverage`
- Category and language pages include the `snapshot_date` of their counts, even past the last row
- `coverage` reports the snapshot date, show count, build state, and what the server has no data for. It and `identifiers` answer before the catalog is built

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

Podcast-specific:

- Show search uses a local SQLite index built from the weekly Podcast Index snapshot, recommendations, lookalike feeds, and [retired feed IDs](https://public.podcastindex.org/podcastindex_dead_feeds.csv). The Podcast Index API is never called
- Episodes, show notes, chapters, and transcripts come from each publisher's own feed when you ask. Copies are held in memory for a short time and never written to disk
- Default show order leads with up to three exact titles when at most 25 shows share the title, then up to three matches with different spacing. It favors literal spellings and alternates title or author hits with description-only hits, ordered within each group by popularity tier and recommendations
- Reads WebVTT, SubRip, JSON, HTML, and plain-text transcripts, including SBV captions and ordered inline `[H:MM:SS]` marks in text and unmarked HTML, and tries the next linked file when one fails
- No tool fetches a URL you pass. Feeds, transcripts, and chapters are read only from addresses in the catalog or a publisher's feed, and private network addresses are refused

Agent-friendly output:

- Partial results: a feed or episode that cannot be read gets its own `status` or `miss` while the rest are answered. A call fails with `feed_unavailable` only when no feed could be read
- Batches: inputs past a per-call limit come back in `deferred`, ready to send again
- Provenance: `snapshot_date` dates catalog records, `read_at` dates a feed, and `feed_url`, `page_url`, and `source_url` name what to cite

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http podcast-index-mcp-server https://podcast-index.caseyjhand.com/mcp
```

Or run it locally with Node.js 24 or later.

**1. Build the catalog** before the first search:

```sh
npx -y @cyanheads/podcast-index-mcp-server mirror init
```

This downloads 1.9 GB, needs about 13 GB of free disk while it runs, and leaves a database of about 4.8 GB, depending on the snapshot and index size. The build after the download takes 7 to 30 minutes, depending mostly on the disk. If the download is interrupted, run the command again to resume it.

**2. Add the server to Claude Code:**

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

The install buttons at the top do not build the catalog. If you connect first, tools that need it fail with `catalog_not_ready` and the command to run. The server picks the catalog up when the build finishes, without a restart.

A new snapshot appears each weekend: see [Keeping the catalog current](#keeping-the-catalog-current). For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

Every setting is optional, and a blank value reads as unset.

| Variable | Description | Default |
|:---|:---|:---|
| `PODCAST_INDEX_DATA_DIR` | Directory for the catalog and its builds. The `mirror` commands and the server must use the same one. | `$XDG_DATA_HOME/podcast-index-mcp-server`, or `~/.local/share/podcast-index-mcp-server` when `XDG_DATA_HOME` is unset, empty, or relative |
| `PODCAST_INDEX_REFRESH_CRON` | Cron schedule for rebuilding the catalog, such as `0 6 * * 0`. Also builds it at startup when there is none to read. Unset, the server never downloads it. | none |
| `PODCAST_INDEX_CLAMP_LIMITS` | `true` lowers a page size above a tool's cap to the cap and says so; `false` rejects it. | `true` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_HOST` | HTTP server host. | `127.0.0.1` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto`. | `stateless` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.). | `info` |
| `LOGS_DIR` | Directory for log files. A relative path resolves against the application root, which for an installed server is the server package's own directory. | `<app-root>/logs` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for every server setting and the common framework overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Keeping the catalog current

Podcast Index publishes a new snapshot each weekend. To follow it, run `mirror refresh` from a scheduler, or set `PODCAST_INDEX_REFRESH_CRON` on a server that stays up.

- A refresh builds the new database beside the one in use, so searches keep working. The data directory grows to about 18 GB meanwhile
- Each new snapshot is another 1.9 GB download. Nothing is downloaded when both the snapshot and catalog schema are current
- This server reads catalog schema 4. Run `mirror init` again for an older store. With `PODCAST_INDEX_REFRESH_CRON` set, startup begins the rebuild automatically. Catalog queries return `catalog_not_ready` until a compatible store is available

| Command | Does |
|:---|:---|
| `mirror init` | Builds the catalog, or stops early when a compatible store already holds the newest snapshot |
| `mirror refresh` | The same, under the name to use in a scheduler |
| `mirror verify` | Prints the snapshot date, show count, and file, and checks the database for damage. Exits 1 when the catalog is missing, damaged, or built for another version |

Run each as `npx -y @cyanheads/podcast-index-mcp-server mirror <action>`. It prints the data directory first and exits 0 on success, 1 on failure or when a build is already running, and 2 on a usage error.

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install**:

  ```sh
  git clone https://github.com/cyanheads/podcast-index-mcp-server.git
  cd podcast-index-mcp-server && bun install
  cp .env.example .env   # optional: every setting has a default
  ```

- **Build and run the production version**:

  ```sh
  # One-time build
  bun run rebuild

  # One-time catalog build: a 1.9 GB download
  bun run mirror:init

  # Run the built server
  bun run start:http
  # or
  bun run start:stdio
  ```

- **Run checks and tests**:

  ```sh
  bun run devcheck  # Lints, formats, type-checks, and more
  bun run test      # Runs the test suite
  ```

### Docker

The image keeps the catalog in `/usr/src/app/.mirror`. Mount a volume there, start the server, then build the catalog inside it:

```sh
docker run -d --name podcast-index -p 127.0.0.1:3010:3010 -v podcast-index:/usr/src/app/.mirror ghcr.io/cyanheads/podcast-index-mcp-server:latest
docker exec podcast-index bun dist/index.js mirror init
```

The server is then at `http://localhost:3010/mcp`. It has no authentication unless you set `MCP_AUTH_MODE`, so the command publishes the port to this machine only.

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/podcast-index-mcp-server`. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "-v", "podcast-index:/usr/src/app/.mirror", "ghcr.io/cyanheads/podcast-index-mcp-server:latest"]`. To build locally, `docker build -t podcast-index-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point: registers the tools, starts the services, and runs the `mirror` commands. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `src/mcp-server/tools` | Tool definitions (`definitions/*.tool.ts`) and the inputs and renderings they share. |
| `src/services/catalog` | The local catalog: download and build, schema, and queries. |
| `src/services/feeds` | Feed, chapter, and transcript fetching, parsing, caching, and search. |
| `src/services/text` | Text folding, query syntax, and HTML-to-Markdown conversion. |
| `tests/` | Unit, integration, and fuzz tests. |
| `skills/` | The `podcast-index-guide` agent skill, served over MCP. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules, and [`docs/design.md`](./docs/design.md) for the design and its reasons. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for logging
- Register new tools in the `createApp()` array in `src/index.ts`
- Never call the Podcast Index API, and never add a tool that takes a URL to fetch
- Parse publishers' files defensively: read raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

This project is licensed under the Apache 2.0 License. See the [LICENSE](./LICENSE) file for details.

The license covers this server only. Catalog data comes from [Podcast Index](https://podcastindex.org), and show notes, chapters, and transcripts belong to their publishers.
