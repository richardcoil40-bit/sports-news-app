# Data retention

What this app keeps, where, and for how long. Written so the answer to "how
long do you retain X" is something you can point to rather than reconstruct
from the code each time someone asks.

## Current state: five persisted stores, everything else in memory

The app persists five things: which teams you follow, whether you've
completed onboarding, which stories you've opened, which
refresh window it last pulled fresh news for, and — since 2026-08-25 — a
rolling per-team copy of your followed teams' recent articles, the one
store that isn't a single small value. Nothing else. No analytics SDK, no
user accounts, no usage or behavioral history. See "Persisted stores"
below for the detail, including why two of the small values are each a
single overwritten value rather than a log, and what bounds the article
store.

Every other cache in the codebase is in-memory only and exists for the
lifetime of the running app process. All but three are created through
`createEntityCache` in `lib/cache.ts` — one helper,
so what's cached and for how long is visible in one place rather than
hand-rolled per module. One exception is the league catalog, which isn't
keyed by anything: it's a single fetched list held in a module variable and
replaced at most once per launch, so there is no key to evict and nothing
for that helper to do. Another is `lib/diagnostics.ts` (below), whose three
logs aren't a resolved-value-per-key cache at all — they're bounded arrays
and a map, capped by splicing off the oldest entries rather than by LRU
eviction, since nothing about them is ever "refetched." The third is
`lib/game-markers.ts`, which holds no fetched data: one play id per game
screen you have left, so the next visit can say what happened since.

Two independent limits apply, and the distinction matters: **`ttlMs` bounds
staleness, `maxEntries` bounds size.** An expired entry keeps its payload
resident until something overwrites it — that residency is what `peek()`
serves stale reads from — so a TTL alone never reclaims a byte. Caches keyed
by something that grows with *use* rather than with the catalog (teams
visited, players opened, headlines seen) carry a `maxEntries` and evict
least-recently-used on insert.

