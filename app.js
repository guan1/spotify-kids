const root = document.getElementById('app');

// In-memory caches so navigating back and forth doesn't refetch every time.
const playlistImageCache = {}; // showId -> image url
const storiesCache = {}; // showId -> [{title, image, albumId, tracks}] (tracks: [{uri, duration}], filled in lazily for albums, eager for episodes)

let playerController = null;
let currentStoryPaused = true;
let wakeLock = null;
let seekUpdateInterval = null;
let stallWatchdogInterval = null;

// Bumped every time the player screen is torn down (navigating to another
// screen, or to another story). Async work from an earlier render — a
// delayed recovery, a watchdog tick already mid-flight — checks this
// against the generation it captured at render time, so a result that
// shows up after the user has moved on is a no-op instead of quietly
// acting on stale data (e.g. restarting playback for a story the user
// already left).
let playerScreenGeneration = 0;

function invalidatePlayerScreen() {
  playerScreenGeneration++;
  stopSeekUpdates();
  stopStallWatchdog();
}
function stopSeekUpdates() {
  if (seekUpdateInterval) {
    clearInterval(seekUpdateInterval);
    seekUpdateInterval = null;
  }
}
function stopStallWatchdog() {
  if (stallWatchdogInterval) {
    clearInterval(stallWatchdogInterval);
    stallWatchdogInterval = null;
  }
}

function formatTime(ms) {
  if (!ms || ms < 0) return '0:00';
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

// A "story" can be stitched together from several tracks/chapters played
// back to back (an album's chapters, queued via playUris). These turn a
// story's tracks into one continuous timeline spanning all of them.
function computeCumulative(tracks) {
  let total = 0;
  const starts = tracks.map(t => {
    const start = total;
    if (!t.duration) {
      // Spotify always returns duration_ms for a real track, so this
      // would mean a malformed response — surface it rather than letting
      // every later chapter's offset silently drift wrong.
      console.warn('Track missing duration, timeline may be inaccurate:', t.uri);
    }
    total += t.duration || 0;
    return start;
  });
  return { starts, total };
}
function findTrackIndex(starts, globalMs) {
  let idx = 0;
  for (let i = 0; i < starts.length; i++) {
    if (starts[i] <= globalMs) idx = i; else break;
  }
  return idx;
}

// The SDK's track_window.previous_tracks is only a short window of nearby
// tracks, not full history, so it can't be used as a queue index. Match
// the actual playing track by URI instead (falling back to its relinked
// URI, since Spotify can substitute an equivalent track). Returns -1 if
// the event doesn't belong to this story at all — e.g. a stray event from
// a story we just navigated away from while its tracks were still loading.
function matchTrackIndex(tracks, currentTrack) {
  if (!tracks || !currentTrack) return -1;
  return tracks.findIndex(t => t.uri === currentTrack.uri || t.uri === currentTrack.linked_from?.uri);
}

// Where a player_state_changed event's current track sits on this story's
// own cumulative timeline — shared by the live state handler and the
// stall watchdog so the two can't drift out of sync. Null if the track
// can't be matched to this story's own track list at all.
function globalPositionFromState(story, cumulativeStarts, state) {
  if (!story.tracks) return null;
  const index = matchTrackIndex(story.tracks, state.track_window.current_track);
  if (index === -1) return null;
  return { index, position: (cumulativeStarts[index] ?? 0) + state.position };
}

// Caps how many times an automatic action may fire for a given key within
// a sliding time window, so a false-positive signal can't retrigger the
// action in a tight loop and burn Spotify's API quota — which is exactly
// what happened once already. Shared by the auto-advance and auto-recovery
// guards below, which otherwise reimplement the same "N per window" logic
// with their own magic numbers.
function createRateLimiter(maxCount, windowMs) {
  let key = null, count = 0, lastAt = 0;
  return {
    allow(k = null) {
      const now = Date.now();
      if (key === k && now - lastAt < windowMs) {
        count++;
      } else {
        key = k;
        count = 1;
      }
      lastAt = now;
      return count <= maxCount;
    },
    reset() {
      key = null;
      count = 0;
      lastAt = 0;
    }
  };
}

// Module-level (not per-render) because it must survive across the
// renderPlayerScreen calls that happen consecutively as a show auto-
// advances through its stories — keyed by showId so switching shows
// starts a fresh budget.
const autoAdvanceLimiter = createRateLimiter(2, 15000);

const CONTINUE_KEY = 'sk_continue';

function saveContinueListening(entry) {
  localStorage.setItem(CONTINUE_KEY, JSON.stringify(entry));
}
function loadContinueListening() {
  try {
    return JSON.parse(localStorage.getItem(CONTINUE_KEY) || 'null');
  } catch {
    return null;
  }
}
// A saved continue-listening entry stores a story index, but a show's
// story list can shift under it (e.g. a previously single-tagged episode
// getting picked up by a later catalog fetch) — match by title, same as
// getArtistAlbums already dedupes by, and only trust the saved index as a
// fast path when it still lines up. Returns -1 if the story is gone.
function continueIndex(entry, stories) {
  if (stories[entry.storyIndex]?.title === entry.title) return entry.storyIndex;
  return stories.findIndex(s => s.title === entry.title);
}

// prev/next between stories calls this again without ever releasing the
// previous lock in between — skip re-requesting if one is already held, and
// if the user has since left the player screen while the request was in
// flight (checked via the hash, the same signal the visibilitychange
// listener below already uses), release the one we just got instead of
// leaving it held behind them.
async function acquireWakeLock() {
  if (!('wakeLock' in navigator) || (wakeLock && !wakeLock.released)) return;
  try {
    const lock = await navigator.wakeLock.request('screen');
    if ((wakeLock && !wakeLock.released) || !window.location.hash.startsWith('#/play/')) {
      lock.release().catch(() => {});
      return;
    }
    wakeLock = lock;
  } catch (err) {
    console.warn('Wake lock request failed', err);
  }
}
function releaseWakeLock() {
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && window.location.hash.startsWith('#/play/')) {
    acquireWakeLock();
  }
});
window.addEventListener('pagehide', () => playerController?.disconnect());

