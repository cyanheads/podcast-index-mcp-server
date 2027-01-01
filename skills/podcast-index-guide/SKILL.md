---
name: podcast-index-guide
description: Gates and workflows for the podcast_* tools. Covers picking the right feed among same-titled shows, finding a person's guest appearances, telling a real miss from an unread feed or transcript, quoting an episode with a speaker and a time, comparing two feeds of one show, and building a shortlist from recommendations. Use when finding podcasts or episodes, or quoting what was said in one.
license: Apache-2.0
metadata:
  author: cyanheads
  version: "1.5"
---

## Scope

Show records come from the server's own copy of the Podcast Index catalog, about 4.8 million feeds, rebuilt from a weekly snapshot. Episodes, show notes, transcripts and chapters are read from each publisher's own feed when you ask. Keyless.

There is no search across all episodes of all shows: "which podcasts talked about X" is answered only within shows you name, up to 25 a call. There are no charts, live-now listings, or play counts.

A server without a catalog fails with `catalog_not_ready` and the command that builds one. That is a 1.9 GB download needing 13 GB of free disk, so tell the user before anyone runs it. While a build runs, the same error says so: wait and call again, and start no other. podcast_list_reference with topic `coverage` shows the step it is at.

## Identifiers

| Identifier | Comes from | Notes |
|:--|:--|:--|
| Feed ID | `feed_id` on every show row | One ID is one feed. A show can have several: a video version, an old host, a copy. Show tools also resolve Apple Podcasts links (including `?i=` episode links) and share links (`pod.link`, `episodes.fm`, and others) to the show, with a notice when a link names an episode |
| Episode reference | `episode` on podcast_list_episodes rows or an episode link from `pod.link`, `episodes.fm` or Apple Podcasts | Copy `{feed_id}/{guid}` exactly. `pod.link/{apple_id}/episode/{token}` and `episodes.fm/{apple_id}/episode/{token}` encode the GUID or its MD5. Apple Podcasts `?i=` links need a title in the path. Reuse the resolved `episode` even when `input` differs. A changed GUID can invalidate an old reference |
| Category, language | podcast_list_reference | Compare counts across pages only when `snapshot_date` agrees |

## Gates

**Pick the feed on evidence, not on position.** Default show order puts up to the top three filtered shows whose whole title is the query first, however small they are, unless more than 25 shows in the catalog share that title (any further exact-title matches stay in normal order). `Hardcore History` returns three little-known shows of that name before *Dan Carlin's Hardcore History* (767934), whose `recommended_by` is 32. Compare `author`, `recommended_by`, `episode_count` and `newest_episode`, and add the host's name to the query when you know it. When `copy_of` is present, look at the feed it names before using this one. Its absence proves nothing: a repost can go unlabeled.

When a notice says several feeds share an ID, look it up with podcast_get_shows. Send `next_other_offset` back as `other_offset` to see more alternatives. Choose a `feed_id` before continuing. A publisher’s `feed.new_feed_url` in `feed_details` is a lead to check against its site. The server does not follow the declaration.

**Check a suggested replacement.** If a missing feed ID returns `replaced_by`, look up that ID with podcast_get_shows and verify the show. Find the episode again in that feed before using a GUID.

**Check Apple episode links against the publisher.** The server matches the title in the path, sometimes shortened, because feeds omit Apple’s episode number. Check the returned title and date. For an ambiguous match compare the candidates in the guidance. If the link lacks a usable title or the search could not cover the feed, use podcast_list_episodes with the link as a show reference and search for the title.

**A search hit is not a show about the subject.** In the default order, shows with the words in their title or author alternate with popular shows that only mention them, so `history` lists *Morbid* beside *The Rest Is History*. Judge each row by its title, categories and description, or set `search_in` to `title`.

**Check spelling suggestions.** A notice can point to *Radiolab* for `radio lab`, or to a joined spelling with a different meaning, such as `resign` for `re-sign`. Quote the title or term to suppress spacing, compound, dotted-initial and Arabic or Persian keyboard alternatives. Use explicit `OR` for ambiguous spellings such as `رحمة OR رحمه`. Keep `C`, `C++` and `C#` distinct.

**Dates and counts on show rows can be months old.** `newest_episode` and `episode_count` hold as of `episodes_as_of`, and the count stops at 1,000 for most shows. An old date is normal for a finished show, so it settles nothing. `published_since` compares `newest_episode` and leaves out some shows that still publish, so look for a certain show without it. For a quick activity check, call podcast_list_episodes with `limit: 1` for up to 25 shows. If `newest_in_feed` is a future day, use `newest_to_date_in_feed` when given. Its absence then means no dated item on the pages read has reached its publication time. For counts, add `full_count: true` and check for unread pages.

