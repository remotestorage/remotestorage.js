import "mocha";
import { expect } from "chai";
import sinon from "sinon";

import { BaseClient } from "../../build/baseclient.js";
import IndexedDB from "../../build/indexeddb.js";

function createObjectStoreNames(stores) {
  return {
    contains(name) {
      return stores.has(name);
    }
  };
}

describe("IndexedDB", () => {
  let originalIndexedDB;

  beforeEach(() => {
    originalIndexedDB = globalThis.indexedDB;
  });

  afterEach(() => {
    globalThis.indexedDB = originalIndexedDB;
    sinon.restore();
  });

  describe(".open", () => {
    it("creates missing object stores during upgrades regardless of old version", (done) => {
      const stores = new Set();
      const db = {
        objectStoreNames: createObjectStoreNames(stores),
        createObjectStore(name) {
          stores.add(name);
        }
      };
      const request = { result: db };

      globalThis.indexedDB = {
        open() {
          return request;
        }
      };

      IndexedDB.open("remotestorage", (err, openedDb) => {
        expect(err).to.equal(null);
        expect(openedDb).to.equal(db);
        expect(stores.has("nodes")).to.equal(true);
        expect(stores.has("changes")).to.equal(true);
        done();
      });

      request.onupgradeneeded({
        oldVersion: 1,
        newVersion: 2
      });
      request.onsuccess();
    });

    it("closes a database with missing object stores before deleting it", () => {
      const close = sinon.spy();
      const stores = new Set(["changes"]);
      const db = {
        objectStoreNames: createObjectStoreNames(stores),
        close
      };
      const openRequest = { result: db };
      const deleteRequest = {};

      globalThis.indexedDB = {
        open() {
          return openRequest;
        },

        deleteDatabase() {
          expect(close.calledOnce).to.equal(true);
          return deleteRequest;
        }
      };

      IndexedDB.open("remotestorage", () => {});

      openRequest.onsuccess();

      expect(close.calledOnce).to.equal(true);
      expect(deleteRequest.onblocked).to.be.a("function");
    });
  });

  describe("reading many documents", () => {
    let rows, db, idb;

    const doc = (path, value) => ({
      path,
      common: { body: JSON.stringify({ value }), contentType: "application/json" }
    });

    // Like the real API, a transaction rejects requests after its tick.
    function transaction() {
      const tx = {};
      const requests = [];
      let active = true;
      tx.objectStore = () => ({
        get(path) {
          if (!active) { throw new Error("TransactionInactiveError"); }
          const request = {};
          requests.push(() => request.onsuccess({ target: { result: structuredClone(rows[path]) } }));
          return request;
        }
      });
      setTimeout(() => {
        active = false;
        requests.forEach(run => run());
        tx.oncomplete();
      }, 0);
      return tx;
    }

    beforeEach(() => {
      const itemsMap = {};
      rows = { "/foo/": { path: "/foo/", common: { itemsMap } } };
      for (let i = 0; i < 20; i++) {
        itemsMap[`doc${i}`] = { ETag: `"${i}"` };
        rows[`/foo/doc${i}`] = doc(`/foo/doc${i}`, i);
      }
      db = { name: "test", transaction: sinon.spy(transaction) };
      idb = new IndexedDB(db);
    });

    it("uses one transaction for all documents returned by getAll", async () => {
      const storage = { get: (path, maxAge) => idb.get(path, maxAge), onChange() {} };
      idb.changesRunning["/foo/doc0"] = doc("/foo/doc0", "running");
      idb.changesQueued["/foo/doc1"] = doc("/foo/doc1", "queued");

      const items = await new BaseClient(storage, "/foo/").getAll("", false);

      expect(Object.keys(items)).to.have.lengthOf(20);
      expect(items.doc0).to.deep.equal({ value: "running" });
      expect(items.doc1).to.deep.equal({ value: "queued" });
      expect(items.doc19).to.deep.equal({ value: 19 });
      // One for the folder listing, one for its documents
      expect(db.transaction.callCount).to.equal(2);
    });

    it("opens a new transaction for reads in a later tick", async () => {
      await idb.getNodes(["/foo/doc0"]);
      const nodes = await idb.getNodes(["/foo/doc1"]);

      expect(nodes["/foo/doc1"]).to.deep.equal(rows["/foo/doc1"]);
      expect(db.transaction.callCount).to.equal(2);
    });
  });
});
