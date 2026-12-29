import 'mocha';
import { expect } from 'chai';
import sinon from 'sinon';

import '../helpers/memoryStorage.mjs';
import IndexedDB from '../../build/indexeddb.js';
import { RemoteStorage } from '../../build/remotestorage.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushAsync() {
  // Let promise callbacks run, then let any `setTimeout(0)` scheduled by
  // `featureDone()` fire, then flush microtasks once more.
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function trackFeaturesLoaded(rs) {
  let count = 0;
  let resolveLoaded;
  const loaded = new Promise((resolve) => {
    resolveLoaded = resolve;
  });
  rs.on('features-loaded', () => {
    count++;
    resolveLoaded();
  });
  return {
    loaded,
    get count() {
      return count;
    }
  };
}

function indexedDBFeatures(rs) {
  return rs.features.filter((feature) => feature.name === 'IndexedDB');
}

describe('Features', function () {
  afterEach(function () {
    sinon.restore();
  });

  function stubInitDeferreds() {
    const initDeferreds = [];
    sinon.stub(IndexedDB, '_rs_supported').callsFake(() => true);
    sinon.stub(IndexedDB, '_rs_init').callsFake(() => {
      const d = deferred();
      initDeferreds.push(d);
      return d.promise;
    });
    sinon.stub(IndexedDB, '_rs_cleanup').callsFake(() => undefined);
    return initDeferreds;
  }

  function stubSupportedDeferreds() {
    const supportedDeferreds = [];
    const initDeferreds = [];
    sinon.stub(IndexedDB, '_rs_supported').callsFake(() => {
      const d = deferred();
      supportedDeferreds.push(d);
      return d.promise;
    });
    sinon.stub(IndexedDB, '_rs_init').callsFake(() => {
      const d = deferred();
      initDeferreds.push(d);
      return d.promise;
    });
    sinon.stub(IndexedDB, '_rs_cleanup').callsFake(() => undefined);
    return { supportedDeferreds, initDeferreds };
  }

  describe('stale feature initialization', function () {
    it('ignores a stale _rs_init resolution after disconnect()', async function () {
      const initDeferreds = stubInitDeferreds();

      const rs = new RemoteStorage();
      const tracker = trackFeaturesLoaded(rs);
      expect(initDeferreds).to.have.lengthOf(1);

      rs.disconnect();
      expect(initDeferreds).to.have.lengthOf(2);

      initDeferreds[0].resolve();
      await flushAsync();

      expect(tracker.count).to.equal(0);
      expect(indexedDBFeatures(rs)).to.have.lengthOf(0);

      initDeferreds[1].resolve();
      await tracker.loaded;

      expect(tracker.count).to.equal(1);
      expect(indexedDBFeatures(rs)).to.have.lengthOf(1);
    });

    it('ignores a stale _rs_init rejection after disconnect()', async function () {
      const initDeferreds = stubInitDeferreds();

      const rs = new RemoteStorage();
      const tracker = trackFeaturesLoaded(rs);

      rs.disconnect();

      initDeferreds[0].reject(new Error('stale init failure'));
      await flushAsync();

      expect(tracker.count).to.equal(0);
      expect(indexedDBFeatures(rs)).to.have.lengthOf(0);

      initDeferreds[1].resolve();
      await tracker.loaded;

      expect(tracker.count).to.equal(1);
      expect(indexedDBFeatures(rs)).to.have.lengthOf(1);
    });

    it('ignores a stale _rs_supported resolution after disconnect()', async function () {
      const { supportedDeferreds, initDeferreds } = stubSupportedDeferreds();

      const rs = new RemoteStorage();
      const tracker = trackFeaturesLoaded(rs);
      expect(supportedDeferreds).to.have.lengthOf(1);

      rs.disconnect();
      expect(supportedDeferreds).to.have.lengthOf(2);

      supportedDeferreds[0].resolve();
      await flushAsync();
      // On unfixed code the stale resolution starts a stale init; settle it
      // if present so the early `features-loaded` can fire and be observed.
      if (initDeferreds.length > 0) {
        initDeferreds[initDeferreds.length - 1].resolve();
      }
      await flushAsync();

      expect(tracker.count).to.equal(0);
      expect(indexedDBFeatures(rs)).to.have.lengthOf(0);

      supportedDeferreds[1].resolve();
      await flushAsync();
      initDeferreds[initDeferreds.length - 1].resolve();
      await tracker.loaded;

      expect(tracker.count).to.equal(1);
      expect(indexedDBFeatures(rs)).to.have.lengthOf(1);
    });

    it('ignores a stale _rs_supported rejection after disconnect()', async function () {
      const { supportedDeferreds, initDeferreds } = stubSupportedDeferreds();

      const rs = new RemoteStorage();
      const tracker = trackFeaturesLoaded(rs);

      rs.disconnect();

      supportedDeferreds[0].reject(new Error('stale supported failure'));
      await flushAsync();

      expect(tracker.count).to.equal(0);
      expect(indexedDBFeatures(rs)).to.have.lengthOf(0);

      supportedDeferreds[1].resolve();
      await flushAsync();
      initDeferreds[initDeferreds.length - 1].resolve();
      await tracker.loaded;

      expect(tracker.count).to.equal(1);
      expect(indexedDBFeatures(rs)).to.have.lengthOf(1);
    });
  });
});