// Persistent cache (survives reloads) for catalog data that barely ever
// changes — the point isn't speed, it's staying well under Spotify's
// Development Mode quota, which is a hard per-account ceiling.
const DAY_MS = 24 * 60 * 60 * 1000;

function readCache(key, maxAgeMs) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const { savedAt, data } = JSON.parse(raw);
    if (Date.now() - savedAt > maxAgeMs) return null;
    return data;
  } catch {
    return null;
  }
}
function writeCache(key, data) {
  try {
    localStorage.setItem(key, JSON.stringify({ savedAt: Date.now(), data }));
  } catch {
    // Storage full/unavailable — non-fatal, just skip persistence.
  }
}

// Namespaced by show type so changing a show's type (e.g. episodes ->
// albums, after discovering episode playback doesn't work) can't
// accidentally reuse stale data in the old schema.
function storiesCacheKey(show) {
  // v2: schema gained per-track durations (`tracks` instead of `uris`).
  // v3: getArtistAlbums now also includes "single"-tagged releases, so a
  // v2 cache entry may be missing episodes that were silently filtered
  // out before — bump the key to force a fresh fetch rather than wait out
  // the TTL.
  return `sk_stories_v3_${show.id}_${show.type}`;
}

// Loads (and caches, in memory + localStorage) the story list for a show —
// shared by the stories grid and the player screen, so deep-linking
// straight into a player route (e.g. from the "continue listening" tile)
// works on its own.
async function loadStories(showId) {
  if (storiesCache[showId]) return storiesCache[showId];

  const show = SHOWS.find(s => s.id === showId);
  const cached = readCache(storiesCacheKey(show), DAY_MS);
  if (cached) {
    storiesCache[showId] = cached;
    return cached;
  }

  const stories = await fetchAndCacheStories(showId);
  return stories;
}

// Keyed by showId so a show the owner's kid is tapping into right as the
// home screen's own background refresh kicks off doesn't fire the same
// paginated fetch twice — both burn the same Spotify Development Mode quota.
const storiesFetchInFlight = {};

