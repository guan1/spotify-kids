// Thin wrapper around the Spotify Web Playback SDK.
// Must be created/connected from within a user gesture (a tap) on iOS.
class SpotifyPlayerController {
  constructor() {
    this.player = null;
    this.deviceId = null;
    this.onStateChange = () => {};
    this._connectPromise = null;
    this._deviceWaiters = [];
  }

  // Loads the SDK script once and resolves when window.onSpotifyWebPlaybackSDKReady fires.
  static loadSdk() {
    if (window.__sdkLoadPromise) return window.__sdkLoadPromise;
    window.__sdkLoadPromise = new Promise((resolve, reject) => {
      window.onSpotifyWebPlaybackSDKReady = resolve;
      const script = document.createElement('script');
      script.src = 'https://sdk.scdn.co/spotify-player.js';
      script.onerror = () => {
        // A failed load must not permanently wedge every future attempt —
        // clear the cached promise so the next connect() tries again.
        window.__sdkLoadPromise = null;
        script.remove();
        reject(new Error('Spotify SDK konnte nicht geladen werden.'));
      };
      document.head.appendChild(script);
    });
    return window.__sdkLoadPromise;
  }

  async connect() {
    if (this._connectPromise) return this._connectPromise;

    // Assigned synchronously, before the first await below, so a second
    // connect() call that comes in while this one is still loading the SDK
    // sees it immediately and shares it, instead of racing ahead to create
    // its own second Spotify.Player.
    const promise = this._establishConnection();
    this._connectPromise = promise;

    try {
      return await promise;
    } catch (err) {
      // Only clean up if nothing has since replaced this attempt with a
      // newer one (e.g. a retry started by a different caller).
      if (this._connectPromise === promise) {
        this.player?.disconnect();
        this.player = null;
        this._connectPromise = null;
      }
      throw err;
    }
  }

