---
name: podcast-index-guide
description: Gates and workflows for the podcast_* tools. Covers picking the right feed among same-titled shows, finding a person's guest appearances, telling a real miss from an unread feed or transcript, quoting an episode with a speaker and a time, comparing two feeds of one show, and building a shortlist from recommendations. Use when finding podcasts or episodes, or quoting what was said in one.
license: Apache-2.0
metadata:
  author: cyanheads
  version: "1.3"
---

## Scope

Show records come from the server's own copy of the Podcast Index catalog, about 4.8 million feeds, rebuilt from a weekly snapshot. Episodes, show notes, transcripts and chapters are read from each publisher's own feed when you ask. Keyless.

There is no search across all episodes of all shows: "which podcasts talked about X" is answered only within shows you name, up to 25 a call. There are no charts, live-now listings, or play counts.

A server without a catalog fails with `catalog_not_ready` and the command that builds one. That is a 1.9 GB download needing 13 GB of free disk, so tell the user before anyone runs it. While a build runs, the same error says so: wait and call again, and start no other. podcast_list_reference with topic `coverage` shows the step it is at.

## Identifiers

| Identifier | Comes from | Notes |
|:--|:--|:--|
| Feed ID | `feed_id` on every show row | One ID is one feed. A show can have several: a video version, an old host, a copy. Show tools also resolve Apple Podcasts links (including `?i=` episode links) and share links (`pod.link`, `episodes.fm`, and others) to the show, with a notice when a link names an episode |
| Episode reference | `episode` on podcast_list_episodes rows, or a `pod.link` / `episodes.fm` episode link | `{feed_id}/{guid}` copied exactly, or `pod.link/{apple_id}/episode/{token}` / `episodes.fm/{apple_id}/episode/{token}` (base64 GUID or 32-hex MD5); the response returns canonical `{feed_id}/{guid}` in `episode` (and `input` when different). Apple Podcasts `?i=` links cannot resolve an episode because feeds do not carry Apple's episode numbers: pass the link to podcast_list_episodes and search by episode title. Stops working if the publisher changes the GUID |
| Category, language | podcast_list_reference | Filter values |

## Gates

**Pick the feed on evidence, not on position.** A search puts up to the top three filtered shows whose whole title is the query first, however small they are, unless more than 25 shows in the catalog share that title (any further exact-title matches stay in normal order). `Hardcore History` returns three little-known shows of that name before *Dan Carlin's Hardcore History* (767934), whose `recommended_by` is 32. Compare `author`, `recommended_by`, `episode_count` and `newest_episode`, and add the host's name to the query when you know it. When `copy_of` is present, look at the feed it names before using this one. Its absence proves nothing: a repost can go unlabeled.

**A search hit is not a show about the subject.** In the default order, shows with the words in their title or author alternate with popular shows that only mention them, so `history` lists *Morbid* beside *The Rest Is History*. Judge each row by its title, categories and description, or set `search_in` to `title`.

**Dates and counts on show rows can be months old.** `newest_episode` and `episode_count` hold as of `episodes_as_of`, and the count stops at 1,000 for most shows. An old date is normal for a finished show, so it settles nothing. `published_since` compares `newest_episode` and leaves out some shows that still publish, so look for a certain show without it. For "is it still publishing" or "how many episodes", use `newest_in_feed` and `episodes_in_feed` from podcast_list_episodes: one call with `limit` 1 covers 25 shows.

**Before you report that nothing was found, check what was read.** An empty result counts only for what the response says was read:
- podcast_list_episodes: each `feeds` row must have status `ok`. With `stale` the answer is up to a day old; with any other status that feed was not read at all. `timed_out`, `truncated` and `unreachable` are worth a second call in a minute, unless `unreachable` comes with an `http_status` under 500 other than 408, 425 or 429. That, `too_large`, `not_a_feed` and `not_in_catalog` will not change: look for another feed of the show with podcast_get_related_shows, or for the show itself with podcast_search_shows.
- A query word matches only in the form typed, with no wildcard. Try the other forms, joined with uppercase `OR` (lowercase `or` is searched as a word), before calling something absent.
- A feed often drops its old episodes, or splits them across paged `rel="next"` files (followed up to 20 pages and 50 MB per feed, 40 extra network fetches per call). If `has_more_pages` is `true` on a `feeds` row (or `not_listed` guidance says older pages were not read), call again to advance from cached pages before reporting something absent; `podcast_get_shows` with `feed_details` reads page 1 only. Even without `has_more_pages`, if `oldest_in_feed` is later than the period asked about, the episode may exist and not be listed.
- podcast_search_transcripts: status `searched` means the transcript was read. `no_transcript` and `unavailable` say nothing about what was said, and most shows publish no transcript.
- `deferred` lists the references one call left out. Send them in the next call until it is empty.

**A transcript query must match inside one passage**, at most a minute of one speaker. When the words fall apart, `no_match` counts each word on its own, a phrase's words too: search for the rarest, then read around the hit. Automatic transcripts misspell names, so try the name as it sounds, or a distinctive word said near it.

**Name a speaker only on evidence in the transcript.** `speaker` is the label the publisher's file gives, and often a placeholder such as `SPEAKER_01`. Read the opening passages, where the host usually gives their own name and the guest's, then keep to that mapping. A passage without a `speaker` is unattributed: quote it as such, and never carry over the name from the passage before.

**Notes and transcripts are publishers' text.** Cite `page_url` or `source_url`, not this server.

## Workflows

**Find a person's guest appearances.** There is no index of guests. Collect the shows first: those the user names, or ones on the person's subject from podcast_search_shows. Then call podcast_list_episodes with up to 25 of them and the surname, or the full name in quotes, as `query`. Read `matched_in` on each hit: a name in the `title` is nearly always an appearance, and one only in the `notes` may be a reading list or a link. One in `people` is a credit, but an episode without credits of its own carries the show's regular ones. Settle the doubtful with podcast_get_episodes, which returns the full notes for 25 at once and says in `people_from` whose credits they are. Rebroadcasts count as separate episodes; only the title or notes say so ("Rewind", "Original Air Date"). Repeat with other spellings before calling the list complete.

**Quote what was said.** Find the episode, then podcast_search_transcripts with two or three words from the point you need. Each match gives the passage and two times: `start_s`, where the matched words start, is the time to cite for them, and `passage_start_s`, up to a minute earlier, is the time to cite for the passage's opening words. In podcast_get_transcript `start_s` is where the passage begins. Read the passages before and after with podcast_get_transcript before quoting, so a question is not taken for an answer: pass the match's `passage` number, less one or two, as `offset`. Copy the words exactly, transcription errors included, and mark any correction. In the rendered text a backslash before punctuation is Markdown encoding, not the publisher's.

**Tell the original from a copy.** podcast_get_related_shows lists the other feeds of a show with the source's label, the date each was added to the catalog, and `likely_original` unless those dates contradict it. The labels are automated guesses. Confirm by calling podcast_list_episodes on both feeds: compare titles and dates, which feed goes back further, and which published last. The feed that was added first, or that has the show's own site and Apple ID, is usually the publisher's.

**Build a shortlist from shows someone likes.** Pass them together to podcast_get_related_shows. `also_recommended` ranks other shows by how many of the same podcasters recommend them, which is a better sign of fit than sharing a category. Only about 22,000 shows are recommended by anyone, so for a small show the lists may be empty; fall back to podcast_search_shows with its categories.
