import 'mocha';
import { expect } from 'chai';

import { localStorage } from '../helpers/memoryStorage.mjs';
import IndexedDB from '../../build/indexeddb.js';
import LocalStorage from '../../build/localstorage.js';
import InMemoryStorage from '../../build/inmemorystorage.js';
import { RemoteStorage } from '../../build/remotestorage.js';
import { Sync } from '../../build/sync.js';
import config from '../../build/config.js';

/**
 * Minimal IndexedDB double shared by several "tabs". Requests and commits
 * complete asynchronously, like the real API.
 */
function createFakeDb (name, { failPuts = false, throwOnPut = false, throwOnAbort = false } = {}) {
  const rows = new Map();
  const db = {
    name,
    rows,
    failPuts,
    throwOnPut,
    throwOnAbort,
    transaction (stores, mode) {
      const tx = { oncomplete () {}, onerror () {}, onabort () {} };
      const pending = [];
      // Like the real API, aborting fires the abort event asynchronously.
      tx.abort = () => {
        if (db.throwOnAbort) { throw new Error('InvalidStateError'); }
        pending.length = 0;
        tx.aborted = true;
        setTimeout(() => tx.onabort(), 0);
      };
      tx.objectStore = () => ({
        get (path) {
          const req = {};
          pending.push(() => {
            const value = rows.get(path);
            req.onsuccess?.({ target: { result: value && structuredClone(value) } });
          });
          return req;
        },
        put (node) {
          if (db.throwOnPut) { throw new Error('DataCloneError'); }
          pending.push(() => rows.set(node.path, structuredClone(node)));
        },
        delete (path) { pending.push(() => rows.delete(path)); }
      });
      setTimeout(() => {
        if (tx.aborted) { return; }
        if (mode === 'readwrite' && db.failPuts) {
          tx.onerror();
          tx.onabort();
          return;
        }
        pending.forEach(run => run());
        tx.oncomplete();
      }, 0);
      return tx;
    }
  };
  return db;
}

/**
 * Pause the first `getNodes` call on `cache` that reads `path`, after it has
 * taken its snapshot, until `resume` is called.
 */
function pauseFirstRead (cache, path) {
  const getNodes = cache.getNodes.bind(cache);
  let reached, resume;
  const reachedP = new Promise(resolve => { reached = resolve; });
  const gate = new Promise(resolve => { resume = resolve; });
  let paused = false;
  cache.getNodes = async paths => {
    const snapshot = await getNodes(paths);
    if (!paused && paths.includes(path)) {
      paused = true;
      reached();
      await gate;
    }
    return snapshot;
  };
  return { reached: reachedP, resume, restore: () => { resume(); cache.getNodes = getNodes; } };
}

async function writeConcurrently (tabA, tabB) {
  const pause = pauseFirstRead(tabA, '/foo/');
  try {
    const a = tabA.put('/foo/a', 'from A', 'text/plain');
    await pause.reached;
    const b = tabB.put('/foo/b', 'from B', 'text/plain');
    // Let tab B read and write if nothing stops it.
    await new Promise(resolve => setTimeout(resolve, 5));
    pause.resume();
    await Promise.all([a, b]);
  } finally {
    pause.restore();
  }
}

