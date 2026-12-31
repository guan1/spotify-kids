# SpotifyKids — Handoff Notes

For an agent picking up this project cold. This is not a product README; it's the
context a future session needs to avoid re-discovering things the hard way.

## What this is

A vanilla-JS PWA that lets the owner's 5-year-old (non-reader) browse and play
German-language audio dramas ("Hörspiele") through Spotify, on an iPhone/iPad home
screen icon, typically inside Guided Access mode. No build step, no backend, no
framework — all files share one global script scope (loaded via plain `<script>`
tags in `index.html`, not ES modules), so functions defined in one file are called
directly from another (e.g. `app.js` calls `getArtistAlbums()` from `api.js`).

Deployed on GitHub Pages, **legacy build mode**: Pages builds straight from the
`main` branch root, no GitHub Actions workflow. Merging to `main` auto-deploys —
there is no separate deploy step or approval gate. The CDN has a ~10 minute
`max-age`, so `gh api repos/.../pages` reporting `status: "built"` does not mean
the new content is live yet; verify with a direct `curl` of the deployed file
looking for a known marker, not the Pages API alone.

## File map

- `index.html`, `manifest.json`, `sw.js` — PWA shell, service worker, icons.
- `config.js` — `SHOWS` array. Each show is either `type: 'albums'` (browse an
  artist's discography, e.g. Fuchsbande, Spidey) or `type: 'episodes'` (a fixed
  Spotify show/podcast id, e.g. Anna) with a `contextPlaylistId` used as a
  playback-context workaround (see below).
- `auth.js` — Spotify OAuth Authorization Code + PKCE, no client secret, no backend.
- `api.js` — Spotify Web API calls: `getArtistAlbums`, `loadAlbumTracks`,
  `startPlayback`, `startPlaybackAtOffset`.
- `player.js` — `SpotifyPlayerController`, a thin wrapper around the Web Playback
  SDK (device connect/reconnect, play/pause/seek, device-ready waiters).
- `app.js` — everything else: routing (hash-based), the three screens (home, show,
  player), localStorage caching, the stitched multi-chapter timeline, stall
  detection/recovery. This is the file that grows.
- `style.css`, `scripts/` (icon generation), `update-check.js` (SW update ping).

## Spotify API quirks that shaped the code (don't re-learn these the hard way)

- **Episode URIs in a bare `uris` play request don't reliably work.** The working
  pattern for episode-based shows is `context_uri` (a playlist the owner made and
  owns, containing the episodes) + `offset` + `position_ms` — this is why `anna`
  in `config.js` has a `contextPlaylistId` and why `player.js` has both `playUris`
  (albums/tracks) and `playContextAtOffset` (episodes) as separate code paths.
- **Spotify Development Mode has a hard daily per-app quota.** Rate-limit/backoff
  code exists because of this, not because of ordinary traffic. CORS also blocks
  reading the `Retry-After` header, so backoff timing is a guess, not a read value.
- **`include_groups` on artist-albums is inconsistently tagged upstream.** Some
  back-catalog audio-drama episodes are tagged `single` instead of `album` on
  Spotify's own catalog, so filtering on `include_groups=album` alone silently
  drops entries. Fixed by requesting `include_groups=album,single` and
  deduping by title. **This fix (the Fuchsbande missing-episodes bug) was never
  independently confirmed against the live catalog** — it's a plausible-and-only
  hypothesis from code review, not a verified fix. If episodes still go missing,
  look here first.
- Playback start calls (`startPlayback`, `startPlaybackAtOffset`) only include
  `offset`/`position_ms` in the request body when non-zero, to keep the simple
  case byte-identical to the request shape that was empirically proven to work.
  Don't "simplify" this into always sending them without testing on a real device.

## Stitched-timeline / stall-recovery design (current, shipped, merged to main)