| Cache | File | Key | `maxEntries` | TTL |
|---|---|---|---|---|
| National feed pool | `lib/source-catalog.ts` | League — one entry per league with a national pool (curated RSS feeds plus ESPN's league-wide news API, merged), 4 today (Big Ten, SEC, Big 12, NFL). A league with neither returns uncached and takes no slot | 50 | 3 minutes |
| Per-team news pool | `lib/team-news-pool.ts` | Sport + league path + team ID | 50 | 3 minutes |
| Team schedules (regular season and postseason) | `lib/schedule.ts` | Sport + league path + team ID | 100 | 3 minutes; not kept at all if the postseason half failed |
| Live scoreboards | `lib/scoreboard.ts` | League — one board per league you follow something in, fetched only while the home screen is open and a followed game is on or near. Keyed by league rather than sport path, since conferences of one sport have separate boards | 50 (headroom; the catalog is the real ceiling) | 30 seconds |
| Game summaries | `lib/game-summary.ts` | Sport + league path + event ID — one per game screen opened. Each entry is a whole game's drives and plays, so the cap is small | 20 | 15 seconds |
| Last-looked markers | `lib/game-markers.ts` | Sport + league path + event ID. Not a fetch cache: a single play id per game, overwritten each time you leave that game's screen and dropped when the game ends. Not persisted, so a cold launch mid-game shows the whole game instead | 20, oldest out | None (process lifetime) |
| Team list | `lib/teams.ts` | League — 3 entries today | None needed (see below) | 30 minutes |
| Rosters | `lib/roster.ts` | Sport + league path + team ID | 100 | None (process lifetime) |
| Stat leaders | `lib/team-leaders.ts` | Sport + league path + team ID + season. A failed fetch is not cached; a season with no games yet is, as empty | 100 | None (process lifetime) |
| Team colors | `lib/team-color.ts` | Sport + league path + team ID | 100 | None (process lifetime) |
| Player season stats | `lib/player-stats.ts` | Sport + league path + athlete ID + season — one per player screen opened | 500 | None (process lifetime) |
| Verdict classifications | `lib/verdicts.ts` | Headline title — one per unique headline seen; empty only if `EXPO_PUBLIC_VERDICT_URL` is cleared | 2000 | None (process lifetime) |
| League catalog | `lib/league-catalog.ts` | Not a keyed cache — a single list, fetched at most once per launch and held in a module variable. Bounded by the catalog itself, a few KB | n/a | None (process lifetime) |
| Diagnostics: verdict disagreements | `lib/diagnostics.ts` | Not keyed — a flat log, oldest entries spliced off once full | 200 | None (process lifetime) |
| Diagnostics: source-group yield | `lib/diagnostics.ts` | Not keyed — a flat log, oldest entries spliced off once full | 300 | None (process lifetime) |
| Diagnostics: nickname usefulness | `lib/diagnostics.ts` | Team + nickname — one entry per curated nickname that has ever rescued an article this session | Bounded by the curated nickname table itself, a few hundred entries at most | None (process lifetime) |
| Legible-colour memo | `lib/color.ts` | Team colour + the ground it was solved against. Holds no fetched data — only the hex string the OKLCH solve produced, so the same accent isn't re-solved for every row on a screen. Cleared wholesale on overflow rather than evicted | 512 | None (process lifetime) |

The three diagnostics rows exist for a dev-gated screen
(`src/app/settings/diagnostics.tsx`, reachable only when `__DEV__` is true)
that reads runtime signals the review gate (`docs/review/README.md`,
`team-review.ts`) can't see: a nickname the classifier disagrees with, a
source group whose filter has stopped filtering, and a nickname that's
never rescued anything. Same posture as everything else here — per-device,
in-memory, gone on force-quit — just collected unconditionally rather than
only when the screen is open, since it's cheap arithmetic on work the news
pool already does. The one part of it that isn't free — sampling a few
rejected articles for an extra classify call to catch false negatives — is
itself gated on `__DEV__` at its call site in `team-news-pool.ts`, since
that one *does* cost against the verdicts service's daily cap.

Force-quitting the app clears all of it. **The team list is the one cache
with no size bound, and deliberately: its key is a league, so the catalog
itself is the ceiling.** Every other key above is something the user reaches
for — a team visited, a player opened, a headline seen — which is exactly the
class that grows with a session rather than with the catalog. Those all carry
an explicit cap.

The caps used to be implicit, and that was fine while every one of them was
"the number of teams that exist" (66 across the Big Ten, SEC and NFL). Two
things broke that. Player season stats and verdict classifications never had
it in the first place: the first has a ceiling of every athlete across every
roster and the second has no natural ceiling at all, one entry per unique
headline the app has ever asked about. And the catalog is on its way from 3
leagues to roughly 45, which turns "capped by the number of teams that exist"
from a small number into a large one. An explicit `maxEntries` says what the
ceiling is instead of leaving it to be inferred from the league list.

Note the verdict cap is not the one that matters for cost. The cross-user
cache is the worker's KV store, keyed by a hash of the normalized title;
evicting locally only means re-asking the worker, which answers from KV
without spending a model call. That service is live as of 2026-08-20 — it is
deployed and the tracked `.env` points at it. Clear
`EXPO_PUBLIC_VERDICT_URL` and the local cache never gains an entry, since
`lib/verdicts.ts` then never makes the network call that would populate
it.

The auto-refresh for the morning/noon/night cycle (`lib/refresh-schedule.ts`)
doesn't change this: it just forces one of these same bounded caches to
re-fetch on a schedule. It persists a single value — which window it last
pulled for — and that is a marker, overwritten in place, not a history of
past pulls. See "Persisted stores" below.

Article content itself is never stored beyond what's needed to render a
list and link out: title, description, source, byline, publish date, image
URL, and the link to the original. No full article bodies are scraped or
retained — every article click hands off to the source's own site. That's
also the right posture for not overstepping a fair-use "excerpt and link"
model with publishers whose content is being aggregated.

No personal data is collected in the sense that matters here: there's no
login, no user profile, no tracking identifiers, no crash/analytics
reporting. None of the four persisted values ever leaves the device —
they're read by the app to decide what to fetch and what to show, and
that's all.
Network calls out are to ESPN's public endpoints, the RSS feeds listed in
`lib/community-sources.ts` and `lib/feeds.ts`, made directly from the
device the same way any RSS reader would, and — wherever
`EXPO_PUBLIC_VERDICT_URL` is configured, which as of 2026-08-20 is every
build from this repo — the verdicts service described below. Since
2026-08-22 there is one more, to the same Worker: a single
`GET /v1/leagues` per launch for the league catalog, wherever
`EXPO_PUBLIC_CATALOG_URL` is set. It sends no body and no query string, so
unlike the verdicts calls it carries nothing at all — see below.

Since 2026-09-22 the device also polls two more of ESPN's public endpoints
while a followed team is playing: the league **scoreboard** (one request per
league you follow something in, every 30 seconds, only while the app is in
the foreground and a followed game is in progress) and a game's **summary**
(every 20 seconds, only while that game's screen is open and focused). Both
are the same kind of anonymous public read as every other ESPN call here:
the query string is a conference id or an event id, never anything about
you. Nothing polls in the background — backgrounding the app stops both.

## What the verdicts service sees

This section exists because a claim in the previous version of this
document — "nothing is transmitted anywhere" — stopped being true the
moment `lib/verdicts.ts` and `worker/` shipped, and that claim needs to be
corrected in the same change that made it false, not after. See
`docs/deferred-work.md` for why this service exists.

**What actually crosses the wire:** headline titles, batched, sent to a
Cloudflare Worker the project operates, which forwards uncached titles to
Anthropic's API for classification. That's the complete list. No article
link, no source name, no team, no league, and no device or user identifier
of any kind goes with a title — `lib/verdicts.ts` builds the request body
from title text alone, and the worker's own request handling never reads
the parts of the app's request it isn't given (see `worker/README.md`'s
"What this service never sees").

**What that doesn't cover, and why it's still worth saying out loud:**
headlines are public news, already published by outlets with no expectation
of privacy in the text itself — this isn't personal data by any reasonable
definition. But **the request pattern is data**: which headlines a device
asks about, and when, is a reasonable proxy for which teams that device
follows, and the worker's request logs carry that pattern even though no
field in the request names a team or a user. That parenthetical used to
read "to whatever extent Cloudflare's platform logging captures them"; as
of 2026-08-23 the extent is known and written down two paragraphs below,
because a hedge is not a retention policy. The mitigating facts: the worker
is configured not to log request bodies (see `worker/src/index.ts`),
verdicts are cached by a hash of the title text so a repeat request for the
same headline doesn't even reach the model, and there is no user identifier
anywhere in the request to correlate a pattern back to a person. But "no
identifier" is not the same claim as "no transmission," and this file
exists to keep those two claims from getting conflated again.

**The catalog request is a different shape and worth separating:** the
`GET /v1/leagues` call added on 2026-08-22 goes to the same Worker but sends
no request body, no query string and no header the app invented — it is a
plain GET for a static public list. There is no pattern in it to reveal: one
request per launch, identical from every device, regardless of which teams
that device follows. What Cloudflare sees is what any web server sees of any
visitor (an IP and a timestamp), and nothing about it distinguishes one
user's app from another's. It is mentioned here rather than omitted because
the rule this file was rewritten to hold is that *any* new outbound call gets
documented in the change that adds it, not after.

**Retention on the worker side:** verdicts are cached in Cloudflare KV,
keyed by a SHA-256 hash of the normalized headline text, for
`VERDICT_TTL_DAYS` (90, set in `worker/wrangler.toml`) — a storage bound,
not a freshness one, since a verdict about a fixed piece of text never goes
stale. Nothing else about a request is persisted on the worker: no logs of
which title mapped to which app instance, no per-request history beyond
KV's own bounded write pattern.

**Platform logs are a second store, and now a deliberate one.** Workers
Logs is enabled in `worker/wrangler.toml` at `head_sampling_rate = 1`,
so Cloudflare records one event per invocation and keeps it for **3 days**
on the free plan. That retention is Cloudflare's and is not tunable from
here — the only knob this repo holds is the sampling rate, and turning the
whole thing off.

What an event carries is request *metadata*, not content: a timestamp, the
method, the request URL, the response status, the outcome, and CPU/wall
timings. **No request body is logged** — that was already true and is the
sentence that matters most now that the envelope around it is retained,
because the body is the only place headline text appears.

The Worker contributes nothing to this. `worker/src/index.ts` contains no
`console.log` at all, so every field above is Cloudflare's, generated from
the request rather than written by us. That makes the claim easier to keep
than it looks — there is no logging call anywhere to audit — but it also
moves the thing that could break it somewhere less obvious than a stray
log line.

**What could break it is a query string.** The logged URL is the whole
URL, not just the path, so anything a future endpoint accepts as a query
parameter is retained for three days in a way a request body never is.
Nothing does today: `/v1/classify` is a POST carrying its title in the
body, and `worker/README.md` pins `/v1/leagues` as a GET with no body and
no query. The metadata-only claim on this page rests on that staying true.
An endpoint reading `?title=` would move headline text out of the body and
into the log without touching a line of logging code — and this file would
be wrong without anyone having edited it.

The pattern caveat above applies here and is the honest cost of switching
this on: three days of per-request timestamps against `/v1/classify` is a
three-day window on when devices refreshed. It was switched on anyway, and
the trade is worth naming rather than burying — with two users and no way
to see a 500, the service was unobservable, and an outage nobody can
diagnose is its own kind of user harm. Sampling is the dial if that trade
ever stops being worth it.

`scripts/worker-logs.mjs` pulls a window into `.worker-logs/` (gitignored)
so it can be read here. **That local copy is the one piece of this whose
retention is ours**, and the rule for it is the same one
`.testflight-feedback/` follows: read it, act on it in a commit, delete
it. Don't start a tracked archive of log windows — three days is what the
platform keeps, and a repo that keeps more has quietly become a longer
retention policy than the one documented here.

**This section is no longer describing a hypothetical.** It originally
ended by saying the default is "nothing is transmitted," on the grounds
that `EXPO_PUBLIC_VERDICT_URL` is unset unless someone deliberately
configures it. That stopped being true when the Worker was deployed and
the URL was committed to the tracked `.env`: **every build from this repo
now sends headline text to the verdicts service.** Everything above
describes what the app actually does, not what it would do if someone
switched it on.

Note the shape of that mistake, because it is the same one this section
was written to correct the first time. The claim was accurate when
written and went false through a change somewhere else — a deploy and a
one-line `.env` edit, neither of which looks like it touches privacy
posture. The trigger to re-read this file is "the app started talking to
something new," and that trigger fires in commits that don't mention this
document.

The escape hatch is unchanged and still one line: clear
`EXPO_PUBLIC_VERDICT_URL` (in `.env`, or override it to empty in
`.env.local`) and `lib/verdicts.ts` makes no network call at all, exactly
as before the service existed. What changed is only which way the default
points.

## Why this is worth stating explicitly

This is the same question SOC 2 (CC6.5, secure disposal) and GDPR's
storage limitation principle are getting at: don't keep data longer than
you have a reason to, and be able to say why for whatever you do keep.
The honest answer used to be "we don't keep it past the running process";
since the article store (2026-08-25) it is "seven days of public feed
metadata for the teams you follow, capped, evictable, and clearable from
Settings" — still an answer this file can give in one sentence, which is
the property to preserve.

## The rule for whenever persistence gets added

The first time this app writes anything to disk — offline reading, a
bookmarks/saved-articles list, a "recently viewed" history, or true
background refresh (which would need to cache results somewhere to be
worth anything) — that feature needs an explicit retention rule alongside
it, decided at the same time as the feature, not bolted on later:

- **Cap by count or age.** e.g. "keep the last 200 articles" or "purge
  anything older than 30 days," not "keep everything forever."
- **Eviction policy.** LRU (least recently used) is usually the simplest
  correct default for a cache; FIFO by fetch date for anything meant to
  behave like a history.
- **State it in this file.** Add a row to a running list below — what's
  stored, where, the cap, and why that cap — so this document stays the
  actual source of truth instead of drifting from the code.

### Persisted stores

| What | Where | Cap | Why that cap |
|---|---|---|---|
| Followed teams (`nofrills.favoriteTeamIds`) | AsyncStorage, via `lib/storage.ts` | An array of short `"<leagueId>:<teamId>"` strings — bounded by the number of teams in the leagues the app ships, a few hundred bytes at most | No eviction policy needed: a user can only follow teams that exist, so this grows with the league catalog, never with use. Revisit if the catalog ever spans many sports |
| Onboarding-complete flag (`nofrills.hasOnboarded`) | AsyncStorage, via `lib/storage.ts` | A single boolean | Nothing to cap |
| Opened stories (`nofrills.readArticles`) | AsyncStorage, via `lib/storage.ts` | A JSON array of `{ link, readAt }`; 500 entries; 7 days by `readAt`; FIFO oldest-out. Roughly 75 KB at full cap — measured on device, the entries average 155 bytes, since a news URL is long | This one **is** a reading history, and deliberately: its whole job is to remember which stories you opened so they can stay on screen marked read instead of being retired. What keeps it proportionate: links only (public URLs identical for every reader — no title, no team, no timestamp beyond the one that ages it out), a hard cap, a week's life, never transmitted, and cleared by the same Settings action as the article store. Rules in `lib/read-history.ts`, disk half in `lib/read-articles.ts` |
| Last refreshed window (`nofrills.lastRefreshedPeriod`) | AsyncStorage, via `lib/storage.ts` | A single `"<date>-<morning\|noon\|night>"` string, overwritten in place | A marker, not a log — which is precisely what the row above deliberately isn't, and the contrast is the point: this one has no reason to accumulate. Only the current window is kept, so it can't accumulate into a record of when you opened the app. It persists because it was memory-only, which meant every cold launch read `null` and forced a full cache-bypassing pull of every national feed — the real cadence was "every cold start", not "3x a day". See `lib/refresh-schedule.ts` |
| Followed-team article store (`nofrills.teamArticles.<key>` per team, plus `nofrills.teamArticles.index`) | AsyncStorage, via `lib/storage.ts` | 60 articles per team; 50 teams (matching the in-memory pool cache's bound); 7 days by age, with undated articles aged from first sight so nothing is immortal; descriptions truncated to ~300 chars on persist; LRU across teams via the index, FIFO by date within a team. Roughly 1–2 MB at full caps | Several sources are rolling windows (a news sitemap is ~48h, an SB Nation feed is ten items), so a thin team's feed was permanently capped at whatever exists *right now*; remembering what was already fetched turns that into a week's accumulation, and gives an offline launch last week's news instead of nothing. **A fetch cache, not a reading history**: entries exist only for teams you follow — the set of keys is derivable from the followed-teams list — never for screens you opened, and the index's per-team `lastUsedAt` is a single overwritten value (the refresh marker's rule, per team). An entry for a since-unfollowed team lingers until LRU eviction or the clear-all in Settings. Rules in `lib/article-retention.ts`, disk half in `lib/article-store.ts` |

All five are written and read only through `lib/storage.ts`, which is the
single chokepoint for anything touching disk — deliberately, so this
table can't silently drift from reality. If a future feature needs
persistence, it goes through that module, and it gets a row here at the
same time it gets written, per the rule above. The article store is also
the reason Settings now carries a "Clear cached articles" action — the
clear-all that chokepoint was always meant to make possible. That action
empties the read marks in the same tap, since both are what this device
remembers about your reading.

None of the five is transmitted off the device, and none contains
anything identifying — team IDs are ESPN's public identifiers, the same
for every user who follows that team, the refresh marker is a
time-of-day bucket the app derives for itself rather than a record of
anything the user did, and the article store holds public feed metadata
(titles, links, teasers) identical for every user who follows that team.
The read marks are links to those same public stories — which ones were
opened is the point of them, and that is said plainly below rather than
filed under "nothing identifying".

The read marks are the one persisted value that is *behavioral* rather
than a preference, and they are the strongest form of it this app has had:
where the value they replaced was a single overwritten timestamp, this is a
list of the stories you opened. That's worth naming explicitly rather than
filing it alongside the others.

It is a list because it has to be. The mark's entire purpose is that a
story you read stays where it was, marked, instead of dropping out of the
brief the moment you came back from it — and "which ones" is not a question
one timestamp can answer. What keeps it proportionate is everything around
it: each entry is a link and the time it was opened, nothing else; links
are public URLs, identical for every reader who sees that story, so the
list says what you opened and nothing about you; it holds at most 500
entries for at most a week (~75 KB at that cap); it never leaves the
device; and the "Clear cached articles" action in Settings empties it along
with the article store.

The mark it replaced (`nofrills.lastCaughtUpAt`, a single timestamp of when
you last reached the end of a brief) is gone. Nothing reads it any more, so
`hydrateReadArticles` deletes the key once on first run rather than leaving
a value on disk that no code can explain.

### Format change: followed teams became league-qualified

Entries were bare ESPN ids (`"130"`) and are now qualified with the
league (`"big-ten:130"`). ESPN ids are unique only within a sport — id 13
is the Los Angeles Lakers in the NBA and a different team entirely in
college football — so bare ids are correct with exactly one league and
silently wrong with two.

`hydrateFavorites` upgrades the old format on read and writes the result
back once, so the migration runs once rather than on every launch. It is
idempotent and it collapses a bare id against its qualified equivalent,
because those are the same team and keeping both would show the row
twice.

**The migration has no expiry.** This value lives on the device with no
server behind it, so a user who skips many versions still arrives with
the old shape. Nothing here should ever assume the migration has already
run everywhere; see `lib/favorite-keys.ts` and its tests.