  async _establishConnection() {
    await SpotifyPlayerController.loadSdk();

    return new Promise((resolve, reject) => {
      let settled = false;
      // 'ready' can simply never fire (bad network, SDK bug) — without a
      // bound here, connect() hangs forever and waitForDevice()'s own
      // timeout never even gets reached, since it's only awaited after
      // connect() resolves.
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('Spotify-Gerät antwortet nicht. Bitte nochmal versuchen.'));
      }, 15000);
      const settle = (fn, arg) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(arg);
      };

      this.player = new Spotify.Player({
        name: 'SpotifyKids',
        getOAuthToken: cb => getValidAccessToken().then(cb),
        volume: 0.8
      });

      this.player.addListener('ready', ({ device_id }) => {
        this.deviceId = device_id;
        this._deviceWaiters.forEach(fn => fn(device_id));
        this._deviceWaiters = [];
        settle(resolve, device_id);
      });

      this.player.addListener('not_ready', () => {
        this.deviceId = null;
      });

      this.player.addListener('initialization_error', ({ message }) => settle(reject, new Error(message)));
      this.player.addListener('authentication_error', ({ message }) => settle(reject, new Error(message)));
      this.player.addListener('account_error', ({ message }) => settle(reject, new Error('Spotify Premium is required: ' + message)));

      // Live for the lifetime of the controller, not just the first render's screen.
      this.player.addListener('player_state_changed', state => {
        if (state) this.onStateChange(state);
      });

      this.player.connect();
    });
  }

  // Resolves with the current device id, waiting for a fresh 'ready' event
  // if the device has dropped (e.g. after being backgrounded/idle). Bounded
  // — a device that's simply never coming back must not leave every caller
  // (initial start, the 404 retry below, cross-chapter seeks) waiting
  // forever; rejecting surfaces as the existing "Nochmal versuchen" error
  // screen / seek-revert / recovery-cleanup paths instead of a frozen UI.
  waitForDevice(timeoutMs = 15000) {
    if (this.deviceId) return Promise.resolve(this.deviceId);
    return new Promise((resolve, reject) => {
      let settled = false;
      const onReady = deviceId => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(deviceId);
      };
      this._deviceWaiters.push(onReady);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = this._deviceWaiters.indexOf(onReady);
        if (idx !== -1) this._deviceWaiters.splice(idx, 1);
        reject(new Error('Spotify-Gerät antwortet nicht. Bitte nochmal versuchen.'));
      }, timeoutMs);
    });
  }

  // isCurrent, when given, is checked right before every actual play PUT —
  // connect()/waitForDevice() can take seconds, and without this a user who
  // has already navigated away (back to the grid, or on to another story)
  // would still hear audio start underneath them once the call lands.
  async playUris(uris, offsetIndex = 0, positionMs = 0, isCurrent) {
    await this._playWithDeviceRetry(deviceId => startPlayback(deviceId, uris, offsetIndex, positionMs), isCurrent);
  }

  // Used for podcast-episode shows — see startPlaybackAtOffset in api.js.
  async playContextAtOffset(contextUri, offsetUri, positionMs = 0, isCurrent) {
    await this._playWithDeviceRetry(deviceId => startPlaybackAtOffset(deviceId, contextUri, offsetUri, positionMs), isCurrent);
  }

  async _playWithDeviceRetry(play, isCurrent) {
    await this.connect();
    const deviceId = await this.waitForDevice();
    if (isCurrent && !isCurrent()) return;
    try {
      await play(deviceId);
    } catch (err) {
      if (err.status !== 404) throw err;
      // Device dropped between connect and play — nudge the SDK to
      // re-establish it, then retry once.
      this.deviceId = null;
      this.player.connect();
      const freshDeviceId = await this.waitForDevice();
      if (isCurrent && !isCurrent()) return;
      await play(freshDeviceId);
    }
  }

  togglePlay() {
    return this.player?.togglePlay();
  }

  pause() {
    return this.player?.pause();
  }

  seek(positionMs) {
    return this.player?.seek(positionMs);
  }

  // Always a promise (never the bare `undefined` that `this.player?.…`
  // would give after disconnect()) — callers chain `.catch()` straight off
  // this, which throws instead of being caught if this isn't a promise.
  async getCurrentState() {
    return this.player?.getCurrentState();
  }

  // Nudges the SDK to re-establish the existing device after it's gone
  // stale, without tearing down and recreating the Player object —
  // recreating it from outside a user gesture risks iOS silently refusing
  // to grant audio again. Bounded: if no fresh 'ready' event shows up in
  // time, resolve anyway — the caller's own retry-on-404 path is the
  // ultimate fallback, and this must never hang forever.
  reconnect(timeoutMs = 5000) {
    const previousDeviceId = this.deviceId;
    this.deviceId = null;
    this.player?.connect();
    return new Promise(resolve => {
      let settled = false;
      const onReady = deviceId => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(deviceId);
      };
      this._deviceWaiters.push(onReady);
      // If the timeout wins, remove our own waiter rather than leaving it
      // in _deviceWaiters forever — over a multi-day session (this app is
      // designed to run for days without reload), each abandoned waiter
      // would otherwise sit there until a 'ready' event finally clears the
      // whole array, slowly accumulating.
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = this._deviceWaiters.indexOf(onReady);
        if (idx !== -1) this._deviceWaiters.splice(idx, 1);
        // No fresh 'ready' in time — restore whatever id we had rather
        // than leaving it permanently null. Not every reconnect() actually
        // gets a new 'ready' event even when the device is still fine, so
        // the old id may well still work; if it doesn't, the caller's own
        // retry-on-404 path (which now has its own bounded wait) takes it
        // from there instead of this hanging forever.
        this.deviceId = previousDeviceId;
        if (previousDeviceId) {
          // Wake anyone else who called waitForDevice() while we were
          // waiting (e.g. a story picked right after a "back" tap) —
          // otherwise they'd sit there for their own full timeout even
          // though the device was fine the whole time.
          const waiting = this._deviceWaiters;
          this._deviceWaiters = [];
          waiting.forEach(fn => fn(previousDeviceId));
        }
        resolve(previousDeviceId);
      }, timeoutMs);
    });
  }

  disconnect() {
    this.player?.disconnect();
    this.player = null;
    this.deviceId = null;
    this._connectPromise = null;
    this._deviceWaiters = [];
  }
}