A "story" can be multiple Spotify tracks queued together. `app.js` computes a
cumulative timeline (`computeCumulative`) across `story.tracks` so the scrub bar
shows one continuous duration, and `findTrackIndex` maps a scrub-bar position
back to the right track + in-track offset for cross-chapter seeking (via
`offset` + `position_ms` play calls, not SDK track-hopping — SDK hopping was the
first approach but had issues, hence the redesign).

Stall detection: a watchdog polls `getCurrentState()` every 6s; two consecutive
"no progress" readings trigger automatic recovery (`reconnect()` + resume at the
last confirmed position), rate-limited via a small `createRateLimiter` factory so
a genuinely broken session doesn't retry forever and burn API quota. If automatic
recovery is rate-limited out, the user can still tap play/pause manually — that
handler also checks whether the SDK session is dead and triggers the same
recovery path.

**Generation-token pattern** guards against stale-async bugs: `renderPlayerScreen`
captures `playerScreenGeneration` at entry into a local `isCurrent()` closure, and
every async continuation (state-change events, watchdog ticks, recovery, the
initial load chain) checks `isCurrent()` before touching `playerController` or the
DOM. This exists because navigating away mid-load/mid-recovery was clobbering the
next screen's state — if you see "paused on the wrong screen" type bugs, suspect a
missing `isCurrent()` check before assuming something else.

Two rounds of `/code-review` plus three `advisor()` passes went into this design.
Real bugs that were caught and fixed, worth knowing so they aren't reintroduced:
- A stale watchdog tick clearing the *shared* `stallWatchdogInterval` variable
  could kill a newer render's watchdog. Fixed by each `startStallWatchdog()` call
  closing over its own local `setInterval` id.
- The main `renderPlayerScreen` body itself (not just its inner closures) needed
  `isCurrent()` checks after every `await`, not just inside the event-handler
  closures.
- `waitForDevice()` used to have no timeout (could hang forever); `reconnect()`
  used to leave `deviceId` permanently `null` on its own timeout and leak
  waiter closures. Both are now bounded (15s / 5s) and `reconnect()`'s timeout
  path restores the previous device id and wakes any other pending waiters.
- A CSS `z-index: 20` on `.loading-overlay` covered `.back-button` (z-index 10),
  which would have created a dead end if "Verbinde…" ever got stuck. Now `8`
  (between `.player-controls` at 5 and `.back-button` at 10).

## Explicitly unverified — do not claim these work without a real-device check

- Whether `getCurrentState().position` actually advances between SDK events on a
  healthy session (the stall watchdog's core assumption — if it false-positives,
  recovery will fire on fine playback).
- Whether Spotify's Play endpoint truly accepts `uris` + `offset` + `position_ms`
  together as documented (cross-chapter seeking and recovery both depend on it).
- Whether `togglePlay()` still fires correctly now that the play/pause handler
  runs it after an `await` instead of synchronously inside the tap gesture
  (iOS Safari can be picky about gesture context for media APIs).
- Whether prev/next and auto-advance work correctly for the Anna show
  specifically (episodes/playlist-context path) — never confirmed by the owner.
- The Fuchsbande `include_groups=album,single` fix — see above.

## Known, accepted limitation (not a bug — explicit owner decision)

Auto-advance-to-next-story likely doesn't work for the Anna show: with
playlist-context playback, `next_tracks` probably never looks "empty" the way the
albums-path auto-advance check expects. The owner was told this and said not to
fix it ("no lets not do auto advance" for that case) — leave it alone unless they
raise it again.

## Git/deploy workflow used this session

Two feature branches were opened as draft PRs and merged to `main` on explicit
owner instruction ("merge both PRs into main"): `fix/fuchsbande-missing-albums`
and `fix/playback-recovery-review-findings`. Both are merged and confirmed live.
A CLAUDE.md rule requiring branch+PR instead of direct-to-main commits was in
effect for part of this session but was reported absent at the end of it — check
whether `/Users/aguggenberger/.claude/CLAUDE.md` exists before assuming either
workflow is still the default; if it's gone, confirm the preferred workflow with
the owner rather than assuming direct-to-main commits are fine.
