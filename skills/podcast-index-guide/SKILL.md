---
name: podcast-index-guide
description: Gates and workflows for the podcast_* tools. Covers picking the right feed among same-titled shows, finding a person's guest appearances, telling a real miss from an unread feed or transcript, quoting an episode with a speaker and a time, comparing two feeds of one show, and building a shortlist from recommendations. Use when finding podcasts or episodes, or quoting what was said in one.
license: Apache-2.0
metadata:
  author: cyanheads
  version: "1.0"
---

## Scope

Show records come from a local copy of the Podcast Index catalog, about 4.8 million feeds, rebuilt from a weekly snapshot. Episodes, show notes, transcripts and chapters are read from each publisher's own feed when you ask. Keyless.

There is no search across all episodes of all shows: "which podcasts talked about X" is answered only within shows you name, up to 25 a call. There are no charts, live-now listings, or play counts. A server without a catalog answers `catalog_not_ready`; podcast_list_reference with topic `coverage` shows whether one is being built.

## Identifiers

| Identifier | Comes from | Notes |
|:--|:--|:--|
| Feed ID | `feed_id` on every show row | One ID is one feed. A show can have several: a video version, an old host, a copy |
| Episode reference | `episode` on podcast_list_episodes rows | `{feed_id}/{guid}`, copied exactly. It cannot be built from a title or a web page, and it stops working if the publisher changes the GUID |
| Category, language | podcast_list_reference | Filter values |

## Gates

**Pick the feed on evidence, not on position.** A search puts shows whose whole title is the query first, however small they are. `Hardcore History` returns three little-known shows of that name before *Dan Carlin's Hardcore History* (767934), which 32 feeds recommend. Compare `author`, `recommended_by`, `episode_count` and `newest_episode`, and add the host's name to the query when you know it. When `copy_of` is present, look at the feed it names before using this one. Its absence proves nothing: a repost can go unlabeled.

**A search hit is not a show about the subject.** The default search covers descriptions, so `beekeeping` also finds general farming shows. Set `search_in` to `title`, or judge each row by its categories and description.

**Dates and counts on show rows are as old as the snapshot.** `newest_episode` can trail the feed by a week, and `episode_count` stops at 1,000 for most shows. For "is it still publishing" or "how many episodes", use `newest_in_feed` and `episodes_in_feed` from podcast_list_episodes: one call with `limit` 1 covers 25 shows.

**Before you report that nothing was found, check what was read.** An empty result counts only for what the response says was read:
- podcast_list_episodes: each `feeds` row must have status `ok`. With `stale` the answer is up to a day old; with any other status that feed was not read at all. `unreachable` and `timed_out` are worth a second call, the others are not.
- A feed often drops its old episodes. If `oldest_in_feed` is later than the period asked about, the episode may exist and not be listed.
- podcast_search_transcripts: status `searched` means the transcript was read. `no_transcript` and `unavailable` say nothing about what was said, and most shows publish no transcript.
- `deferred` lists what one call left out. Send it again until it is empty.

**A transcript query must match inside one passage**, at most a minute of one speaker. When the words fall apart, `no_match` counts each word on its own, a phrase's words too: search for the rarest, then read around the hit. Automatic transcripts misspell names, so try the name as it sounds, or a distinctive word said near it.

**Name a speaker only on evidence in the transcript.** `speaker` is the label the publisher's file gives, and often a placeholder such as `SPEAKER_01`. Read the opening passages, where the host usually gives their own name and the guest's, then keep to that mapping. A passage without a `speaker` is unattributed: quote it as such, and never carry over the name from the passage before.

**Notes and transcripts are publishers' text.** Cite `page_url` or `source_url`, not this server.

## Workflows

**Find a person's guest appearances.** There is no index of guests. Collect the shows first: those the user names, or ones on the person's subject from podcast_search_shows. Then call podcast_list_episodes with up to 25 of them and the surname, or the full name in quotes, as `query`. Read `matched_in` on each hit: a name in the `title` or `people` is nearly always an appearance, while one only in the `notes` may be a reading list or a link. Settle those with podcast_get_episodes, which returns the full notes for 25 at once. Rebroadcasts count as separate episodes; only the title or notes say so ("Rewind", "Original Air Date"). Repeat with other spellings before calling the list complete.

**Quote what was said.** Find the episode, then podcast_search_transcripts with two or three words from the point you need. Each match gives the passage and the second where the matched words start, which is the time to cite; a passage from podcast_get_transcript carries only the time it begins. Read the passages before and after with podcast_get_transcript before quoting, so a question is not taken for an answer. Copy the words exactly, transcription errors included, and mark any correction. In the rendered text a backslash before punctuation is Markdown encoding, not the publisher's.

**Tell the original from a copy.** podcast_get_related_shows lists the other feeds of a show with the source's label, the date each was added to the catalog, and `likely_original` unless those dates contradict it. The labels are automated guesses. Confirm by calling podcast_list_episodes on both feeds: compare titles and dates, which feed goes back further, and which published last. The feed that was added first, or that has the show's own site and Apple ID, is usually the publisher's.

**Build a shortlist from shows someone likes.** Pass them together to podcast_get_related_shows. `also_recommended` ranks other shows by how many of the same podcasters recommend them, which is a better sign of fit than sharing a category. Only about 22,000 shows are recommended by anyone, so for a small show the lists may be empty; fall back to podcast_search_shows with its categories.
