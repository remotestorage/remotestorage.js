import 'mocha';
import { expect } from 'chai';

import { localStorage } from '../helpers/memoryStorage.mjs';
import LocalStorage from '../../build/localstorage.js';
import { RemoteStorage } from '../../build/remotestorage.js';

const NODES_PREFIX = 'remotestorage:cache:nodes:';
const CHANGES_PREFIX = 'remotestorage:cache:changes:';
const WIRECLIENT_SETTINGS_KEY = 'remotestorage:wireclient';

function seedCache() {
  localStorage.setItem(
    NODES_PREFIX + 'notes/private.txt',
    JSON.stringify({ path: 'notes/private.txt', local: { body: 'A_ONLY' } })
  );
  localStorage.setItem(
    CHANGES_PREFIX + 'notes/private.txt',
    JSON.stringify({ path: 'notes/private.txt', action: 'push' })
  );
}

// Store a connected WireClient session so the next RemoteStorage() starts as a
// restored session and emits `ready`/`connected` during feature loading.
function seedSession() {
  localStorage.setItem(WIRECLIENT_SETTINGS_KEY, JSON.stringify({
    userAddress: 'user@example.com',
    href: 'https://storage.example.com/user/',
    storageApi: 'draft-dejong-remotestorage-02',
    token: 'access-token'
  }));
}

