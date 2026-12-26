import "mocha";
import { expect } from "chai";
import sinon from "sinon";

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

  describe("._rs_cleanup", () => {
    function createDb({ autoComplete = true } = {}) {
      const stores = {
        nodes: new Map([["/foo/", { path: "/foo/" }]]),
        changes: new Map([["/foo/", { path: "/foo/" }]])
      };
      const events = [];
      let completeTransaction;
      const db = {
        name: "remotestorage",
        stores,
        events,
        close: sinon.spy(() => events.push("close")),
        transaction(names, mode) {
          events.push(`transaction:${mode}:${names.join(",")}`);
          const tx = {};
          tx.objectStore = (name) => ({
            clear() {
              stores[name].clear();
              events.push(`clear:${name}`);
            }
          });
          setTimeout(() => {
            if (autoComplete && tx.oncomplete) { tx.oncomplete(); }
          }, 0);
          completeTransaction = () => tx.oncomplete();
          return tx;
        }
      };
      return { db, completeTransaction: () => completeTransaction() };
    }

    it("empties both object stores before closing and deleting the database", async () => {
      const { db, completeTransaction } = createDb({ autoComplete: false });
      let deleteRequest;
      globalThis.indexedDB = {
        deleteDatabase(name) {
          db.events.push(`delete:${name}`);
          deleteRequest = {};
          return deleteRequest;
        }
      };
      const rs = { local: new IndexedDB(db), _emit: sinon.spy() };

      const cleanup = IndexedDB._rs_cleanup(rs);
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(db.events).to.deep.equal([
        "transaction:readwrite:nodes,changes",
        "clear:nodes",
        "clear:changes"
      ]);
      expect(db.close.called).to.equal(false);
      expect(deleteRequest).to.equal(undefined);

      completeTransaction();
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(db.close.calledOnce).to.equal(true);
      expect(db.stores.nodes.size).to.equal(0);
      expect(db.stores.changes.size).to.equal(0);
      expect(db.events.slice(3)).to.deep.equal(["close", "delete:remotestorage"]);

      deleteRequest.onsuccess();
      await cleanup;
    });

    it("empties the cache before a delete that fails", async () => {
      sinon.stub(console, "error");
      const { db } = createDb();
      const deleteRequest = {};
      globalThis.indexedDB = {
        deleteDatabase() {
          db.events.push("delete");
          setTimeout(() => deleteRequest.onerror(new Event("error")), 0);
          return deleteRequest;
        }
      };
      const rs = { local: new IndexedDB(db), _emit: sinon.spy() };

      // A failed delete does not settle cleanup() without #1442; only assert
      // that the cache was cleared before the delete was attempted.
      IndexedDB._rs_cleanup(rs);
      await new Promise(resolve => setTimeout(resolve, 20));

      expect(db.stores.nodes.size).to.equal(0);
      expect(db.stores.changes.size).to.equal(0);
      expect(db.close.calledOnce).to.equal(true);
      expect(db.events).to.deep.equal([
        "transaction:readwrite:nodes,changes",
        "clear:nodes",
        "clear:changes",
        "close",
        "delete"
      ]);
    });
  });
});