describe('Updates from several tabs sharing one cache (#1437)', function () {
  let originalChangeEvents;

  before(function () {
    originalChangeEvents = config.changeEvents;
    config.changeEvents = { local: false, window: false, remote: false, conflict: false };
  });

  after(function () {
    config.changeEvents = originalChangeEvents;
  });

  describe('LocalStorage', function () {
    // Older Node.js versions lack navigator.locks.
    before(function () { if (!globalThis.navigator?.locks) { this.skip(); } });

    beforeEach(function () { localStorage.clear(); });
    afterEach(function () { localStorage.clear(); });

    it('keeps both tabs\' entries in a shared folder listing', async function () {
      const tabA = new LocalStorage();
      const tabB = new LocalStorage();

      await writeConcurrently(tabA, tabB);

      const nodes = await new LocalStorage().getNodes(['/foo/']);
      expect(nodes['/foo/'].local.itemsMap).to.deep.equal({ a: true, b: true });
    });
  });

  describe('IndexedDB', function () {
    // Older Node.js versions lack navigator.locks.
    before(function () { if (!globalThis.navigator?.locks) { this.skip(); } });

    it('keeps both tabs\' entries in a shared folder listing', async function () {
      const db = createFakeDb('rs-test-listing');
      const tabA = new IndexedDB(db);
      const tabB = new IndexedDB(db);

      await writeConcurrently(tabA, tabB);

      expect(db.rows.get('/foo/').local.itemsMap).to.deep.equal({ a: true, b: true });
    });

    it('reads a node another tab updated instead of its own committed copy', async function () {
      const db = createFakeDb('rs-test-stale');
      const tabA = new IndexedDB(db);
      const tabB = new IndexedDB(db);

      await tabB.put('/foo/b1', 'from B', 'text/plain');
      await tabA.put('/foo/a', 'from A', 'text/plain');
      await tabB.put('/foo/b2', 'from B', 'text/plain');

      expect(db.rows.get('/foo/').local.itemsMap).to.deep.equal({ b1: true, a: true, b2: true });
    });

    it('reports a failed commit and releases the lock', async function () {
      const db = createFakeDb('rs-test-failure', { failPuts: true });
      const tabA = new IndexedDB(db);
      const tabB = new IndexedDB(db);

      let error;
      await tabA.put('/foo/a', 'from A', 'text/plain').catch(e => { error = e; });
      expect(error).to.equal('transaction error');
      expect(tabA.putsRunning).to.equal(0);

      db.failPuts = false;
      // Would never settle if the failed commit kept the lock.
      await tabB.put('/foo/b', 'from B', 'text/plain');
      await tabA.put('/foo/c', 'from A', 'text/plain');

      // Tab A must not reuse its uncommitted snapshot of the folder.
      expect(db.rows.get('/foo/').local.itemsMap).to.deep.equal({ b: true, c: true });
    });

    [false, true].forEach(throwOnAbort => {
      it(`reports a put that throws synchronously${throwOnAbort ? ', even if abort throws' : ''}`, async function () {
        const db = createFakeDb('rs-test-throw', { throwOnPut: true, throwOnAbort });
        const tab = new IndexedDB(db);

        let error;
        await tab.put('/foo/a', 'from A', 'text/plain').catch(e => { error = e; });
        expect(error?.message).to.equal('DataCloneError');
        expect(tab.putsRunning).to.equal(0);

        db.throwOnPut = false;
        await tab.put('/foo/b', 'from A', 'text/plain');
        expect(db.rows.get('/foo/').local.itemsMap).to.deep.equal({ b: true });
      });
    });

    it('reports a commit that failed before anyone waited for it', async function () {
      const db = createFakeDb('rs-test-early-failure', { failPuts: true });
      const tab = new IndexedDB(db);

      await tab.setNodes({ '/foo/a': { path: '/foo/a', local: { body: 'a' } } });
      await new Promise(resolve => setTimeout(resolve, 5));

      let error;
      await tab.waitForCommit().catch(e => { error = e; });
      expect(error).to.equal('transaction error');
      // The error is reported once.
      await tab.waitForCommit();
    });

    it('keeps the update\'s own error when its commit fails too', async function () {
      const db = createFakeDb('rs-test-masked-error', { failPuts: true });
      const tab = new IndexedDB(db);

      let error;
      await tab.withLocalUpdate(async () => {
        await tab.setNodes({ '/foo/a': { path: '/foo/a', local: { body: 'a' } } });
        throw new Error('session ended');
      }).catch(e => { error = e; });

      expect(error?.message).to.equal('session ended');
      expect(tab.putsRunning).to.equal(0);
    });
  });

  describe('without the Web Locks API', function () {
    let descriptor;

    beforeEach(function () {
      descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
      Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
    });

    afterEach(function () {
      if (descriptor) {
        Object.defineProperty(globalThis, 'navigator', descriptor);
      } else {
        delete globalThis.navigator;
      }
    });

    it('still serializes updates within one tab', async function () {
      const db = createFakeDb('rs-test-no-locks');
      const tab = new IndexedDB(db);

      await Promise.all([
        tab.put('/foo/a', 'a', 'text/plain'),
        tab.put('/foo/b', 'b', 'text/plain')
      ]);
      await new Promise(resolve => setTimeout(resolve, 5));

      expect(db.rows.get('/foo/').local.itemsMap).to.deep.equal({ a: true, b: true });
    });

    it('reports a failed commit', async function () {
      const db = createFakeDb('rs-test-no-locks-failure', { failPuts: true });
      const tab = new IndexedDB(db);

      const changes = [];
      tab.onDiff(path => changes.push(path));

      let error;
      await tab.put('/foo/a', 'a', 'text/plain').catch(e => { error = e; });
      expect(error).to.equal('transaction error');
      // Nothing was saved, so nothing is announced.
      expect(changes).to.deep.equal([]);
    });

    it('does not announce a flush that failed to commit', async function () {
      const db = createFakeDb('rs-test-no-locks-flush-failure');
      const tab = new IndexedDB(db);
      await tab.setNodes({
        '/foo/a': { path: '/foo/a', common: { body: 'old' }, local: { body: 'new' } }
      });
      await tab.waitForCommit();

      const changes = [];
      tab.on('change', change => changes.push(change));
      db.failPuts = true;

      const changeEvents = config.changeEvents;
      config.changeEvents = { ...changeEvents, local: true };
      let error;
      try {
        await tab.flush('/foo/a').catch(e => { error = e; });
      } finally {
        config.changeEvents = changeEvents;
      }
      expect(error).to.equal('transaction error');
      expect(changes).to.deep.equal([]);
    });
  });
});