describe('LocalStorage', function() {
  beforeEach(function() {
    localStorage.clear();
  });

  afterEach(function() {
    localStorage.clear();
  });

  describe('_rs_cleanup', function() {
    it('removes remoteStorage cache keys', function() {
      seedCache();

      LocalStorage._rs_cleanup();

      expect(localStorage.getItem(NODES_PREFIX + 'notes/private.txt')).to.be.null;
      expect(localStorage.getItem(CHANGES_PREFIX + 'notes/private.txt')).to.be.null;
    });

    it('leaves unrelated cache values untouched', function() {
      localStorage.setItem('unrelated', 'keep-me');
      localStorage.setItem(NODES_PREFIX + 'notes/private.txt', JSON.stringify({ path: 'notes/private.txt' }));

      LocalStorage._rs_cleanup();

      expect(localStorage.getItem('unrelated')).to.equal('keep-me');
      expect(localStorage.getItem(NODES_PREFIX + 'notes/private.txt')).to.be.null;
    });

    it('leaves unrelated entries with numeric names untouched', function() {
      localStorage.setItem('0', 'keep-zero');
      localStorage.setItem('1', 'keep-one');
      localStorage.setItem(NODES_PREFIX + 'notes/private.txt', JSON.stringify({ path: 'notes/private.txt' }));

      LocalStorage._rs_cleanup();

      expect(localStorage.getItem('0')).to.equal('keep-zero');
      expect(localStorage.getItem('1')).to.equal('keep-one');
      expect(localStorage.getItem(NODES_PREFIX + 'notes/private.txt')).to.be.null;
    });
  });

  describe('disconnect() integration', function() {
    it('removes the cache entries when disconnect() is called', async function() {
      const rs = new RemoteStorage();
      await new Promise((resolve) => rs.on('features-loaded', resolve));
      expect(rs.local).to.be.an.instanceOf(LocalStorage);

      seedCache();
      localStorage.setItem('unrelated', 'keep-me');

      await new Promise((resolve) => {
        rs.on('disconnected', resolve);
        rs.disconnect();
      });

      expect(localStorage.getItem(NODES_PREFIX + 'notes/private.txt')).to.be.null;
      expect(localStorage.getItem(CHANGES_PREFIX + 'notes/private.txt')).to.be.null;
      expect(localStorage.getItem('unrelated')).to.equal('keep-me');
    });

    it('removes the cache entries when disconnecting from a ready handler', async function() {
      // A restored session: the stored WireClient settings make the remote
      // connected, so `ready` fires during feature loading.
      seedSession();
      seedCache();
      localStorage.setItem('unrelated', 'keep-me');

      const rs = new RemoteStorage();
      let disconnected = false;

      await new Promise((resolve) => {
        rs.on('ready', () => {
          if (disconnected) { return; }
          disconnected = true;
          rs.on('disconnected', resolve);
          rs.disconnect();
        });
      });

      expect(localStorage.getItem(NODES_PREFIX + 'notes/private.txt')).to.be.null;
      expect(localStorage.getItem(CHANGES_PREFIX + 'notes/private.txt')).to.be.null;
      expect(localStorage.getItem('unrelated')).to.equal('keep-me');
    });

    it('removes the cache entries when disconnecting from a connected handler', async function() {
      seedSession();
      seedCache();
      localStorage.setItem('unrelated', 'keep-me');

      const rs = new RemoteStorage();
      let disconnected = false;

      await new Promise((resolve) => {
        rs.on('connected', () => {
          if (disconnected) { return; }
          disconnected = true;
          rs.on('disconnected', resolve);
          rs.disconnect();
        });
      });

      expect(localStorage.getItem(NODES_PREFIX + 'notes/private.txt')).to.be.null;
      expect(localStorage.getItem(CHANGES_PREFIX + 'notes/private.txt')).to.be.null;
      expect(localStorage.getItem('unrelated')).to.equal('keep-me');
    });

    it('emits ready again after disconnecting from a ready handler', async function() {
      seedSession();

      const rs = new RemoteStorage();
      let firstReady = true;
      let resolveSecondReady;
      const secondReady = new Promise((resolve) => { resolveSecondReady = resolve; });

      rs.on('ready', () => {
        if (firstReady) {
          firstReady = false;
          rs.disconnect();
          // `disconnect()` clears the stored credentials, so the fresh session
          // starts anonymous. Reconnect it once it has loaded, proving that
          // `ready` still fires after the re-initialization.
          rs.on('features-loaded', () => {
            rs.remote.configure({
              userAddress: 'user@example.com',
              href: 'https://storage.example.com/user/',
              storageApi: 'draft-dejong-remotestorage-02',
              token: 'access-token'
            });
          });
        } else {
          resolveSecondReady();
        }
      });

      const result = await Promise.race([
        secondReady.then(() => 'ready-again'),
        new Promise((resolve) => setTimeout(() => resolve('timeout'), 1000))
      ]);

      expect(result).to.equal('ready-again');
    });

    it('settles an operation queued before ready when disconnecting from a ready handler', async function() {
      seedSession();

      const rs = new RemoteStorage();
      // Queued on the pending get/put/delete wrappers before the features load.
      const queued = rs.get('/notes/private.txt');
      let disconnected = false;

      await new Promise((resolve) => {
        rs.on('ready', () => {
          if (disconnected) { return; }
          disconnected = true;
          rs.disconnect();
          resolve();
        });
      });

      // The stale `featuresLoaded()` must not drain the pending queue into the
      // newly installed pending wrappers, or this promise would never settle.
      const result = await Promise.race([
        queued.then(() => 'settled', () => 'settled'),
        new Promise((resolve) => setTimeout(() => resolve('pending'), 100))
      ]);

      expect(result).to.equal('settled');
    });

    it('settles a queued operation when disconnect cleanup is asynchronous', async function() {
      seedSession();

      const rs = new RemoteStorage();
      const queued = rs.get('/notes/private.txt');
      let disconnected = false;

      await new Promise((resolve) => {
        rs.on('ready', () => {
          if (disconnected) { return; }
          disconnected = true;
          // Simulate an async backend cleanup (e.g. IndexedDB), which defers
          // `_init()` — and its generation bump — past this synchronous
          // `featuresLoaded()` invocation.
          rs._cleanups.push(() => new Promise((r) => setTimeout(r, 20)));
          rs.disconnect();
          resolve();
        });
      });

      const result = await Promise.race([
        queued.then(() => 'settled', () => 'settled'),
        new Promise((resolve) => setTimeout(() => resolve('pending'), 300))
      ]);

      expect(result).to.equal('settled');
    });
  });

  describe('featuresLoaded() generation guard', function() {
    it('captures the generation at scheduling time, not when the timer fires', async function() {
      const rs = new RemoteStorage();
      await new Promise((resolve) => rs.on('features-loaded', resolve));

      // Intercept the (re-)scheduled run and record the generation it carries.
      const scheduled = [];
      rs.featuresLoaded = (generation) => { scheduled.push(generation); };

      // Simulate the "all features done" edge under a known generation.
      rs.featureModules = { Only: {} };
      rs.featuresDone = 0;
      rs._initGeneration = 7;

      rs.featureDone();
      // A disconnect() lands before the scheduled timer fires. Reading the
      // generation at fire time would make the stale run think it is current.
      rs._initGeneration = 99;

      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(scheduled).to.deep.equal([7]);
    });
  });
});