async function fetchAndCacheStories(showId) {
  if (storiesFetchInFlight[showId]) return storiesFetchInFlight[showId];

  const promise = (async () => {
    const show = SHOWS.find(s => s.id === showId);
    let stories;

    if (show.type === 'episodes') {
      const episodes = await getShowEpisodes(show.showId);
      stories = episodes.map(episode => ({
        title: episode.name,
        image: episode.images?.[0]?.url || null,
        // Episodes carry their own URI and duration directly, no lookup needed.
        tracks: [{ uri: episode.uri, duration: episode.duration_ms }]
      }));
    } else {
      let albums = await getArtistAlbums(show.artistId);
      if (show.titleFilter) {
        const needle = show.titleFilter.toLowerCase();
        albums = albums.filter(album => album.name.toLowerCase().includes(needle));
      }
      stories = albums.map(album => ({
        title: album.name,
        image: album.images?.[0]?.url || null,
        albumId: album.id,
        tracks: null
      }));
    }

    storiesCache[showId] = stories;
    writeCache(storiesCacheKey(show), stories);
    return stories;
  })();

  storiesFetchInFlight[showId] = promise;
  try {
    return await promise;
  } finally {
    delete storiesFetchInFlight[showId];
  }
}

// The app can run for days without a real reload (e.g. an iPad pinned in
// Guided Access), so loadStories()'s in-memory cache would otherwise never
// re-check the daily TTL. Call this from the home screen — reached
// naturally between stories — to silently pick up new episodes.
function refreshStoriesIfStale(showId) {
  const show = SHOWS.find(s => s.id === showId);
  if (readCache(storiesCacheKey(show), DAY_MS)) return; // still fresh
  fetchAndCacheStories(showId).catch(err =>
    console.warn('Background refresh of stories failed for', showId, err)
  );
}

// Track list for an album essentially never changes — cache it for longer.
async function loadAlbumTracks(albumId) {
  const cacheKey = `sk_album_tracks_${albumId}`;
  const cached = readCache(cacheKey, 30 * DAY_MS);
  if (cached) return cached;

  const rawTracks = await getAlbumTracks(albumId);
  const tracks = rawTracks.map(t => ({ uri: t.uri, duration: t.duration_ms }));
  writeCache(cacheKey, tracks);
  return tracks;
}