describe('Remote changes in several tabs (#1474)', function () {
  beforeEach(function (done) {
    this.originalCache = config.cache;
    this.rs = new RemoteStorage({ cache: true });
    this.rs.on('features-loaded', () => {
      this.db = createFakeDb('rs-test-remote-changes');
      this.useCache = (local) => {
        this.messages = [];
        local.broadcastChannel = {
          postMessage: change => this.messages.push({ change, saved: this.db.rows.get(change.path)?.common.body })
        };
        this.rs.local = local;
        this.rs.sync = new Sync(this.rs);
        this.rs.sync.doTasks = () => {};
      };
      this.rs.syncStopped = true;
      this.rs.access.claim('foo', 'rw');
      this.rs.caching.enable('/foo/');
      this.receive = (path, body, revision, statusCode = 200) => this.rs.sync.handleResponse(
        path, 'get', { statusCode, body, revision, contentType: 'text/plain' }
      );
      this.useCache(new IndexedDB(this.db));
      done();
    });
  });

  afterEach(function () {
    Sync._rs_cleanup(this.rs);
    config.cache = this.originalCache;
  });

  it('broadcasts a new, updated and deleted document once it is saved', async function () {
    await this.receive('/foo/doc', 'one', '1');
    await this.receive('/foo/doc', 'two', '2');
    await this.receive('/foo/doc', undefined, undefined, 404);

    expect(this.messages.map(({ change, saved }) => [change.origin, change.path, change.oldValue, change.newValue, saved]))
      .to.deep.equal([
        ['remote', '/foo/doc', undefined, 'one', 'one'],
        ['remote', '/foo/doc', 'one', 'two', 'two'],
        ['remote', '/foo/doc', 'two', undefined, undefined]
      ]);
  });

  it('does not broadcast a change that could not be saved', async function () {
    this.db.failPuts = true;
    let error;
    await this.receive('/foo/doc', 'one', '1').catch(e => { error = e; });

    expect(error).to.equal('transaction error');
    expect(this.messages).to.deep.equal([]);
  });

  it('does not broadcast conflicts', async function () {
    await this.receive('/foo/doc', 'one', '1');
    await this.rs.local.put('/foo/doc', 'mine', 'text/plain');
    this.messages = [];
    await this.receive('/foo/doc', 'theirs', '2');

    expect(this.messages).to.deep.equal([]);
  });

  it('does not broadcast when tabs do not share the cache', async function () {
    this.useCache(new InMemoryStorage());
    await this.receive('/foo/doc', 'one', '1');

    expect(this.messages).to.deep.equal([]);
  });
});