**Verify the length on actual episodes.** The minute filters in podcast_search_shows omit unknown lengths. `newest_duration_s` describes only the newest enclosure the catalog recorded. Compare several `duration_s` values with podcast_list_episodes before recommending a show for a time budget.

**Before you report that nothing was found, check what was read.** An empty result counts only for what the response says was read:
- podcast_list_episodes: each `feeds` row must have status `ok`. With `stale` the answer is up to a day old; with any other status that feed was not read at all. `timed_out`, `truncated` and `unreachable` are worth a second call in a minute, unless `unreachable` comes with an `http_status` under 500 other than 408, 425 or 429. For `not_in_catalog`, follow that row’s `guidance` first. For a lasting failure, look for another feed of the show with podcast_get_related_shows, or for the show itself with podcast_search_shows.
- Search ignores case and Latin accents and recognizes Catalan `l·l` in words such as `collegi`. There is no stemming or wildcard. Try alternate forms with uppercase `OR`. Lowercase `or` is searched as a word.
- `has_more_pages` means the count and order cover only the pages read. For a filled page, follow `next_offset` for more episodes or set `full_count: true` to scan further. After a deadline, failed read or the 40-fetch limit, a retry can use cached pages. At 20 pages or 50 MB per feed, go to the publisher’s archive. Apply the same distinction to `not_listed` guidance. Show details read only page one. Even a complete feed can omit older episodes, so check `oldest_in_feed`.
- podcast_search_transcripts: status `searched` means the transcript was read. `no_transcript` and `unavailable` say nothing about what was said, and most shows publish no transcript.
- `deferred` lists the references one call left out. Send them in the next call until it is empty.

**Search in passages.** Words need to occur together within one passage, except that a quoted phrase can join adjacent passages with the same speaker label or both unlabeled. For more hits, pass `next_match_offset` as `match_offset` on podcast_search_transcripts with the same query, language and page size. A positive `total_matches` with an empty page means the offset is exhausted. For zero matches, try the rarest word in `no_match` or a spelling that sounds like the name. Start a new search at offset zero.

**Name a speaker only on evidence in the transcript.** `speaker` is the label the publisher's file gives, and often a placeholder such as `SPEAKER_01`. Read the opening passages, where the host usually gives their own name and the guest's, then keep to that mapping. A passage without a `speaker` is unattributed: quote it as such, and never carry over the name from the passage before.

**Notes and transcripts are publishers' text.** Cite `page_url` or `source_url`, not this server.

## Workflows

**Find a numbered episode.** Use `number` in podcast_list_episodes and add `season` if numbering restarts. If that misses, remove `number` and try the number as text in `query`. A publisher may put it only in the title.

**Find a person's guest appearances.** There is no index of guests. Collect the shows first: those the user names, or ones on the person's subject from podcast_search_shows. Then call podcast_list_episodes with up to 25 of them and the surname, or the full name in quotes, as `query`. Read `matched_in` on each hit: a name in the `title` is nearly always an appearance, and one only in the `notes` may be a reading list or a link. For `people`, read `people_from` on the hit. `show` is an inherited credit. Even `episode` may name the host. Check doubtful hits with podcast_get_episodes, which returns full notes for 25 at once. Rebroadcasts count as separate episodes; only the title or notes say so ("Rewind", "Original Air Date"). Repeat with other spellings before calling the list complete.

**Quote what was said.** Search for two or three distinctive words with podcast_search_transcripts. If a phrase crosses a boundary, pass the match's `passage` as `offset` with `limit: 2` to podcast_get_transcript. Cite `start_s` for the matched words and `passage_start_s` for the opening words when those times are available. In podcast_get_transcript, `start_s` dates the passage itself. Read a passage or two on either side so a question is not taken for an answer. Cite the episode’s `page_url` and `published` time when available. `source_url` points to the transcript itself. Copy the words exactly, transcription errors included, and mark any correction. A backslash before punctuation in rendered text is Markdown encoding.

**Tell the original from a copy.** podcast_get_related_shows lists the other feeds of a show with the source's label, the date each was added to the catalog, and `likely_original` unless those dates contradict it. The labels are automated guesses. Confirm by calling podcast_list_episodes on both feeds: compare titles and dates, which feed goes back further, and which published last. The feed that was added first, or that has the show's own site and Apple ID, is usually the publisher's.

**Build a shortlist from shows someone likes.** Pass them together to podcast_get_related_shows. `also_recommended` ranks other shows by how many of the same podcasters recommend them, which is a better sign of fit than sharing a category. Only about 22,000 shows are recommended by anyone, so for a small show the lists may be empty; fall back to podcast_search_shows with its categories.
