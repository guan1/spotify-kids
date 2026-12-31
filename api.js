const API_BASE = 'https://api.spotify.com/v1';

async function apiFetch(path, options = {}, isRetry = false) {
  const token = await getValidAccessToken();
  const res = await fetch(API_BASE + path, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.headers || {})
    }
  });

  if (res.status === 429 && !isRetry) {
    // Spotify never sets Access-Control-Expose-Headers, so Retry-After is
    // structurally unreadable from browser JS on this cross-origin request
    // (visible in devtools' Network tab, but not via fetch()'s Headers) —
    // there's no client-only way to show the real retry time here.
    const body = await res.json().catch(() => ({}));
    if (body.error?.reason === 'QUOTA_EXCEEDED') {
      // A hard per-account daily/hourly ceiling, not a short burst limit —
      // retrying immediately would just fail again and waste another call.
      throw new Error('Spotify-Limit für heute erreicht. Bitte später erneut versuchen.');
    }
    await new Promise(resolve => setTimeout(resolve, 2000));
    return apiFetch(path, options, true);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const err = new Error(`Spotify API ${res.status} on ${path}: ${text}`);
    err.status = res.status;
    throw err;
  }
  if (res.status === 204) return null;
  return res.json();
}

async function getPlaylist(playlistId) {
  return apiFetch(`/playlists/${playlistId}?fields=id,name,images`);
}

// No 'fields' filter here — that query param is only documented for
// playlist endpoints; untested elsewhere and not worth the risk.
async function getArtist(artistId) {
  return apiFetch(`/artists/${artistId}`);
}

// Every album by this artist is one "story". Public catalog data — no
// ownership restriction, unlike playlist track contents.
async function getArtistAlbums(artistId) {
  const albums = [];
  // Back-catalog audio dramas aren't tagged consistently — the same kind
  // of multi-track episode can be classified as either "album" or
  // "single" on Spotify, and asking for "album" alone silently drops
  // whichever episodes happen to be tagged "single".
  let url = `/artists/${artistId}/albums?limit=10&include_groups=album,single`;
  while (url) {
    const page = await apiFetch(url);
    albums.push(...page.items);
    url = page.next ? page.next.replace(API_BASE, '') : null;
  }
  // The same episode could in principle show up under both tags — keep
  // one entry per title.
  const seen = new Set();
  const deduped = albums.filter(album => {
    if (seen.has(album.name)) return false;
    seen.add(album.name);
    return true;
  });
  // Oldest (episode 1) first.
  deduped.sort((a, b) => (a.release_date || '').localeCompare(b.release_date || ''));
  return deduped;
}

// Follows pagination to return every track on the album, in order.
async function getAlbumTracks(albumId) {
  const tracks = [];
  let url = `/albums/${albumId}/tracks?limit=50`;
  while (url) {
    const page = await apiFetch(url);
    tracks.push(...page.items);
    url = page.next ? page.next.replace(API_BASE, '') : null;
  }
  return tracks;
}

async function getShow(showId) {
  return apiFetch(`/shows/${showId}`);
}

// Every episode of this show is one "story". Public catalog data — no
// ownership restriction, unlike playlist items. Each episode already
// carries its own playable URI, so no further per-story lookup is needed.
async function getShowEpisodes(showId) {
  const episodes = [];
  let url = `/shows/${showId}/episodes?limit=50`;
  while (url) {
    const page = await apiFetch(url);
    episodes.push(...page.items);
    url = page.next ? page.next.replace(API_BASE, '') : null;
  }
  // Oldest (episode 1) first.
  episodes.sort((a, b) => (a.release_date || '').localeCompare(b.release_date || ''));
  return episodes;
}

async function startPlayback(deviceId, uris, offsetIndex = 0, positionMs = 0) {
  // offset/position_ms are only added when actually needed (a cross-chapter
  // seek or a stall recovery) — the plain-uris shape below is the one
  // that's been confirmed working for every normal story start.
  const body = { uris };
  if (offsetIndex) body.offset = { position: offsetIndex };
  if (positionMs) body.position_ms = positionMs;
  await apiFetch(`/me/player/play?device_id=${deviceId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

// Confirmed working: episode URIs in the plain `uris` array silently
// no-op (github.com/thelinmichael/spotify-web-api-node#365), but `offset`
// is documented as valid whenever context_uri is a playlist — and
// playlists can hold episode items. Playing a public playlist as a
// context doesn't require owning/collaborating on it (unlike *reading*
// its items via the API, which does) — the same way any Spotify user can
// hit play on someone else's shared playlist link. This targets a
// specific episode without ever reading the playlist itself; metadata
// comes from getShowEpisodes instead.
async function startPlaybackAtOffset(deviceId, contextUri, offsetUri, positionMs = 0) {
  const body = { context_uri: contextUri, offset: { uri: offsetUri } };
  if (positionMs) body.position_ms = positionMs;
  await apiFetch(`/me/player/play?device_id=${deviceId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}