// Story titles and playlist/show names come from Spotify's catalog, and
// error messages can embed a raw API response body — none of that is
// trusted input, but every screen below splices it straight into an
// innerHTML template literal.
function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function el(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

function navigate(hash) {
  window.location.hash = hash;
}

window.addEventListener('hashchange', render);

async function render() {
  const hash = window.location.hash.replace(/^#\/?/, '');
  const parts = hash.split('/').filter(Boolean);

  if (parts[0] === 'show' && parts[1]) {
    return renderShowScreen(parts[1]);
  }
  if (parts[0] === 'play' && parts[1] && parts[2] !== undefined) {
    return renderPlayerScreen(parts[1], parseInt(parts[2], 10));
  }
  return renderHomeScreen();
}

function renderLoading(message) {
  root.innerHTML = '';
  root.appendChild(el(`<div class="loading">${message}</div>`));
}

// ---------- Screen 1: home grid ----------
async function renderHomeScreen() {
  // Pause, but keep the SDK connection alive — tearing down and recreating
  // the Web Playback SDK device on every show switch is a race that
  // intermittently leaves the next screen stuck waiting for a 'ready' event.
  playerController?.pause();
  releaseWakeLock();
  autoAdvanceLimiter.reset();
  invalidatePlayerScreen();

  root.innerHTML = '';
  const grid = el('<div class="grid"></div>');
  root.appendChild(grid);

  const continueEntry = loadContinueListening();
  if (continueEntry) {
    const tile = el(`
      <button class="tile continue-tile">
        <img alt="" src="${escapeHtml(continueEntry.image || '')}">
        <span class="badge">▶</span>
        <span class="tile-label">Weiter hören: ${escapeHtml(continueEntry.title)}</span>
      </button>
    `);
    tile.addEventListener('click', async () => {
      const myGeneration = playerScreenGeneration;
      renderLoading('Lade Geschichten…'); // the 24h cache may have expired, meaning a full re-fetch
      let index = -1;
      try {
        index = continueIndex(continueEntry, await loadStories(continueEntry.showId));
      } catch (err) {
        console.error('Failed to load stories for continue-listening tile', err);
      }
      // Checked after the catch too — a failure here is still stale once
      // the child has since opened something else, and must not yank them
      // away from whatever screen they're actually looking at now.
      if (myGeneration !== playerScreenGeneration) return;
      navigate(index === -1 ? `/show/${continueEntry.showId}` : `/play/${continueEntry.showId}/${index}`);
    });
    grid.appendChild(tile);
  }

  for (const show of SHOWS) {
    refreshStoriesIfStale(show.id);

    const tile = el(`
      <button class="tile">
        <img alt="" src="${escapeHtml(playlistImageCache[show.id] || '')}">
        <span class="tile-label">${escapeHtml(show.name)}</span>
      </button>
    `);
    tile.addEventListener('click', () => navigate(`/show/${show.id}`));
    grid.appendChild(tile);

    if (!playlistImageCache[show.id]) {
      const cacheKey = `sk_home_tile_image_${show.id}`;
      const cachedUrl = readCache(cacheKey, DAY_MS);
      if (cachedUrl) {
        playlistImageCache[show.id] = cachedUrl;
        tile.querySelector('img').src = cachedUrl;
      } else {
        const fetchCover = show.type === 'episodes'
          ? getShow(show.showId)
          : show.playlistId
            ? getPlaylist(show.playlistId)
            : getArtist(show.artistId);
        fetchCover
          .then(result => {
            const url = result.images?.[0]?.url;
            if (url) {
              playlistImageCache[show.id] = url;
              tile.querySelector('img').src = url;
              writeCache(cacheKey, url);
            }
          })
          .catch(err => console.error('Failed to load home tile image', show.id, err));
      }
    }
  }
}

// ---------- Screen 2: stories grid ----------
async function renderShowScreen(showId) {
  const show = SHOWS.find(s => s.id === showId);
  if (!show) return navigate('/');

  playerController?.pause();
  releaseWakeLock();
  autoAdvanceLimiter.reset();
  invalidatePlayerScreen();
  // Guards against a slower, earlier renderShowScreen/renderPlayerScreen
  // call's loadStories() landing after the user has since moved on to a
  // different screen, which would otherwise wipe whatever is live now.
  const myGeneration = playerScreenGeneration;
  function isCurrent() {
    return myGeneration === playerScreenGeneration;
  }
  renderLoading('Lade Geschichten…');

  let stories;
  try {
    stories = await loadStories(showId);
  } catch (err) {
    console.error('Failed to load stories for', showId, err);
    if (isCurrent()) renderError(err.message, () => renderShowScreen(showId));
    return;
  }
  if (!isCurrent()) return;

  root.innerHTML = '';
  const header = el(`
    <div class="screen-header">
      <button class="back-button" aria-label="Zurück">←</button>
    </div>
  `);
  header.querySelector('.back-button').addEventListener('click', () => navigate('/'));
  root.appendChild(header);

  const grid = el('<div class="grid"></div>');
  root.appendChild(grid);

  const continueEntry = loadContinueListening();
  const continuingIndex = continueEntry?.showId === showId ? continueIndex(continueEntry, stories) : -1;

  stories.forEach((story, index) => {
    const isNowPlaying = index === continuingIndex;
    const tile = el(`
      <button class="tile">
        <img alt="" src="${escapeHtml(story.image || '')}">
        ${isNowPlaying ? '<span class="badge">▶</span>' : ''}
        <span class="tile-label">${escapeHtml(story.title)}</span>
      </button>
    `);
    tile.addEventListener('click', () => navigate(`/play/${showId}/${index}`));
    grid.appendChild(tile);
  });
}

// ---------- Screen 3: player ----------
async function renderPlayerScreen(showId, storyIndex) {
  const show = SHOWS.find(s => s.id === showId);
  if (!show) return navigate('/');

  invalidatePlayerScreen(); // navigating prev/next stays on this screen, never re-entering it from scratch
  const myGeneration = playerScreenGeneration;
  // True as long as nothing has since torn this render down (navigated to
  // another screen or another story). Checked before any async
  // continuation acts on playerController or the DOM, so a result that
  // arrives after the user has moved on is a no-op instead of quietly
  // acting on stale data.
  function isCurrent() {
    return myGeneration === playerScreenGeneration;
  }

  let stories = storiesCache[showId];
  if (!stories) {
    renderLoading('Lade Geschichten…');
    try {
      stories = await loadStories(showId);
    } catch (err) {
      console.error('Failed to load stories for', showId, err);
      // Only show the error if this is still the screen the user is on —
      // otherwise this is a stale render's failure showing up after a
      // newer one has already taken over, and would wipe the live screen.
      if (isCurrent()) renderError(err.message, () => renderPlayerScreen(showId, storyIndex));
      return;
    }
    if (!isCurrent()) return; // navigated away while stories were loading
  }
  if (!stories[storyIndex]) return navigate('/');

  const story = stories[storyIndex];

  // A story's tracks may be stitched chapters played back to back (an
  // album queued via playUris) — the timeline spans all of them, not just
  // whichever chapter is currently playing. Recomputed once the album's
  // track list is lazily loaded, below.
  let cumulativeStarts = [];
  let totalDuration = 0;
  let currentTrackIndex = 0;
  function syncCumulative() {
    if (!story.tracks) return;
    ({ starts: cumulativeStarts, total: totalDuration } = computeCumulative(story.tracks));
  }
  syncCumulative();

  async function startAt(trackIndex, positionMs) {
    if (!isCurrent()) return; // the user has already moved on — don't restart playback for a story they left
    if (show.contextPlaylistId) {
      const contextUri = `spotify:playlist:${show.contextPlaylistId}`;
      await playerController.playContextAtOffset(contextUri, story.tracks[trackIndex].uri, positionMs, isCurrent);
    } else {
      await playerController.playUris(story.tracks.map(t => t.uri), trackIndex, positionMs, isCurrent);
    }
    if (!isCurrent()) return;
    // Every fresh play command re-arms the "give it a few real seconds
    // before trusting an ended-looking state" guard used below — otherwise
    // a seek or a recovery, long after the story started, would leave that
    // guard permanently disarmed.
    playbackStartedAt = Date.now();
  }

  root.innerHTML = '';
  const screen = el(`
    <div class="player-screen" style="background-image:url('${escapeHtml(story.image || '')}')">
      <button class="back-button" aria-label="Zurück">←</button>
      <div class="player-controls">
        <div class="seek-bar">
          <span class="seek-time elapsed">0:00</span>
          <input type="range" class="seek-slider" min="0" max="0" value="0" disabled aria-label="Position">
          <span class="seek-time total">0:00</span>
        </div>
        <div class="control-buttons">
          <button class="control prev" aria-label="Vorherige Geschichte">⏮</button>
          <button class="control play-pause" aria-label="Play/Pause">⏵</button>
          <button class="control next" aria-label="Nächste Geschichte">⏭</button>
        </div>
      </div>
    </div>
  `);
  root.appendChild(screen);

  screen.querySelector('.back-button').addEventListener('click', () => navigate(`/show/${showId}`));

  const prevBtn = screen.querySelector('.prev');
  const nextBtn = screen.querySelector('.next');
  const playPauseBtn = screen.querySelector('.play-pause');
  const seekSlider = screen.querySelector('.seek-slider');
  const elapsedLabel = screen.querySelector('.seek-time.elapsed');
  const totalLabel = screen.querySelector('.seek-time.total');

  prevBtn.disabled = storyIndex === 0;
  nextBtn.disabled = storyIndex === stories.length - 1;

  prevBtn.addEventListener('click', () => {
    autoAdvanceLimiter.reset();
    navigate(`/play/${showId}/${storyIndex - 1}`);
  });
  nextBtn.addEventListener('click', () => {
    autoAdvanceLimiter.reset();
    navigate(`/play/${showId}/${storyIndex + 1}`);
  });
  // A tap on play/pause is also the user's natural "something's wrong,
  // nudge it" gesture — if the session looks unresponsive (no state within
  // a beat), treat the tap as a recovery request instead of a no-op toggle.
  // Only once we've actually started playing at least once, though — the
  // very first connect also has no state yet, which isn't "stuck".
  playPauseBtn.addEventListener('click', async () => {
    if (!playbackStartedAt || recoveryInFlight) return;
    let timer;
    const state = await Promise.race([
      playerController.getCurrentState(),
      new Promise(resolve => { timer = setTimeout(() => resolve(undefined), 1500); })
    ]).finally(() => clearTimeout(timer));
    if (!isCurrent()) return; // the up-to-1.5s wait above can outlast a "back" tap
    if (state === undefined || state === null) {
      recoverPlayback();
    } else {
      playerController.togglePlay();
    }
  });

  // Position/duration only arrive via player_state_changed events, which
  // fire on play/pause/seek/track-change — not continuously. Interpolate
  // between events locally for a smoothly moving slider, based on a local
  // timestamp (not the SDK's own, to sidestep any clock-skew concerns).
  let isSeeking = false;
  let knownPosition = 0;
  let knownDuration = 0;
  let knownAt = 0;
  let isPlaying = false;

  seekSlider.addEventListener('input', () => {
    isSeeking = true;
    elapsedLabel.textContent = formatTime(Number(seekSlider.value));
  });
  seekSlider.addEventListener('change', () => {
    const target = Number(seekSlider.value);
    knownPosition = target;
    knownAt = Date.now();

    const targetIndex = cumulativeStarts.length ? findTrackIndex(cumulativeStarts, target) : 0;
    const targetOffset = cumulativeStarts.length ? target - cumulativeStarts[targetIndex] : target;

    if (!cumulativeStarts.length || targetIndex === currentTrackIndex) {
      // Same chapter — cheap client-side seek, no API call.
      playerController?.seek(targetOffset);
      // Re-arm the "ended" guard here too — seeking close to a chapter's
      // end can otherwise look exactly like it just finished, including
      // for every seek on a single-track story (Anna), which only ever
      // takes this branch.
      playbackStartedAt = Date.now();
      isSeeking = false;
    } else {
      // Crossing into a different chapter needs a fresh play-at-offset
      // call (the SDK can only seek within the currently playing track).
      startAt(targetIndex, targetOffset)
        .catch(err => {
          console.error('Seek across chapters failed', err);
          // Playback never actually moved — stop showing the dragged-to
          // position as current, or it'd keep lying (interpolated forward
          // every 500ms) until an unrelated state event happens to arrive.
          knownPosition = lastConfirmed.position;
          knownAt = Date.now();
        })
        .finally(() => { isSeeking = false; });
    }
  });

  seekUpdateInterval = setInterval(() => {
    if (isSeeking || !knownDuration) return;
    const displayed = isPlaying
      ? Math.min(knownDuration, knownPosition + (Date.now() - knownAt))
      : knownPosition;
    seekSlider.value = displayed;
    elapsedLabel.textContent = formatTime(displayed);
  }, 500);

  if (!playerController) {
    playerController = new SpotifyPlayerController();
  }
  // Re-bind every render: the button element is new each time, but the
  // controller (and its SDK connection) persists across story navigation.
  let hasStartedPlaying = false;
  let autoAdvanceTriggered = false;
  let playbackStartedAt = 0;
  playerController.onStateChange = state => {
    // Navigated away since this closure was bound — a trailing event from
    // the story we just left. Skip everything, including the play/pause
    // icon, which would otherwise briefly show the wrong story's state.
    if (!isCurrent()) {
      // A play call that was still in flight when the user left can land
      // after the fact and start audio behind whatever screen is now
      // showing — the isCurrent() guards before each play PUT only shrink
      // that window, they can't close it. If that happens, stop it rather
      // than leaving a stale story quietly playing.
      if (!state.paused) playerController.pause();
      return;
    }

    currentStoryPaused = state.paused;
    playPauseBtn.textContent = state.paused ? '⏵' : '⏸';
    isPlaying = !state.paused;
    if (!state.paused) hasStartedPlaying = true;

    // The timeline/position side of things additionally needs the event's
    // track to be one of this story's own — it normally always is (we're
    // still the current screen, so this is still our own queue), but
    // Spotify's relinking can in principle substitute something our match
    // doesn't recognize. paused/playing state above is still trustworthy
    // either way; only the position math is skipped here.
    const matched = globalPositionFromState(story, cumulativeStarts, state);
    if (matched) {
      currentTrackIndex = matched.index;
      const globalPosition = matched.position;
      const globalDuration = totalDuration || state.duration;
      knownPosition = globalPosition;
      knownDuration = globalDuration;
      knownAt = Date.now();
      lastConfirmed = { position: globalPosition, at: knownAt };
      if (!isSeeking) {
        seekSlider.disabled = !globalDuration;
        seekSlider.max = globalDuration;
        seekSlider.value = globalPosition;
        elapsedLabel.textContent = formatTime(globalPosition);
        totalLabel.textContent = formatTime(globalDuration);
      }
    } else {
      console.warn('Could not match current track to this story\'s tracks', state.track_window.current_track?.uri);
    }

    // Require a few real seconds of playback before trusting an "ended"
    // signal — an unsupported/broken URI can report a finished-looking
    // state (paused, position 0, nothing queued) almost instantly.
    const playedLongEnough = playbackStartedAt && (Date.now() - playbackStartedAt) > 3000;
    const reachedEnd = hasStartedPlaying && playedLongEnough && state.paused &&
      state.position === 0 &&
      state.track_window.next_tracks.length === 0;

    if (reachedEnd && !autoAdvanceTriggered) {
      autoAdvanceTriggered = true;
      if (storyIndex < stories.length - 1) {
        if (autoAdvanceLimiter.allow(showId)) {
          navigate(`/play/${showId}/${storyIndex + 1}`);
        } else {
          console.error('Auto-advance loop detected, stopping.');
          renderError(
            'Wiedergabe wurde mehrfach automatisch übersprungen — evtl. Problem mit dieser Geschichte. Bitte manuell auswählen.',
            () => navigate('/')
          );
        }
      }
    }
  };

  // Spotify Connect occasionally goes silent without ever firing a
  // player_state_changed event (dropped connection, backgrounded tab) —
  // poll the SDK's own state periodically and compare against wall-clock
  // time to notice a session that's stopped actually advancing. Requires
  // two bad readings in a row (not just one) before acting, and caps how
  // often it'll auto-recover — a false positive that retriggered on every
  // tick is exactly the kind of loop that burned a day's quota before.
  let lastConfirmed = { position: 0, at: 0 };
  let recoveryInFlight = false;
  let consecutiveStalls = 0;
  // Fresh per story, unlike autoAdvanceLimiter — a new story gets its own
  // recovery budget rather than sharing one across the whole show.
  const autoRecoveryLimiter = createRateLimiter(2, 5 * 60 * 1000);

  function startStallWatchdog() {
    stopStallWatchdog();
    consecutiveStalls = 0;
    lastConfirmed = { position: knownPosition, at: Date.now() };
    // Clear this specific interval by its own id, not the shared
    // stopStallWatchdog() — a tick already mid-await when the user
    // navigates can resume after a newer render has started its own
    // watchdog, and calling the shared stop would clear that newer one
    // instead of this stale one.
    const myInterval = setInterval(async () => {
      if (!isCurrent()) { clearInterval(myInterval); return; }
      if (recoveryInFlight) return;
      if (!isPlaying) { consecutiveStalls = 0; return; }

      const state = await playerController.getCurrentState().catch(() => null);
      if (!isCurrent()) return; // navigated away while this tick was awaiting
      const now = Date.now();

      if (!state) {
        consecutiveStalls++;
      } else {
        const matched = globalPositionFromState(story, cumulativeStarts, state);
        if (!matched) return; // can't confirm a position this tick — try again next time
        const elapsed = now - lastConfirmed.at;
        const advanced = matched.position - lastConfirmed.position;
        // Real playback tracks wall-clock time; if it's barely moved over a
        // real window while we believe it's playing, it looks stalled.
        if (!state.paused && elapsed > 4000 && advanced < 2000) {
          consecutiveStalls++;
        } else {
          consecutiveStalls = 0;
          lastConfirmed = { position: matched.position, at: now };
        }
      }

      if (consecutiveStalls >= 2) {
        consecutiveStalls = 0;
        if (autoRecoveryLimiter.allow()) {
          recoverPlayback();
        } else {
          console.error('Automatic recovery limit reached — leaving it for a manual play-button tap.');
          clearInterval(myInterval);
        }
      }
    }, 6000);
    stallWatchdogInterval = myInterval;
  }

  async function recoverPlayback() {
    if (recoveryInFlight || !isCurrent()) return;
    recoveryInFlight = true;
    console.warn('Playback looked stuck — resuming at', lastConfirmed.position);
    renderLoadingOverlay(screen);

    const resumeIndex = cumulativeStarts.length ? findTrackIndex(cumulativeStarts, lastConfirmed.position) : 0;
    const resumeOffset = cumulativeStarts.length
      ? lastConfirmed.position - cumulativeStarts[resumeIndex]
      : lastConfirmed.position;

    try {
      // reconnect() is bounded on its own (resolves null rather than
      // hanging) — if it gives up, there's no device to play on, so stop
      // here rather than calling startAt() into an unbounded device wait.
      const deviceId = await playerController.reconnect();
      if (!deviceId || !isCurrent()) return;
      await startAt(resumeIndex, resumeOffset); // no-ops itself if we've since navigated away
      if (isCurrent()) lastConfirmed = { position: lastConfirmed.position, at: Date.now() };
    } catch (err) {
      console.error('Automatic playback recovery failed', err);
    } finally {
      recoveryInFlight = false;
      if (isCurrent()) removeLoadingOverlay(screen);
    }
  }

  renderLoadingOverlay(screen);
  try {
    if (!story.tracks) {
      story.tracks = await loadAlbumTracks(story.albumId);
      if (!isCurrent()) return; // navigated away while the album's tracks were loading
      syncCumulative();
    }
    await startAt(0, 0); // sets playbackStartedAt itself on success
    if (!isCurrent()) return; // ditto, while the initial play call was in flight
    removeLoadingOverlay(screen);
    acquireWakeLock();
    saveContinueListening({ showId, storyIndex, title: story.title, image: story.image });
    startStallWatchdog();
  } catch (err) {
    if (!isCurrent()) return; // a stale failure for a story the user already left — not worth surfacing
    console.error('Failed to start playback', err);
    playerController?.pause(); // the previous story may still be playing behind the error screen
    renderError(err.message, () => renderPlayerScreen(showId, storyIndex));
  }
}

function renderError(message, retry) {
  root.innerHTML = '';
  const screen = el(`
    <div class="login-screen">
      <p class="error">${escapeHtml(message)}</p>
      <button class="login-button">Nochmal versuchen</button>
    </div>
  `);
  screen.querySelector('.login-button').addEventListener('click', retry);
  root.appendChild(screen);
}

function renderLoadingOverlay(screen) {
  screen.appendChild(el('<div class="loading overlay">Verbinde…</div>'));
}
function removeLoadingOverlay(screen) {
  screen.querySelector('.overlay')?.remove();
}

// ---------- Boot ----------
async function boot() {
  try {
    const cameFromRedirect = await handleRedirectIfPresent();
    if (cameFromRedirect || isLoggedIn()) {
      render();
    } else {
      renderLoginScreen();
    }
  } catch (err) {
    console.error(err);
    renderLoginScreen(err.message);
  }
}

function renderLoginScreen(errorMessage) {
  root.innerHTML = '';
  const screen = el(`
    <div class="login-screen">
      <button class="login-button">Mit Spotify verbinden</button>
      ${errorMessage ? `<p class="error">${escapeHtml(errorMessage)}</p>` : ''}
    </div>
  `);
  screen.querySelector('.login-button').addEventListener('click', startLogin);
  root.appendChild(screen);
}

boot();
