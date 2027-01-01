import "mocha";
import * as chai from "chai";
import { expect } from "chai";
import chaiAsPromised from "chai-as-promised";
import sinon from "sinon";

import InMemoryStorage from "../../build/inmemorystorage.js";
import { RemoteStorage } from "../../build/remotestorage.js";
import { Sync } from "../../build/sync.js";
import FakeAccess from "../helpers/fake-access.mjs";
import UnauthorizedError from "./build/unauthorized-error.js";

chai.use(chaiAsPromised);

describe("Sync", function() {
  beforeEach(function(done) {
    this.original = {};
    this.rs = new RemoteStorage();
    Object.defineProperty(this.rs, "access", {
      value: new FakeAccess(),
      writable: true,
      configurable: true
    });

    this.rs.on("features-loaded", () => {
      this.rs._handlers["connected"] = [];
      this.rs.local = new InMemoryStorage();
      this.rs.syncStopped = true;
      this.rs.sync = new Sync(this.rs);
      this.original.doTasks = this.rs.sync.doTasks;
      this.rs.sync.doTasks = () => { return true; };
      done();
    });
  });

  afterEach(function() {
    if (this.rs.sync) { Sync._rs_cleanup(this.rs); }
    this.rs = undefined;
    sinon.reset();
  });

  describe(".rs_init", function() {
    it("sets up sync when RS instance is ready", function(done) {
      let setupSyncCycleCalled = 0;
      this.rs.setupSyncCycle = () => {
        setupSyncCycleCalled++;
        if (setupSyncCycleCalled === 1) { done(); }
      };

      Sync._rs_init(this.rs);
      this.rs._emit("ready");
    });

    it("starts syncing on connect", function(done) {
      let startSyncCalled = 0;
      this.rs.startSync = () => {
        startSyncCalled++;
        if (startSyncCalled === 1) { done(); }
      };

      Sync._rs_init(this.rs);
      this.rs._emit("connected");
    });

    it("removes the 'connected' handler when it's called", function() {
      Sync._rs_init(this.rs);
      this.rs._emit("connected");
      expect(this.rs._handlers["connected"].length).to.equal(0);
    });

    it("doesn't interfere with custom 'connected' handlers", function(done) {
      this.rs.on("connected", done);
      Sync._rs_init(this.rs);
      this.rs._emit("connected");
    });
  });

  describe(".rs_cleanup", function() {
    it("adapter removes itself from RS instance", async function() {
      expect(typeof this.rs.sync).to.equal("object");
      Sync._rs_cleanup(this.rs);
      expect(typeof this.rs.sync).to.equal("undefined");
    });

    it("clears the caching activation handler", function() {
      Sync._rs_cleanup(this.rs);
      this.rs.caching.enable("/foo/");
      this.rs.sync = new Sync(this.rs);
      expect(this.rs.sync._tasks).to.have.property("/foo/");
    });

    it("settles queued requests immediately, even if no response arrives", async function() {
      this.rs.remote.connected = true;
      this.rs.remote.online = true;
      this.rs.sync.doTasks = this.original.doTasks;
      // A request that never settles.
      this.rs.remote.get = sinon.stub().returns(new Promise(() => {}));

      const pending = this.rs.sync.queueGetRequest("/notes/private.txt");
      await new Promise((resolve) => setTimeout(resolve, 0));

      Sync._rs_cleanup(this.rs);

      await expect(pending).to.be.rejectedWith(/session ended/);
      expect(this.rs.sync).to.be.undefined;
    });
  });

  describe("#getParentPath", function() {
    it("returns the correct values", async function() {
      const paths = {
        "/a": "/",
        "/a/": "/",
        "/a/b": "/a/",
        "/a/b/": "/a/",
        "/a/b/c": "/a/b/",
        "/a/b/c/": "/a/b/"
      };

      for (const path in paths) {
        expect(this.rs.sync.getParentPath(path)).to.equal(paths[path], `The parent path of ${path} should be ${paths[path]}`);
      }
    });
  });

  describe("#sync", function() {
    it("returns immediately when not connected", async function() {
      let syncStarted = false;
      let syncDone = false;
      this.rs.remote.connected = false;
      this.rs.on("sync-started", () => { syncStarted = true; });
      this.rs.on("sync-done", () => { syncDone = true; });

      await this.rs.sync.sync().then(() => {
        expect(syncStarted).to.be.false;
        expect(syncDone).to.be.false;
      });
    });

    describe("with no need to sync", function() {
      beforeEach(function() {
        this.spies = {
          doTasks: sinon.stub(this.rs.sync, "doTasks").returns(true),
          collectTasks: sinon.spy(this.rs.sync, "collectTasks")
        };
      });

      it("does not call #collectTasks()", async function() {
        await this.rs.sync.sync();
        expect(this.spies.collectTasks.callCount).to.equal(0);
      });

      it("calls #doTasks() once", async function() {
        await this.rs.sync.sync();
        expect(this.spies.doTasks.callCount).to.equal(1);
      });

      it("does not emit 'sync-started'", async function() {
        let syncStarted = false;
        this.rs.on("sync-started", () => { syncStarted = true; });
        await this.rs.sync.sync();
        expect(syncStarted).to.be.false;
      });
    });

    describe("with sync desired but not enough tasks queued", function() {
      beforeEach(function() {
        this.spies = {
          doTasks: sinon.stub(this.rs.sync, "doTasks").returns(false),
          collectTasks: sinon.spy(this.rs.sync, "collectTasks")
        };
      });

      it("calls #collectTasks()", async function() {
        await this.rs.sync.sync();
        expect(this.spies.collectTasks.callCount).to.equal(1);
      });

      it("calls #doTasks() twice", async function() {
        await this.rs.sync.sync();
        expect(this.spies.doTasks.callCount).to.equal(2);
      });

      it("does not emit 'sync-started'", async function() {
        let syncStarted = false;
        this.rs.on("sync-started", () => { syncStarted = true; });
        await this.rs.sync.sync();
        expect(syncStarted).to.be.false;
      });
    });

    describe("when the cache back-end is erroring", function() {
      beforeEach(function() {
        this.rs.sync.doTasks = () => false; // trigger collectTasks
        this.rs.local.forAllNodes = async function() {
          throw new Error("I am broken, deal with it!");
        };
      });

      it("rejects with error", async function() {
        await expect(this.rs.sync.sync()).to.eventually
          .be.rejectedWith(/cache unavailable/);
      });
    });
  });

  describe("#collectTasks", function() {
    beforeEach(function() {
      this.spies = {
        collectDiffTasks: sinon.spy(this.rs.sync, "collectDiffTasks"),
        collectRefreshTasks: sinon.spy(this.rs.sync, "collectRefreshTasks")
      };
    });

    describe("with tasks queued", function() {
      beforeEach(function() {
        this.rs.sync._tasks = { "/foo/bar": [] };
      });

      it("returns immediately", async function() {
        await this.rs.sync.collectTasks();
        expect(this.spies.collectDiffTasks.callCount).to.equal(0);
        expect(this.spies.collectRefreshTasks.callCount).to.equal(0);
      });
    });

    describe("when sync is stopped", function() {
      beforeEach(function() {
        this.rs.sync.stopped = true;
      });

      it("returns immediately", async function() {
        await this.rs.sync.collectTasks();
        expect(this.spies.collectDiffTasks.callCount).to.equal(0);
        expect(this.spies.collectRefreshTasks.callCount).to.equal(0);
      });
    });

    describe("with diffs found", function() {
      beforeEach(function() {
        sinon.restore();
        this.spies = {
          collectDiffTasks: sinon.stub(this.rs.sync, "collectDiffTasks").returns(1),
          collectRefreshTasks: sinon.spy(this.rs.sync, "collectRefreshTasks")
        };
      });

      it("calls #collectDiffTasks()", async function() {
        await this.rs.sync.collectTasks();
        expect(this.spies.collectDiffTasks.callCount).to.equal(1);
      });

      it("does not call #collectRefreshTasks()", async function() {
        await this.rs.sync.collectTasks();
        expect(this.spies.collectRefreshTasks.callCount).to.equal(0);
      });
    });

    describe("with no diffs found", function() {
      beforeEach(function() {
        sinon.restore();
        this.spies = {
          collectDiffTasks: sinon.stub(this.rs.sync, "collectDiffTasks").returns(0),
          collectRefreshTasks: sinon.spy(this.rs.sync, "collectRefreshTasks")
        };
      });

      it("calls #collectRefreshTasks()", async function() {
        await this.rs.sync.collectTasks();
        expect(this.spies.collectRefreshTasks.callCount).to.equal(1);
      });

      it("does not call #collectRefreshTasks() when `alsoCheckRefresh` is set to `false`", async function() {
        await this.rs.sync.collectTasks(false);
        expect(this.spies.collectRefreshTasks.callCount).to.equal(0);
      });
    });
  });

  describe("#collectRefreshTasks", function() {
    beforeEach(function() {
      this.fakeCallback = function() {};
      this.rs.sync.addTask(
        "/foo/bar/and/then/some", this.fakeCallback
      );
      this.rs.sync.now = () => 1234568654321;

      this.rs.local.forAllNodes = async function(cb) {
        cb({
          path: "/foo/bar/and/then/some", //should be overruled by ancestor /foo/ba/
          common: { body: "off", contentType: "cT", timestamp: 1234567890123 }
        });
        cb({
          path: "/foo/bar/", //should retrieve /foo/ to get its new revision
          common: { body: "off", contentType: "cT", timestamp: 1234567890124 }
        });
        cb({
          path: "/read/access/", // should retrieve
          common: { body: "off", contentType: "cT", timestamp: 1234567890124 }
        });
        cb({
          path: "/no/access/", // no access
          common: { body: "off", contentType: "cT", timestamp: 1234567890124 }
        });
      };

    });

    it("gives preference to parent folders", async function() {
      await this.rs.sync.collectRefreshTasks();

      expect(this.rs.sync._tasks).to.deep.equal({
        "/foo/": [this.fakeCallback], // inherited from task '/foo/bar/and/then/some'
        "/read/access/": []
      });
    });
  });

  describe("#collectDiffTasks", function() {
    beforeEach(function() {
    });

    describe("", function() {
      beforeEach(function() {
      });
    });


    it("does not enqueue tasks outside permitted access scopes", async function() {
      await this.rs.local.setNodes({
        "/foo/bar": {
          path: "/foo/bar",
          common: { body: "asdf", contentType: "qwer", revision: "987", timestamp: 1234567890123 },
          local: { body: false, timestamp: 1234567891000 }
        },
        "/public/nothings/bar": {
          path: "/public/nothings/bar",
          common: { revision: "987", timestamp: 1234567890123 },
          local: { body: "asdf", contentType: "qwer", timestamp: 1234567891000 }
        }
      });
      await this.rs.sync.collectDiffTasks();

      expect(this.rs.sync._tasks).to.deep.equal({
        "/foo/bar": []
      });
    });

    it("enqueues a task when a new remote revision has been set", async function() {
      await this.rs.local.setNodes({
        "/public/writings/bar": {
          path: "/public/writings/bar",
          common: { revision: "987", timestamp: 1234567890123 },
          remote: { revision: "a" }
        }
      });
      await this.rs.sync.collectDiffTasks();

      expect(this.rs.sync._tasks).to.deep.equal({
        "/public/writings/bar": []
      });
    });

    it("enqueues tasks for corrupt cache nodes with a readable path", async function() {
      await this.rs.local.setNodes({
        "/writings/baz": {
          // corrupt, but no path
          common: { body: "foo", contentType: "text/plain", revision: "123456abcdef", timestamp: 1234567890123 },
          remote: { revision: "yes" },
          push: "no"
        },
        "/writings/baf": {
          path: "/writings/baf",
          remote: { revision: "yes" }
        }
      });
      await this.rs.sync.collectDiffTasks();

      expect(this.rs.sync._tasks).to.deep.equal({
        "/writings/baf": []
      });
    });
  });

  describe("#doTasks", function() {
    beforeEach(function() {
      this.rs.sync.doTasks = this.original.doTasks;
    });

    describe("when not connected", function() {
      beforeEach(function() {
        this.rs.remote.connected = false;
        this.rs.sync._tasks = { "/foo1/": [] };
      });

      it("does not attempt any requests", async function() {
        this.rs.sync.doTasks();

        expect(this.rs.sync._tasks).to.deep.equal({ "/foo1/": [] });
        expect(Object.keys(this.rs.sync._running).length).to.equal(0);
      });
    });

    describe("when offline", function() {
      beforeEach(function() {
        this.rs.remote.connected = true;
        this.rs.remote.online = false;
        this.rs.sync.doTask = async function() {
          return { action: undefined, promise: Promise.resolve() };
        };
        this.rs.sync._tasks = {
          "/foo1/": [], "/foo2/": [], "/foo3": [], "/foo4/": [],
          "/foo/5": [], "/foo/6/": [], "/foo7/": [], "/foo8": []
        };
      });

      it("attempts only one request, at low frequency", async function() {
        this.rs.sync.doTasks();

        expect(this.rs.sync._tasks).to.deep.equal({
          "/foo1/": [], "/foo2/": [], "/foo3": [], "/foo4/": [],
          "/foo/5": [], "/foo/6/": [], "/foo7/": [], "/foo8": []
        });
        expect(Object.keys(this.rs.sync._running)).to.deep.equal([
          "/foo1/"
        ]);
      });
    });

    describe("normal operation", function() {
      beforeEach(function() {
        this.rs.remote.connected = true;
        this.rs.remote.online = true;
        this.rs.sync.numThreads = 5;

        this.rs.sync.doTask = async function() {
          return { action: undefined, promise: Promise.resolve() };
        };
        this.rs.sync._tasks = {
          "/foo1/": [], "/foo2/": [], "/foo3": [], "/foo4/": [],
          "/foo/5": [], "/foo/6/": [], "/foo7/": [], "/foo8": []
        };
      });

      it("emits 'sync-started'", function(done) {
        this.rs.on("sync-started", () => { done(); });
        this.rs.sync.doTasks();
      });

      it("attempts requests according to the number of threads configured", async function() {
        this.rs.sync.doTasks();

        expect(this.rs.sync._tasks).to.deep.equal({
          "/foo1/": [], "/foo2/": [], "/foo3": [], "/foo4/": [],
          "/foo/5": [], "/foo/6/": [], "/foo7/": [], "/foo8": [],
        });
        expect(Object.keys(this.rs.sync._running)).to.deep.equal([
          "/foo1/", "/foo2/", "/foo3", "/foo4/", "/foo/5"
        ]);
      });
    });

    describe("when a task fails before its response is processed", function() {
      it("settles only the queued callbacks for the failing path", async function() {
        this.rs.remote.connected = true;
        this.rs.remote.online = true;
        this.rs.sync.numThreads = 5;

        const failure = new Error("cache read failed");
        this.rs.sync.doTask = sinon.stub().callsFake((path) => {
          if (path === "/notes/a.txt") { return Promise.reject(failure); }
          // Never settles, so it stays in _running.
          return new Promise(() => { /* keep pending */ });
        });
        const callbackA = sinon.spy();
        const callbackB = sinon.spy();
        this.rs.sync._tasks = {
          "/notes/a.txt": [callbackA],
          "/notes/b.txt": [callbackB]
        };

        this.rs.sync.doTasks();
        await new Promise((resolve) => setTimeout(resolve, 0));

        // Each rejection handler must settle its own path, not the last one
        // iterated by doTasks().
        expect(callbackA.calledWith(failure)).to.be.true;
        expect(callbackB.called).to.be.false;
        expect(Object.keys(this.rs.sync._running)).to.deep.equal(["/notes/b.txt"]);
      });
    });
  });

  describe("#doTask with ArrayBuffer body", function() {
    beforeEach(function() {
      this.rs.sync.doTasks = this.original.doTasks;
    });

    it("issues a PUT with the ArrayBuffer body intact", async function() {
      const buf = new Uint8Array([72, 101, 108, 108, 111]).buffer;
      await this.rs.local.setNodes({
        "/test/bin": {
          path: "/test/bin",
          local: {
            body: buf,
            contentType: "application/octet-stream",
            timestamp: 1234567891000
          }
        }
      });

      let putBody;
      this.rs.remote.put = function(path, body) {
        putBody = body;
        return Promise.resolve({ statusCode: 200, revision: "rev1" });
      };

      const task = await this.rs.sync.doTask("/test/bin");
      await task.promise;

      expect(putBody).to.be.an.instanceOf(ArrayBuffer);
      expect(new Uint8Array(putBody)).to.deep.equal(new Uint8Array([72, 101, 108, 108, 111]));
    });

    it("issues a PUT with a Uint8Array body intact", async function() {
      const typed = new Uint8Array([1, 2, 3]);
      await this.rs.local.setNodes({
        "/test/typed": {
          path: "/test/typed",
          local: {
            body: typed,
            contentType: "application/octet-stream",
            timestamp: 1234567891000
          }
        }
      });

      let putBody;
      this.rs.remote.put = function(path, body) {
        putBody = body;
        return Promise.resolve({ statusCode: 200, revision: "rev1" });
      };

      const task = await this.rs.sync.doTask("/test/typed");
      await task.promise;

      expect(putBody).to.be.an.instanceOf(Uint8Array);
      expect(putBody).to.deep.equal(new Uint8Array([1, 2, 3]));
    });
  });

  describe("#handleResponse", function() {
    describe("Fetching a new document", function() {
      describe("with no pending changes in parent folder", function() {
        beforeEach(async function() {
          await this.rs.local.setNodes({
            "/foo/": {
              path: "/foo/",
              common: {
                itemsMap: { "bar": true, "new": true },
                revision: "remotefolderrevision",
                timestamp: 1397210425598,
              },
              local: {
                itemsMap: { "bar": true, "new": false },
                revision: "localfolderrevision",
                timestamp: 1397210425612
              }
            },
            "/foo/bar": {
              path: "/foo/bar",
              common: {
                body: { foo: "bar" },
                contentType: "application/json",
                revision: "docrevision",
                timestamp: 1234567891000
              }
            }
          });

          await this.rs.sync.handleResponse("/foo/new", "get", {
            statusCode: 200, body: { foo: "new" },
            contentType: "application/json",
            revision: "newrevision"
          });

          const nodes = await this.rs.local.getNodes(["/foo/"]);
          this.parentNode = nodes["/foo/"];
        });

        it("updates common itemsMap of parent folder", async function() {
          expect(this.parentNode.common.itemsMap).to.deep.equal({
            "bar": true, "new": true
          });
        });

        it("deletes local and remote itemsMap from parent folder", async function() {
          expect(this.parentNode.local).to.be.undefined;
          expect(this.parentNode.remote).to.be.undefined;
        });
      });

      describe("with other pending changes in parent folder", function() {
        beforeEach(async function() {
          await this.rs.local.setNodes({
            "/foo/": {
              path: "/foo/",
              common: {
                itemsMap: { "bar": true, "new": true, "othernew": true },
                revision: "remotefolderrevision",
                timestamp: 1397210425598,
              },
              local: {
                itemsMap: { "bar": true, "new": false, "othernew": false },
                revision: "localfolderrevision",
                timestamp: 1397210425612
              }
            },
            "/foo/bar": {
              path: "/foo/bar",
              common: {
                body: { foo: "bar" },
                contentType: "application/json",
                revision: "docrevision",
                timestamp: 1234567891000
              }
            }
          });

          await this.rs.sync.handleResponse("/foo/new", "get", {
            statusCode: 200, body: { foo: "new" },
            contentType: "application/json",
            revision: "newrevision"
          });

          const nodes = await this.rs.local.getNodes(["/foo/"]);
          this.parentNode = nodes["/foo/"];
        });

        it("updates common itemsMap of parent folder", async function() {
          expect(this.parentNode.common.itemsMap).to.deep.equal({
            "bar": true, "new": true, "othernew": true
          });
        });

        it("keeps local itemsMap of parent folder", async function() {
          expect(this.parentNode.local.itemsMap).to.deep.equal({
            "bar": true, "new": true, "othernew": false
          });
        });

        it("deletes remote itemsMap from parent folder", async function() {
          expect(this.parentNode.remote).to.be.undefined;
        });
      });

      describe("called multiple times without waiting", function() {
        beforeEach(async function() {
          this.nodesFetched = [
            {
              path: "/foo/2", action: "get",
              response: {
                statusCode: 200, body: { foo: "new" },
                contentType: "application/json",
                revision: "newrevision2"
              },
            },
            {
              path: "/foo/3", action: "get",
              response: {
                statusCode: 200, body: { foo: "new" },
                contentType: "application/json",
                revision: "newrevision3"
              },
            }
          ];

          await this.rs.local.setNodes({
            "/foo/": {
              path: "/foo/",
              common: {
                itemsMap: { "1": false },
                revision: "remotefolderrevision",
                timestamp: 1397210425598,
              },
              local: {
                itemsMap: { "1": true },
                revision: "localfolderrevision",
                timestamp: 1397210425612
              }
            },
            "/foo/1": {
              path: "/foo/1",
              local: {
                body: { asdf: "asdf" },
                contentType: "application/json",
                timestamp: 1234567891000
              }
            }
          });

          const promises = [];
          for (const res of this.nodesFetched){
            promises.push(this.rs.sync.handleResponse(
              res.path, res.action, res.response
            ));
          }
          await Promise.all(promises);

          this.nodes = await this.rs.local.getNodes([
            "/foo/", "/foo/1", "/foo/2", "/foo/3"
          ]);
        });

        it("preserves every concurrent response in the local index", function() {
          expect(this.nodes["/foo/"].local.itemsMap).to.deep.equal({
            "1": true, "2": true, "3": true
          });
        });

        it("caches the fetched nodes", function() {
          expect(this.nodes["/foo/2"]).to.be.an('object');
          expect(this.nodes["/foo/3"]).to.be.an('object');
        });
      });
    });

    describe("Document deleted on remote", function() {
      beforeEach(async function() {
        const newItemsMap = {
          "bar": { "ETag": "bardocrevision" },
          "new": { "ETag": "newdocrevision" }
        };

        this.rs.local.setNodes({
          "/foo/": {
            path: "/foo/",
            common: {
              itemsMap: { "bar": true, "old": true, },
              revision: "remotefolderrevision",
              timestamp: 1397210425598,
            },
            local: {
              itemsMap: { "bar": true, "old": true, "new": true },
              revision: "localfolderrevision",
              timestamp: 1397210425612
            }
          },
          "/foo/bar": {
            path: "/foo/bar",
            common: {
              body: { foo: "bar" },
              contentType: "application/json",
              revision: "bardocrevision",
              timestamp: 1234567891000
            }
          },
          "/foo/old": {
            path: "/foo/old",
            common: {
              body: { foo: "old" },
              contentType: "application/json",
              revision: "olddocrevision",
              timestamp: 1234567891000
            }
          },
          "/foo/new": {
            path: "/foo/new",
            local: {
              body: { foo: "new" },
              contentType: "application/json",
              timestamp: 1234567891000
            }
          }
        });

        await this.rs.sync.handleResponse('/foo/', 'get', {
          statusCode: 200, body: newItemsMap,
          contentType: 'application/json',
          revision: 'newfolderrevision'
        });

        this.nodes = await this.rs.local.getNodes([
          "/foo/", "/foo/old"
        ]);
      });

      it("removes the document from the parent node's common itemsMap", async function() {
        expect(this.nodes["/foo/"].common.itemsMap).to.deep.equal({
          "bar": true, "new": true
        });
      });

      it("removes the parent node's local and remote itemsMap", function() {
        expect(this.nodes["/foo/"].local).to.be.undefined;
        expect(this.nodes["/foo/"].remote).to.be.undefined;
      });

      it("removes the deleted node from the cache", function() {
        expect(this.nodes["/foo/old"]).to.be.undefined;
      });
    });

    describe("Items named like Object.prototype properties", function() {
      it("keeps fetched folder items named __proto__ and constructor", async function() {
        await this.rs.sync.handleResponse("/foo/", "get", {
          statusCode: 200,
          body: JSON.parse('{"__proto__": {"ETag": "one"}, "constructor": {"ETag": "two"}, "bar": {"ETag": "three"}}'),
          contentType: "application/ld+json",
          revision: "newfolderrevision"
        });

        const nodes = await this.rs.local.getNodes(["/foo/"]);
        expect(Object.keys(nodes["/foo/"].common.itemsMap).sort()).to.deep.equal([
          "__proto__", "bar", "constructor"
        ]);

        const res = await this.rs.local.get("/foo/", false);
        expect(Object.keys(res.body).sort()).to.deep.equal([
          "__proto__", "bar", "constructor"
        ]);
      });

      it("removes an item named constructor that was deleted on remote", async function() {
        await this.rs.local.setNodes({
          "/foo/": {
            path: "/foo/",
            common: {
              itemsMap: { "bar": true, "constructor": true },
              revision: "remotefolderrevision",
              timestamp: 1397210425598
            }
          },
          "/foo/constructor": {
            path: "/foo/constructor",
            common: {
              body: "old", contentType: "text/plain",
              revision: "olddocrevision", timestamp: 1234567891000
            }
          }
        });

        await this.rs.sync.handleResponse("/foo/", "get", {
          statusCode: 200, body: { "bar": { "ETag": "bardocrevision" } },
          contentType: "application/ld+json",
          revision: "newfolderrevision"
        });

        const nodes = await this.rs.local.getNodes(["/foo/", "/foo/constructor"]);
        expect(nodes["/foo/"].common.itemsMap).to.deep.equal({ "bar": true });
        expect(nodes["/foo/constructor"]).to.be.undefined;
      });

      it("keeps a local item named constructor when a sibling is fetched", async function() {
        await this.rs.local.setNodes({
          "/foo/": {
            path: "/foo/",
            common: {
              itemsMap: { "bar": true },
              revision: "remotefolderrevision",
              timestamp: 1397210425598
            },
            local: {
              itemsMap: { "bar": true, "constructor": true },
              timestamp: 1397210425612
            }
          },
          "/foo/constructor": {
            path: "/foo/constructor",
            local: {
              body: "new", contentType: "text/plain", timestamp: 1234567891000
            }
          }
        });

        await this.rs.sync.handleResponse("/foo/bar", "get", {
          statusCode: 200, body: "bar", contentType: "text/plain",
          revision: "bardocrevision"
        });

        const res = await this.rs.local.get("/foo/", false);
        expect(Object.keys(res.body).sort()).to.deep.equal(["bar", "constructor"]);
      });

      it("adds a fetched document named __proto__ to the local listing", async function() {
        await this.rs.local.setNodes({
          "/foo/": {
            path: "/foo/",
            common: {
              itemsMap: { "bar": true },
              revision: "remotefolderrevision",
              timestamp: 1397210425598
            },
            local: {
              itemsMap: { "bar": true, "constructor": true },
              timestamp: 1397210425612
            }
          },
          "/foo/constructor": {
            path: "/foo/constructor",
            local: {
              body: "new", contentType: "text/plain", timestamp: 1234567891000
            }
          }
        });

        await this.rs.sync.handleResponse("/foo/__proto__", "get", {
          statusCode: 200, body: "x", contentType: "text/plain",
          revision: "protodocrevision"
        });

        const res = await this.rs.local.get("/foo/", false);
        expect(Object.keys(res.body).sort()).to.deep.equal(["__proto__", "bar", "constructor"]);
        expect(Object.getPrototypeOf(res.body)).to.equal(Object.prototype);
      });

      it("removes an item named __proto__ that was deleted on remote", async function() {
        await this.rs.local.setNodes({
          "/foo/": {
            path: "/foo/",
            common: {
              itemsMap: JSON.parse('{"bar": true, "__proto__": true}'),
              revision: "remotefolderrevision",
              timestamp: 1397210425598
            }
          },
          "/foo/__proto__": {
            path: "/foo/__proto__",
            common: {
              body: "old", contentType: "text/plain",
              revision: "olddocrevision", timestamp: 1234567891000
            }
          }
        });

        await this.rs.sync.handleResponse("/foo/", "get", {
          statusCode: 200, body: { "bar": { "ETag": "bardocrevision" } },
          contentType: "application/ld+json",
          revision: "newfolderrevision"
        });

        const nodes = await this.rs.local.getNodes(["/foo/", "/foo/__proto__"]);
        expect(nodes["/foo/"].common.itemsMap).to.deep.equal({ "bar": true });
        expect(nodes["/foo/__proto__"]).to.be.undefined;
      });
    });

    describe("Documents deleted both locally and on remote", function() {
      beforeEach(async function() {
        // three and four deleted on remote, three also deleted locally

        const newRemoteMap = {
          "one": { "ETag": "one" },
          "two": { "ETag": "two" }
        };

        this.rs.local.setNodes({
          "/foo/": {
            path: "/foo/",
            common: {
              itemsMap: { "one": true, "two": true, "three": true, "four": true },
              revision: "remotefolderrevision",
              timestamp: 1397210425598,
            },
            local: {
              itemsMap: { "one": true, "two": true, "four": true },
              revision: "localfolderrevision",
              timestamp: 1397210425612
            }
          },
          "/foo/one": {
            path: "/foo/one",
            common: {
              body: { foo: "one" },
              contentType: "application/json",
              revision: "one",
              timestamp: 1234567891000
            }
          },
          "/foo/two": {
            path: "/foo/two",
            local: {
              body: { foo: "two" },
              contentType: "application/json",
              revision: "two",
              timestamp: 1234567891000
            }
          },
          "/foo/four": {
            path: "/foo/four",
            common: {
              body: { foo: "four" },
              contentType: "application/json",
              revision: "four",
              timestamp: 1234567891000
            }
          }
        });

        await this.rs.sync.handleResponse('/foo/', 'get', {
          statusCode: 200, body: newRemoteMap,
          contentType: 'application/ld+json',
          revision: 'newfolderrevision'
        });

        this.nodes = await this.rs.local.getNodes([
          "/foo/", "/foo/one", "/foo/two", "/foo/three", "/foo/four"
        ]);
      });

      it("removes the document from the parent node's common itemsMap", async function() {
        expect(this.nodes["/foo/"].common.itemsMap).to.deep.equal({
          "one": true, "two": true
        });
      });

      it("removes the parent node's local and remote itemsMap", function() {
        expect(this.nodes["/foo/"].local).to.be.undefined;
        expect(this.nodes["/foo/"].remote).to.be.undefined;
      });

      it("removes the deleted node from the cache", function() {
        expect(this.nodes["/foo/four"]).to.be.undefined;
      });
    });

    describe("PUT without conflict", function() {
      beforeEach(async function() {
        this.rs.local.setNodes({
          "/foo/bar": {
            path: "/foo/bar",
            local: {
              body: { foo: "bar" },
              contentType: "application/json",
              timestamp: 1234567891000
            },
            push: {
              body: { foo: "bar" },
              contentType: "application/json",
              timestamp: 1234567891234
            }
          }
        });

        await this.rs.sync.handleResponse("/foo/bar", "put", {
          statusCode: 201, revision: "newrevision"
        });

        const nodes = await this.rs.local.getNodes(["/foo/bar"]);
        this.node = nodes["/foo/bar"];
      });

      it("updates 'common'", async function() {
        expect(this.node.common.body).to.deep.equal({foo: "bar"});
        expect(this.node.common.contentType).to.equal("application/json");
      });

      it("removes 'local' and 'push' from node", function() {
        expect(this.node.local).to.be.undefined;
        expect(this.node.push).to.be.undefined;
      });
    });

    describe("needsRemotePut", function() {
      it("returns true for a string body", function() {
        const node = { local: { body: "content", contentType: "text/plain" } };
        expect(this.rs.sync.needsRemotePut(node)).to.be.true;
      });

      it("returns true for an empty string body", function() {
        const node = { local: { body: "", contentType: "text/plain" } };
        expect(this.rs.sync.needsRemotePut(node)).to.be.true;
      });

      it("returns true for an ArrayBuffer body", function() {
        const node = { local: { body: new ArrayBuffer(8), contentType: "application/octet-stream" } };
        expect(this.rs.sync.needsRemotePut(node)).to.be.true;
      });

      it("returns true for a Uint8Array body", function() {
        const node = { local: { body: new Uint8Array([1, 2, 3]), contentType: "application/octet-stream" } };
        expect(this.rs.sync.needsRemotePut(node)).to.be.true;
      });

      it("returns false when body is false (delete)", function() {
        const node = { local: { body: false } };
        expect(this.rs.sync.needsRemotePut(node)).to.be.false;
      });

      it("returns false when node.local is undefined", function() {
        const node = { common: { body: "content" } };
        expect(this.rs.sync.needsRemotePut(node)).to.be.false;
      });
    });

    describe("PUT while another tab replaced the push (#1448)", function() {
      const path = "/foo/bar";
      const pushB = {
        body: { v: "Y" }, contentType: "application/json", timestamp: 1234567899999
      };

      async function getNode(rs) {
        return (await rs.local.getNodes([path]))[path];
      }

      // Tab B edits the document and replaces tab A's push marker with its
      // own while A's PUT is still in flight (B only does that once A's
      // marker looks stale). Both tabs share the cache.
      async function editInOtherTab(rs) {
        const node = await getNode(rs);
        node.local = { body: { v: "Y" }, contentType: "application/json", timestamp: 1234567899000 };
        node.push = { ...pushB };
        await rs.local.setNodes({ [path]: node });
      }

      beforeEach(async function() {
        await this.rs.local.setNodes({
          [path]: {
            path,
            common: { body: { v: "v0" }, contentType: "application/json", revision: "r1" },
            local: { body: { v: "X" }, contentType: "application/json", timestamp: 1234567891000 }
          }
        });

        let resolvePut;
        this.rs.remote.put = sinon.stub().returns(
          new Promise(resolve => { resolvePut = resolve; })
        );
        this.task = await this.rs.sync.doTask(path);
        this.resolvePut = resolvePut;
      });

      it("defers B's push while A's is in flight, then pushes B's edit after it", async function() {
        // Tab B edits the document; A's push marker is still fresh.
        const edited = await getNode(this.rs);
        edited.local = { body: { v: "Y" }, contentType: "application/json", timestamp: 1234567899000 };
        await this.rs.local.setNodes({ [path]: edited });

        const taskB = await this.rs.sync.doTask(path);
        expect(taskB.deferred).to.equal(true);
        expect(this.rs.remote.put.callCount).to.equal(1);
        expect((await getNode(this.rs)).push.body).to.deep.equal({ v: "X" });

        // A's PUT completes even after B handled its own task.
        this.resolvePut({ statusCode: 200, revision: "r2" });
        await this.rs.sync.finishTask(this.task, false);

        const node = await getNode(this.rs);
        expect(node.common.body).to.deep.equal({ v: "X" });
        expect(node.local.body).to.deep.equal({ v: "Y" });
        expect(node.push).to.be.undefined;
        expect(this.rs.sync.needsPush(node)).to.be.true;

        this.rs.remote.put = sinon.stub().resolves({ statusCode: 200, revision: "r3" });
        await this.rs.sync.doTask(path);
        expect(this.rs.remote.put.firstCall.args[1]).to.deep.equal({ v: "Y" });
        expect(this.rs.remote.put.firstCall.args[3]).to.deep.equal({ ifMatch: "r2" });
      });

      it("does not refetch a document another tab is still pushing", async function() {
        // B edits the document, and a folder refresh already saw the
        // revision A's PUT created.
        const edited = await getNode(this.rs);
        edited.local = { body: { v: "Y" }, contentType: "application/json", timestamp: 1234567899000 };
        edited.remote = { revision: "r2", timestamp: 1234567899500 };
        await this.rs.local.setNodes({ [path]: edited });

        this.rs.remote.get = sinon.stub().resolves({
          statusCode: 200, body: { v: "X" }, contentType: "application/json", revision: "r2"
        });
        const taskB = await this.rs.sync.doTask(path);
        expect(taskB.deferred).to.equal(true);
        expect(this.rs.remote.get.called).to.be.false;
        await this.rs.sync.collectDiffTasks();
        expect(this.rs.sync._tasks).to.deep.equal({});

        // Once A's PUT is recorded, the refetch keeps B's edit.
        this.resolvePut({ statusCode: 200, revision: "r2" });
        await this.rs.sync.finishTask(this.task, false);
        const task = await this.rs.sync.doTask(path);
        expect(task.action).to.equal("get");
        await this.rs.sync.handleResponse(path, "get", await task.promise);

        const node = await getNode(this.rs);
        expect(node.local.body).to.deep.equal({ v: "Y" });
        expect(this.rs.sync.needsPush(node)).to.be.true;
      });

      it("does not let a late PUT success replace a newer completed push", async function() {
        // A's marker expired, and B's push of Y completed at r3 meanwhile.
        await this.rs.local.setNodes({
          [path]: { path, common: { body: { v: "Y" }, contentType: "application/json", revision: "r3" } }
        });

        this.resolvePut({ statusCode: 200, revision: "r2" });
        await this.rs.sync.finishTask(this.task, false);

        const node = await getNode(this.rs);
        expect(node.common.body).to.deep.equal({ v: "Y" });
        expect(node.common.revision).to.equal("r3");
        expect(node.local).to.be.undefined;
      });

      it("keeps a newer local edit that restores the body of a late PUT", async function() {
        // B's push of Y completed at r3, then the user edited back to X.
        await this.rs.local.setNodes({
          [path]: {
            path,
            common: { body: { v: "Y" }, contentType: "application/json", revision: "r3" },
            local: { body: { v: "X" }, contentType: "application/json", timestamp: 1234567899000 }
          }
        });

        this.resolvePut({ statusCode: 200, revision: "r2" });
        await this.rs.sync.finishTask(this.task, false);

        const node = await getNode(this.rs);
        expect(node.common.revision).to.equal("r3");
        expect(node.local.body).to.deep.equal({ v: "X" });
        expect(this.rs.sync.needsPush(node)).to.be.true;
      });

      it("ignores a late conflict response once a newer version is recorded", async function() {
        await this.rs.local.setNodes({
          [path]: { path, common: { body: { v: "Y" }, contentType: "application/json", revision: "r3" } }
        });

        this.resolvePut({ statusCode: 412, revision: "r2" });
        await this.rs.sync.finishTask(this.task, false);

        const node = await getNode(this.rs);
        expect(node.common.revision).to.equal("r3");
        expect(node.remote).to.be.undefined;
        expect(this.rs.sync.needsFetch(node)).to.be.false;
      });

      it("treats a 412 without a usable revision as a live conflict (Google Drive)", async function() {
        // A's PUT completed at r2 while B's conditional PUT (based on r1) was
        // in flight. Google Drive reports that 412 as the literal 'conflict'
        // instead of the current revision, so the response cannot be shown to
        // be stale: B's edit must be kept and refetched, not silently pushed
        // over A's revision.
        await editInOtherTab(this.rs);
        this.resolvePut({ statusCode: 200, revision: "r2" });
        await this.rs.sync.finishTask(this.task, false);

        await this.rs.sync.handleResponse(path, "put",
          { statusCode: 412, revision: "conflict" },
          { ...pushB, baseRevision: "r1" });

        const node = await getNode(this.rs);
        expect(node.local.body).to.deep.equal({ v: "Y" });
        expect(node.push).to.be.undefined;
        expect(node.remote.revision).to.equal("conflict");
        expect(this.rs.sync.needsFetch(node)).to.be.true;
      });

      it("does not let a late DELETE success remove a recreated document", async function() {
        const deletePath = "/foo/gone";
        await this.rs.local.setNodes({
          [deletePath]: {
            path: deletePath,
            common: { body: "v0", contentType: "text/plain", revision: "r1" },
            local: { body: false, timestamp: 1234567891000 }
          }
        });
        let resolveDelete;
        this.rs.remote.delete = sinon.stub().returns(
          new Promise(resolve => { resolveDelete = resolve; })
        );
        const task = await this.rs.sync.doTask(deletePath);

        // Another tab recreated the document at r3 meanwhile.
        await this.rs.local.setNodes({
          [deletePath]: { path: deletePath, common: { body: "Z", contentType: "text/plain", revision: "r3" } }
        });
        resolveDelete({ statusCode: 200, revision: "r2" });
        await this.rs.sync.finishTask(task, false);

        const node = (await this.rs.local.getNodes([deletePath]))[deletePath];
        expect(node.common.body).to.equal("Z");
        expect(node.common.revision).to.equal("r3");
      });

      it("leaves no push marker when a delete first fetches the revision", async function() {
        const deletePath = "/foo/unknown";
        await this.rs.local.setNodes({
          [deletePath]: { path: deletePath, common: {}, local: { body: false, timestamp: 1234567891000 } }
        });
        this.rs.remote.get = sinon.stub().resolves({ statusCode: 404 });

        const task = await this.rs.sync.doTask(deletePath);

        expect(task.action).to.equal("get");
        expect((await this.rs.local.getNodes([deletePath]))[deletePath].push).to.be.undefined;
      });

      it("finishes a deferred task without a request and without re-queueing it", async function() {
        const callback = sinon.spy();
        this.rs.sync.addTask(path, callback);
        const done = new Promise(resolve => this.rs.on("sync-done", resolve));

        const taskB = await this.rs.sync.doTask(path);
        await this.rs.sync.finishTask(taskB);

        expect(await done).to.deep.equal({ completed: true });
        expect(callback.calledOnce).to.be.true;
        expect(this.rs.sync._tasks).to.deep.equal({});
        expect(this.rs.remote.put.callCount).to.equal(1);
      });

      it("replaces a push marker that outlived any push", async function() {
        const node = await getNode(this.rs);
        node.push.timestamp = this.rs.sync.now() - 90001;
        await this.rs.local.setNodes({ [path]: node });
        expect(this.rs.sync.needsPush(node)).to.be.true;

        const task = await this.rs.sync.doTask(path);
        expect(task.deferred).to.be.undefined;
        expect(this.rs.remote.put.callCount).to.equal(2);
      });

      it("keeps the other tab's newer local edit and push when A's PUT succeeds", async function() {
        await editInOtherTab(this.rs);

        this.resolvePut({ statusCode: 200, revision: "r2" });
        await this.rs.sync.finishTask(this.task, false);

        const node = await getNode(this.rs);
        expect(node.common.body).to.deep.equal({ v: "X" });
        expect(node.common.revision).to.equal("r2");
        expect(node.local.body).to.deep.equal({ v: "Y" });
        expect(node.push).to.deep.equal(pushB);
      });

      it("re-pushes B's edit after B's conditional PUT conflicts", async function() {
        await editInOtherTab(this.rs);

        this.resolvePut({ statusCode: 200, revision: "r2" });
        await this.rs.sync.finishTask(this.task, false);
        await this.rs.sync.handleResponse(path, "put",
          { statusCode: 412, revision: "r2" }, pushB);

        let node = await getNode(this.rs);
        expect(node.push).to.be.undefined;
        expect(node.local.body).to.deep.equal({ v: "Y" });
        expect(this.rs.sync.needsFetch(node)).to.be.true;

        // The refetch returns A's version, which is already common, so B's
        // edit stays local and is pushed again.
        await this.rs.sync.handleResponse(path, "get",
          { statusCode: 200, body: { v: "X" }, contentType: "application/json", revision: "r2" });

        node = await getNode(this.rs);
        expect(node.local.body).to.deep.equal({ v: "Y" });
        expect(this.rs.sync.needsPush(node)).to.be.true;
      });

      it("clears B's push on a 412 even if the remote revision was already known", async function() {
        await editInOtherTab(this.rs);
        this.resolvePut({ statusCode: 200, revision: "r2" });
        await this.rs.sync.finishTask(this.task, false);

        const known = await getNode(this.rs);
        known.remote = { revision: "r2", timestamp: 1234567899500 };
        await this.rs.local.setNodes({ [path]: known });

        await this.rs.sync.handleResponse(path, "put",
          { statusCode: 412, revision: "r2" }, pushB);

        const node = await getNode(this.rs);
        expect(node.push).to.be.undefined;
        expect(node.local.body).to.deep.equal({ v: "Y" });
      });

      it("does not stop sync when A's PUT conflicts after B's push completed", async function() {
        await editInOtherTab(this.rs);
        await this.rs.sync.handleResponse(path, "put",
          { statusCode: 200, revision: "r2" }, pushB);

        this.resolvePut({ statusCode: 412, revision: "r2" });
        await this.rs.sync.finishTask(this.task, false);

        const node = await getNode(this.rs);
        expect(this.rs.sync.stopped).to.not.equal(true);
        expect(node.common.body).to.deep.equal({ v: "Y" });
        expect(node.local).to.be.undefined;
      });

      it("does not clear the other tab's push when A's PUT fails", async function() {
        this.rs.on("error", () => {});
        await editInOtherTab(this.rs);

        this.resolvePut({ statusCode: 500 });
        await this.rs.sync.finishTask(this.task, false);

        const node = await getNode(this.rs);
        expect(node.push).to.deep.equal(pushB);
        expect(node.local.body).to.deep.equal({ v: "Y" });
      });
    });

    describe("lost PUT response (#1475)", function() {
      const path = "/foo/x";
      const contentType = "text/plain";

      async function getNode(rs) {
        return (await rs.local.getNodes([path]))[path];
      }

      async function editLocally(rs, body) {
        const node = await getNode(rs);
        node.local = { body, contentType, timestamp: 1234567892000 };
        await rs.local.setNodes({ [path]: node });
      }

      // Send the pending local change, and handle the given response to it.
      async function push(rs, response) {
        rs.remote.put = sinon.stub().resolves(response);
        const task = await rs.sync.doTask(path);
        expect(task.action).to.equal("put");
        return rs.sync.handleResponse(path, "put", await task.promise, task.push);
      }

      function fetch(rs, body, revision) {
        return rs.sync.handleResponse(path, "get", {
          statusCode: 200, body, contentType, revision
        });
      }

      // Conflict events are emitted with a 10ms delay.
      async function expectNoConflict(emitChange) {
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(emitChange.args.filter(([e]) => e.origin === "conflict")).to.deep.equal([]);
      }

      beforeEach(async function() {
        this.rs.on("error", () => {});
        this.emitChange = sinon.spy(this.rs.local, "emitChange");
        await this.rs.local.setNodes({
          [path]: {
            path,
            common: { body: "one", contentType, revision: "r1", timestamp: 1234567890000 },
            local: { body: "two", contentType, timestamp: 1234567891000 }
          }
        });
      });

      for (const statusCode of ["timeout", 504]) {
        it(`keeps a newer local edit when the PUT was stored (${statusCode})`, async function() {
          await expect(push(this.rs, { statusCode })).to.be.rejected;
          expect((await getNode(this.rs)).push).to.be.undefined;

          await editLocally(this.rs, "three");
          await fetch(this.rs, "two", "r2");

          const node = await getNode(this.rs);
          expect(node.common.body).to.equal("two");
          expect(node.common.revision).to.equal("r2");
          expect(node.local.body).to.equal("three");
          expect(node.remote).to.be.undefined;
          expect(node.unconfirmedPush).to.be.undefined;
          expect(this.rs.sync.needsPush(node)).to.be.true;
          await expectNoConflict(this.emitChange);
        });
      }

      it("clears an unchanged local version when the PUT was stored", async function() {
        await expect(push(this.rs, { statusCode: "timeout" })).to.be.rejected;
        await fetch(this.rs, "two", "r2");

        const node = await getNode(this.rs);
        expect(node.common.body).to.equal("two");
        expect(node.common.revision).to.equal("r2");
        expect(node.local).to.be.undefined;
        expect(node.unconfirmedPush).to.be.undefined;
        await expectNoConflict(this.emitChange);
      });

      it("keeps the local version for a retry when the PUT was not stored", async function() {
        await expect(push(this.rs, { statusCode: "timeout" })).to.be.rejected;
        await fetch(this.rs, "one", "r1");

        let node = await getNode(this.rs);
        expect(node.common.revision).to.equal("r1");
        expect(node.local.body).to.equal("two");
        expect(node.unconfirmedPush).to.be.undefined;
        expect(this.rs.sync.needsPush(node)).to.be.true;

        await push(this.rs, { statusCode: 200, revision: "r2" });
        node = await getNode(this.rs);
        expect(node.common.body).to.equal("two");
        expect(node.common.revision).to.equal("r2");
        expect(node.local).to.be.undefined;
        await expectNoConflict(this.emitChange);
      });

      it("keeps a newer local edit whose own PUT got a 412 first", async function() {
        await expect(push(this.rs, { statusCode: "timeout" })).to.be.rejected;
        await editLocally(this.rs, "three");
        // Still based on r1, but the server already has "two" at r2.
        await push(this.rs, { statusCode: 412, revision: "r2" });
        await fetch(this.rs, "two", "r2");

        const node = await getNode(this.rs);
        expect(node.common.revision).to.equal("r2");
        expect(node.local.body).to.equal("three");
        expect(this.rs.sync.needsPush(node)).to.be.true;
        await expectNoConflict(this.emitChange);
      });

      it("drops the remembered PUT when a retry succeeds", async function() {
        await expect(push(this.rs, { statusCode: "timeout" })).to.be.rejected;
        expect((await getNode(this.rs)).unconfirmedPush.body).to.equal("two");
        await push(this.rs, { statusCode: 200, revision: "r2" });

        expect((await getNode(this.rs)).unconfirmedPush).to.be.undefined;
      });

      it("still reports a conflict when someone else changed the document", async function() {
        await expect(push(this.rs, { statusCode: "timeout" })).to.be.rejected;
        await fetch(this.rs, "other", "r2");

        const node = await getNode(this.rs);
        expect(node.common.body).to.equal("other");
        expect(node.local).to.be.undefined;
        expect(node.unconfirmedPush).to.be.undefined;
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(this.emitChange.args.map(([e]) => e.origin)).to.deep.equal(["conflict"]);
      });

      it("does not remember a PUT that was rejected with a 401", async function() {
        await expect(push(this.rs, { statusCode: 401 })).to.be.rejected;

        const node = await getNode(this.rs);
        expect(node.push).to.be.undefined;
        expect(node.unconfirmedPush).to.be.undefined;
      });
    });

    describe("PUT with conflict", function() {
      beforeEach(async function() {
        this.rs.local.setNodes({
          "/foo/bar": {
            path: "/foo/bar",
            common: {
              body: "foo", contentType: "bloo",
              revision: "common"
            },
            local: { body: "floo", contentType: "blaloo" },
            push: { body: "floo", contentType: "blaloo" }
          }
        });

        this.rs.sync.now = function() { return 1234567890123; };

        await this.rs.sync.handleResponse("/foo/bar", "put", {
          statusCode: 412, revision: "updated-elsewhere"
        });

        const nodes = await this.rs.local.getNodes(["/foo/bar"]);
        this.node = nodes["/foo/bar"];
      });

      it("does not update local and known common data", function() {
        expect(this.node.common).to.deep.equal({
          body: "foo", contentType: "bloo", revision: "common"
        });
        expect(this.node.local).to.deep.equal({
          body: "floo", contentType: "blaloo"
        });
      });

      it("sets the remote revision and timestamp", function() {
        expect(this.node.remote).to.deep.equal({
          revision: "updated-elsewhere", timestamp: 1234567890123
        });
      });

      it("removes the node's push data", function() {
        expect(this.node.push).to.be.undefined;
      });
    });

    describe("401 response", function() {
      it("emits Unauthorized error", function(done) {
        this.rs.on("error", function(err) {
          if (err instanceof UnauthorizedError) { done(); }
        });

        this.rs.sync.handleResponse(
          undefined, undefined, { statusCode: 401 }
        );
      });
    });

    describe("Unknown response", function() {
      it("emits an error", function(done) {
        this.rs.on("error", function(err) {
          if (err instanceof Error) {
            expect(err.message).to.equal("HTTP response code 418 received.");
            done();
          }
        });

        this.rs.sync.handleResponse(
          undefined, undefined, { statusCode: 418 }
        );
      });
    });
  });

  describe("#autoMergeDocument", function() {
    describe("when remote only has a revision", function() {
      it("returns the node as is", function() {
        const node = {
          path: "foo",
          common: { body: "foo", contentType: "bloo", revision: "common" },
          local: { body: "floo", contentType: "blaloo" },
          remote: { revision: "updated-elsewhere" }
        };

        expect(this.rs.sync.autoMergeDocument(node)).to.equal(node);
      });
    });

    describe("on an empty node", function() {
      it("removes a remote version if it has a null revision", async function() {
        const node = {
          path: "foo", common: {}, remote: { revision: null }
        };

        expect(this.rs.sync.autoMergeDocument(node)).to
          .deep.equal({ path: "foo", common: {} });
      });
    });

    it("merges mutual deletions", function() {
      const node = {
        "path": "/myfavoritedrinks/b",
        "common": { "timestamp": 1405488508303 },
        "local":  { "body": false, "timestamp": 1405488515881 },
        "remote": { "body": false, "timestamp": 1405488740722 }
      };
      const localAndRemoteRemoved = {
        "path": "/myfavoritedrinks/b",
        "common": { "timestamp": 1405488508303 }
      };

      expect(this.rs.sync.autoMergeDocument(node)).to
        .deep.equal(localAndRemoteRemoved);
    });

    describe("when node was also changed on remote", function() {
      beforeEach(function() {
        this.emitChange = sinon.spy(this.rs.local, "emitChange");

        this.rs.sync.autoMergeDocument({
          path: "foo",
          common: { body: "foo", contentType: "bloo", revision: "common" },
          local: { body: "floo", contentType: "blaloo" },
          remote: { body: "florb", revision: "updated-elsewhere" }
        });
      });

      it("asynchronously emits a conflict event", function(done) {
        expect(this.emitChange.called).to.be.false;

        setTimeout(() => {
          expect(this.emitChange.called).to.be.true;
          expect(this.emitChange.getCall(0).firstArg).to.deep.equal({
            origin: "conflict",
            path: "foo",
            oldValue: "floo",
            newValue: "florb",
            lastCommonValue: "foo",
            oldContentType: "blaloo",
            newContentType: undefined,
            lastCommonContentType: "bloo"
          });
          done();
        }, 20);
      });
    });

    describe("when node was also deleted on remote", function() {
      beforeEach(function() {
        this.emitChange = sinon.spy(this.rs.local, "emitChange");

        this.rs.sync.autoMergeDocument({
          path: "foo",
          common: { body: "foo", contentType: "bloo", revision: "common" },
          local: { body: false },
          remote: { body: false }
        });
      });

      it("does not emit a conflict event", function(done) {
        setTimeout(() => {
          expect(this.emitChange.called).to.be.false;
          done();
        }, 20);
      });
    });

    describe("when node was changed on remote, but deleted locally", function() {
      beforeEach(function() {
        this.emitChange = sinon.spy(this.rs.local, "emitChange");

        this.rs.sync.autoMergeDocument({
          path: "foo",
          remote: { body: "bar", contentType: "text/plain", revision: "newrev"},
          common: { body: "foo", contentType: "text/plain", revision: "common" },
          local: { body: false }
        });
      });

      it("emits a conflict event", function(done) {
        setTimeout(() => {
          expect(this.emitChange.called).to.be.true;
          expect(this.emitChange.getCall(0).firstArg).to.deep.equal({
            origin: "conflict",
            path: "foo",
            oldValue: false,
            newValue: "bar",
            lastCommonValue: "foo",
            oldContentType: undefined,
            newContentType: "text/plain",
            lastCommonContentType: "text/plain"
          });
          done();
        }, 20);
      });
    });
  });

  describe("#autoMergeFolder", function() {
    describe("documents updated on both sides", function() {
      beforeEach(function() {
        this.addTask = sinon.spy(this.rs.sync, "addTask");

        this.nodeBefore = {
          "path": "/foo/",
          "remote": {
            "revision": "incomingrevision",
            "timestamp": 1750232323004,
            "itemsMap": {
              "1750232100702": true, // added remotely
              "1750232294620": true, // no change
            }
          },
          "common": {
            "revision": "oldrevision",
            "timestamp": 1750232313004,
            "itemsMap": {
              "1750232294620": true,
            }
          },
          "local": {
            "revision": "localrevision",
            "timestamp": 1750232095577,
            "itemsMap": {
              "1750232294620": true,
              "1750232283970": true, // uncertain state
              "1750233526039": true, // added locally
            }
          }
        };

        this.nodeAfter = this.rs.sync.autoMergeFolder(this.nodeBefore);
      });

      it("adds new documents to the local itemsMap as uncached", function() {
        expect(this.nodeAfter.local.itemsMap).to.deep.equal({
          "1750232100702": false, // marked for fetch
          "1750232294620": true,
          "1750232283970": true,
          "1750233526039": true
        });
      });

      it("adds sync tasks for local items missing in incoming itemsMap", function() {
        expect(this.addTask.callCount).to.equal(2);
        expect(this.addTask.getCall(0).args[0]).to.equal("/foo/1750232283970");
        expect(this.addTask.getCall(1).args[0]).to.equal("/foo/1750233526039");
      });
    });

    describe("on an empty node", function() {
      it("removes a remote version if it has a null revision", async function() {
        const node = {
          path: "foo", common: {}, remote: { revision: null }
        };

        expect(this.rs.sync.autoMergeDocument(node)).to
          .deep.equal({ path: "foo", common: {} });
      });
    });

    it("merges mutual deletions", function() {
      const node = {
        "path": "/myfavoritedrinks/b",
        "common": { "timestamp": 1405488508303 },
        "local":  { "body": false, "timestamp": 1405488515881 },
        "remote": { "body": false, "timestamp": 1405488740722 }
      };
      const localAndRemoteRemoved = {
        "path": "/myfavoritedrinks/b",
        "common": { "timestamp": 1405488508303 }
      };

      expect(this.rs.sync.autoMergeDocument(node)).to
        .deep.equal(localAndRemoteRemoved);
    });
  });

  describe("#autoMerge", function() {
    describe("new node", function() {
      beforeEach(function() {
        this.node = {
          path: "foo",
          common: {},
          remote: { body: "new value", contentType: "new content-type", revision: "remote" }
        };
      });

      it("emits a 'change' event", function(done) {
        this.rs.local.emitChange = function(changeEvent) {
          expect(changeEvent).to.deep.equal({
            origin: "remote",
            path: "foo",
            newValue: "new value",
            oldValue: undefined,
            newContentType: "new content-type",
            oldContentType: undefined
          });
          done();
        };

        this.rs.sync.autoMerge(this.node);
      });

      it("merges the node items", function() {
        expect(this.rs.sync.autoMerge(this.node)).to.deep.equal({
          path: "foo",
          common: { body: "new value", contentType: "new content-type", revision: "remote" }
        });
      });

      describe("with zero-length body", function() {
        beforeEach(function() {
          this.node = {
            path: "foo",
            common: {},
            remote: { body: "", contentType: "new content-type", revision: "remote" }
          };
        });

        it("emits a 'change' event", function(done) {
          this.rs.local.emitChange = function(changeEvent) {
            expect(changeEvent).to.deep.equal({
              origin: "remote",
              path: "foo",
              newValue: "",
              oldValue: undefined,
              newContentType: "new content-type",
              oldContentType: undefined
            });
            done();
          };

          this.rs.sync.autoMerge(this.node);
        });

        it("merges the node items", function() {
          expect(this.rs.sync.autoMerge(this.node)).to.deep.equal({
            path: "foo",
            common: { body: "", contentType: "new content-type", revision: "remote" }
          });
        });
      });
    });

    describe("updated node", function() {
      beforeEach(function() {
        this.node = {
          path: "foo",
          common: { body: "old value", contentType: "old content-type", revision: "common" },
          remote: { body: "new value", contentType: "new content-type", revision: "remote" }
        };
      });

      it("emits a 'change' event", function(done) {
        this.rs.local.emitChange = function(changeEvent) {
          expect(changeEvent).to.deep.equal({
            origin: "remote",
            path: "foo",
            newValue: "new value",
            oldValue: "old value",
            newContentType: "new content-type",
            oldContentType: "old content-type"
          });
          done();
        };

        this.rs.sync.autoMerge(this.node);
      });

      it("merges the node items", function() {
        expect(this.rs.sync.autoMerge(this.node)).to.deep.equal({
          path: "foo",
          common: { body: "new value", contentType: "new content-type", revision: "remote" }
        });
      });

      describe("with zero-length body", function() {
        beforeEach(function() {
          this.node = {
            path: "foo",
            common: { body: "old value", contentType: "old content-type", revision: "common" },
            remote: { body: "", contentType: "new content-type", revision: "remote" }
          };
        });

        it("emits a 'change' event", function(done) {
          this.rs.local.emitChange = function(changeEvent) {
            expect(changeEvent).to.deep.equal({
              origin: "remote",
              path: "foo",
              newValue: "",
              oldValue: "old value",
              newContentType: "new content-type",
              oldContentType: "old content-type"
            });
            done();
          };

          this.rs.sync.autoMerge(this.node);
        });

        it("merges the node items", function() {
          expect(this.rs.sync.autoMerge(this.node)).to.deep.equal({
            path: "foo",
            common: { body: "", contentType: "new content-type", revision: "remote" }
          });
        });
      });
    });

    describe("deleted node", function() {
      describe("with node cached before", function() {
        beforeEach(function() {
          this.node = {
            path: "foo",
            common: { body: "foo", contentType: "bloo", revision: "common" },
            remote: { body: false, revision: "null" }
          };
        });

        it("emits a change event", function(done) {
          this.rs.local.emitChange = function(changeEvent) {
            expect(changeEvent).to.deep.equal({
              origin: "remote",
              path: "foo",
              oldValue: "foo",
              newValue: undefined,
              oldContentType: "bloo",
              newContentType: undefined
            });
            done();
          };

          this.rs.sync.autoMerge(this.node);
        });

        it("returns undefined", function() {
          expect(this.rs.sync.autoMerge(this.node)).to.be.undefined;
        });
      });

      describe("with node not cached before", function() {
        beforeEach(function() {
          this.node = {
            path: "foo",
            common: {},
            remote: { body: false, revision: "null" }
          };
        });

        it("does not emit a change event", function() {
          const emitChange = sinon.spy(this.rs.local, "emitChange");

          this.rs.sync.autoMerge(this.node);

          expect(emitChange.called).to.be.false;
        });

        it("returns undefined", function() {
          expect(this.rs.sync.autoMerge(this.node)).to.be.undefined;
        });
      });
    });
  });

  describe("#markRemoteDeletions", function() {
    describe("with empty paths", function() {
      it("returns the changed nodes", async function() {
        const changedNodes = { changed: 'nodes' };
        const res = await this.rs.sync.markRemoteDeletions([], changedNodes);
        expect(res).to.equal(changedNodes);
      });
    });

    describe("with paths given", function() {
      it("returns undefined", async function() {
        const res = await this.rs.sync.markRemoteDeletions(['foo'], {});
        expect(res).to.be.undefined;
      });
    });
  });

  describe("#finishTask", function() {
    beforeEach(function() {
      this.tasks = {
        "/example/one": {
          "action": "get",
          "path": "/example/one",
          "promise": new Promise(resolve => {
            resolve({
              "statusCode": 200,
              "body": "one",
              "contentType": "text/plain; charset=UTF-8",
              "revision": "123456abcdef"
            });
          })
        },
        "/example/two": {
          "action": "get",
          "path": "/example/two",
          "promise": new Promise(resolve => {
            resolve({
              "statusCode": 200,
              "body": "two",
              "contentType": "text/plain; charset=UTF-8",
              "revision": "123456abcdef"
            });
          })
        },
        "/example/server-error": {
          "action": "get",
          "path": "/example/server-error",
          "promise": new Promise(resolve => {
            resolve({ "statusCode": 500 });
          })
        },
        "/example/timeout": {
          "action": "get",
          "path": "/example/timeout",
          "promise": new Promise(resolve => {
            resolve({ "statusCode": "timeout" });
          })
        }
      };

      Object.keys(this.tasks).map(path => {
        this.rs.sync._tasks[path] = [];
        this.rs.sync._timeStarted[path] = this.rs.sync.now();
        this.rs.sync._running[path] = Promise.resolve(this.tasks[path]);
      });
    });

    describe("successfully completed", function() {
      it("emits 'sync-req-done' with the number of remaining tasks", async function() {
        const rsEmit = sinon.spy(this.rs, "_emit");

        await this.rs.sync.finishTask(this.tasks["/example/one"], false);

        expect(rsEmit.callCount).to.equal(1);
        expect(rsEmit.getCall(0).args[0]).to.equal("sync-req-done");
        expect(rsEmit.getCall(0).args[1]).to.have.property("tasksRemaining", 3);
      });

      it("removes the task from _running tasks", async function() {
        await this.rs.sync.finishTask(this.tasks["/example/one"], false);

        expect(Object.keys(this.rs.sync._running)).to.deep.equal([
          "/example/two", "/example/server-error", "/example/timeout"
        ]);
      });

      it("removes the task start time from _timeStarted", async function() {
        await this.rs.sync.finishTask(this.tasks["/example/one"], false);

        expect(Object.keys(this.rs.sync._timeStarted)).to.not.include("/example/one");
      });

      it("removes the task from _running tasks", async function() {
        await this.rs.sync.finishTask(this.tasks["/example/one"], false);

        expect(Object.keys(this.rs.sync._running)).to.deep.equal([
          '/example/two', '/example/server-error', '/example/timeout'
        ]);
      });

      it("removes the task start time from _timeStarted", async function() {
        await this.rs.sync.finishTask(this.tasks["/example/one"], false);

        expect(Object.keys(this.rs.sync._timeStarted)).to.not.include('/example/one');
      });

      describe("last task", function() {
        beforeEach(function() {
          this.rs.sync.collectTasks = async () => {};
          this.rs.sync._tasks = { "/example/one": this.tasks["/example/one"] };
        });

        it("marks the sync as done", async function() {
          await this.rs.sync.finishTask(this.tasks["/example/one"], false);
          expect(this.rs.sync.done).to.be.true;
        });

        it("emits 'sync-done' with positive 'completed' status", async function() {
          const rsEmit = sinon.spy(this.rs, '_emit');

          await this.rs.sync.finishTask(this.tasks["/example/one"], false);

          expect(rsEmit.callCount).to.equal(2);
          expect(rsEmit.getCall(1).args[0]).to.equal('sync-done');
          expect(rsEmit.getCall(1).args[1]).to.have.property('completed', true);
        });
      });
    });

    describe("failed to complete", function() {
      beforeEach(async function() {
        await this.rs.sync.finishTask(this.tasks["/example/one"], false);
      });

      it("removes the task from _running tasks", async function() {
        await this.rs.sync.finishTask(this.tasks["/example/one"], false);

        expect(Object.keys(this.rs.sync._running)).to.deep.equal([
          '/example/two', '/example/server-error', '/example/timeout'
        ]);
      });

      it("removes the task start time from _timeStarted", async function() {
        await this.rs.sync.finishTask(this.tasks["/example/one"], false);

        expect(Object.keys(this.rs.sync._timeStarted)).to.not.include('/example/one');
      });

      it("emits 'sync-req-done' with the number of remaining tasks", async function() {
        const rsEmit = sinon.spy(this.rs, '_emit');
        await this.rs.sync.finishTask(this.tasks["/example/server-error"], false);

        expect(rsEmit.callCount).to.equal(3); // 'error', 'sync-req-done', 'sync-done'
        expect(rsEmit.getCall(1).args[0]).to.equal('sync-req-done');
        expect(rsEmit.getCall(1).args[1]).to.have.property('tasksRemaining', 3);
      });

      it("marks the sync as done", async function() {
        await this.rs.sync.finishTask(this.tasks["/example/server-error"], false);
        expect(this.rs.sync.done).to.be.true;
      });

      it("emits 'sync-done' with negative 'completed' status", async function() {
        const rsEmit = sinon.spy(this.rs, '_emit');
        await this.rs.sync.finishTask(this.tasks["/example/server-error"], false);

        expect(rsEmit.getCall(2).args[0]).to.equal('sync-done');
        expect(rsEmit.getCall(2).args[1]).to.have.property('completed', false);
      });

      it("stops the current task cycle on server error", async function() {
        await this.rs.sync.finishTask(this.tasks["/example/server-error"], false);
        expect(Object.keys(this.rs.sync._tasks)).to.deep.equal([
          "/example/two",
          "/example/server-error",
          "/example/timeout"
        ]);
      });

      it("stops the current task cycle on timeout", async function() {
        await this.rs.sync.finishTask(this.tasks["/example/one"], false);
        await this.rs.sync.finishTask(this.tasks["/example/timeout"], false);
        expect(Object.keys(this.rs.sync._tasks)).to.deep.equal([
          "/example/two",
          "/example/server-error",
          "/example/timeout"
        ]);
      });
    });
  });

  describe("#queueGetRequest", function() {
    describe("normal operation", function() {
      beforeEach(async function() {
        this.rs.remote.connected = true;
        this.rs.remote.online = true;
        this.rs.caching.enable("/foo/");
        this.rs.local.get = async function(path) {
          if (path === "/foo/one") { return "dummy response"; }
        };
        this.rs.sync.doTasks = function() {
          // Execute callback for our queued task
          this._tasks["/foo/one"][0]();
        }.bind(this.rs.sync);

      });

      it("adds a task for the path and resolves with local data when task is finished", async function() {
        const res = await this.rs.sync.queueGetRequest("/foo/one");
        expect(res).to.equal("dummy response");
      });
    });

    describe("when not connected", function() {
      beforeEach(function() {
        this.rs.remote.connected = false;
      });

      it("get with maxAge requirement is rejected", async function() {
        await expect(this.rs.sync.queueGetRequest("/example/one")).to
          .eventually.be.rejectedWith(/remote is not connected/);
      });
    });

    describe("when not connected", function() {
      beforeEach(function() {
        this.rs.remote.connected = true;
        this.rs.remote.online = false;
      });

      it("get with maxAge requirement is rejected", async function() {
        await expect(this.rs.sync.queueGetRequest("/example/one")).to
          .eventually.be.rejectedWith(/remote is not online/);
      });
    });
  });

  describe("stale responses after session replacement", function() {
    it("does not write a held GET response into a replacement adapter", async function() {
      let releaseGet;
      this.rs.remote.get = sinon.stub().returns(
        new Promise((resolve) => { releaseGet = resolve; })
      );

      const staleSync = this.rs.sync;
      const task = await staleSync.doTask("/notes/private.txt");
      expect(task.action).to.equal("get");

      // Simulate disconnect(): tear down the old session and install a fresh
      // adapter + Sync instance.
      const replacement = new InMemoryStorage();
      const emitChange = sinon.spy(replacement, "emitChange");
      this.rs.local = replacement;
      this.rs.sync = new Sync(this.rs);

      // Release the old account's response.
      releaseGet({
        statusCode: 200,
        body: "A_ONLY",
        contentType: "text/plain",
        revision: "rev-a"
      });
      await staleSync.finishTask(task, false);

      // The replacement cache and event stream must not see A's body.
      const nodes = await replacement.getNodes(["/notes/private.txt"]);
      expect(nodes["/notes/private.txt"]).to.be.undefined;
      const res = await replacement.get("/notes/private.txt");
      expect(res.statusCode).to.equal(404);
      expect(emitChange.called).to.be.false;
    });

    it("does not apply an in-flight response and settles a waiting queueGetRequest", async function() {
      // Exercise the real dispatch flow, where finishTask() is already
      // awaiting the response when the session is replaced.
      this.rs.remote.connected = true;
      this.rs.remote.online = true;
      this.rs.sync.doTasks = this.original.doTasks;

      let releaseGet;
      this.rs.remote.get = sinon.stub().returns(
        new Promise((resolve) => { releaseGet = resolve; })
      );

      const staleSync = this.rs.sync;
      const pending = staleSync.queueGetRequest("/notes/private.txt");
      // Let the queued task start and issue its remote GET.
      await new Promise((resolve) => setTimeout(resolve, 0));

      // Replace the session while the request is still in flight.
      const replacement = new InMemoryStorage();
      const emitChange = sinon.spy(replacement, "emitChange");
      this.rs.local = replacement;
      this.rs.sync = new Sync(this.rs);

      releaseGet({
        statusCode: 200,
        body: "A_ONLY",
        contentType: "text/plain",
        revision: "rev-a"
      });

      // The stale response is discarded and the waiting request settles
      // instead of resolving with the previous account's data or hanging.
      await expect(pending).to.be.rejectedWith(/session ended/);
      const nodes = await replacement.getNodes(["/notes/private.txt"]);
      expect(nodes["/notes/private.txt"]).to.be.undefined;
      expect(emitChange.called).to.be.false;
    });

    it("settles every queued request when a parked successor is discarded", async function() {
      this.rs.remote.connected = true;
      this.rs.remote.online = true;
      this.rs.sync.doTasks = this.original.doTasks;

      const releases = {};
      this.rs.remote.get = sinon.stub().callsFake((path) => {
        return new Promise((resolve) => { releases[path] = resolve; });
      });

      const staleSync = this.rs.sync;
      const pendingA = staleSync.queueGetRequest("/notes/a.txt");
      const pendingB = staleSync.queueGetRequest("/notes/b.txt");
      // Let both tasks be dispatched; the second is parked in _finishedTasks
      // while the first awaits its response.
      await new Promise((resolve) => setTimeout(resolve, 0));

      const replacement = new InMemoryStorage();
      this.rs.local = replacement;
      this.rs.sync = new Sync(this.rs);

      releases["/notes/a.txt"]({
        statusCode: 200, body: "A_ONLY", contentType: "text/plain", revision: "a"
      });
      releases["/notes/b.txt"]({
        statusCode: 200, body: "B_ONLY", contentType: "text/plain", revision: "b"
      });

      await expect(pendingA).to.be.rejectedWith(/session ended/);
      await expect(pendingB).to.be.rejectedWith(/session ended/);
      const nodes = await replacement.getNodes(["/notes/a.txt", "/notes/b.txt"]);
      expect(nodes["/notes/a.txt"]).to.be.undefined;
      expect(nodes["/notes/b.txt"]).to.be.undefined;
    });

    it("settles a request whose task was never started", async function() {
      this.rs.remote.connected = true;
      this.rs.remote.online = true;
      this.rs.sync.doTasks = this.original.doTasks;

      const releases = {};
      this.rs.remote.get = sinon.stub().callsFake((path) => {
        return new Promise((resolve) => { releases[path] = resolve; });
      });

      const staleSync = this.rs.sync;
      staleSync.numThreads = 1; // keep the second request queued but not started
      const pendingA = staleSync.queueGetRequest("/notes/a.txt");
      const pendingB = staleSync.queueGetRequest("/notes/b.txt");
      await new Promise((resolve) => setTimeout(resolve, 0));

      const replacement = new InMemoryStorage();
      this.rs.local = replacement;
      this.rs.sync = new Sync(this.rs);

      releases["/notes/a.txt"]({
        statusCode: 200, body: "A_ONLY", contentType: "text/plain", revision: "a"
      });

      await expect(pendingA).to.be.rejectedWith(/session ended/);
      await expect(pendingB).to.be.rejectedWith(/session ended/);
      const nodes = await replacement.getNodes(["/notes/a.txt", "/notes/b.txt"]);
      expect(nodes["/notes/a.txt"]).to.be.undefined;
      expect(nodes["/notes/b.txt"]).to.be.undefined;
    });

    it("does not write when the session is replaced while handleResponse awaits the cache", async function() {
      const originalLocal = this.rs.local;
      const staleSync = this.rs.sync;

      // Hold the cache read that completeFetch() performs after the response
      // has already been deemed current.
      let releaseGetNodes;
      const getNodesStub = sinon.stub(originalLocal, "getNodes").returns(
        new Promise((resolve) => { releaseGetNodes = resolve; })
      );
      const setNodesSpy = sinon.spy(originalLocal, "setNodes");

      const task = {
        action: "get",
        path: "/notes/private.txt",
        promise: Promise.resolve({
          statusCode: 200,
          body: "A_ONLY",
          contentType: "text/plain",
          revision: "rev-a"
        })
      };

      const finished = staleSync.finishTask(task, false);
      // Let finishTask() await the response and enter handleResponse().
      await new Promise((resolve) => setTimeout(resolve, 0));

      // Replace the session while completeFetch() is awaiting the cache read.
      const replacement = new InMemoryStorage();
      const emitChange = sinon.spy(replacement, "emitChange");
      this.rs.local = replacement;
      this.rs.sync = new Sync(this.rs);

      releaseGetNodes({});
      await finished;

      expect(getNodesStub.called).to.be.true;
      // The stale cache read must not lead to a write on either adapter.
      expect(setNodesSpy.called).to.be.false;
      const nodes = await replacement.getNodes(["/notes/private.txt"]);
      expect(nodes["/notes/private.txt"]).to.be.undefined;
      expect(emitChange.called).to.be.false;
    });

    it("does not read the cache for a task queued before the session ended", async function() {
      const originalLocal = this.rs.local;
      const staleSync = this.rs.sync;

      // Hold the local update queue so the task waits behind it.
      let releaseQueue;
      const gate = new Promise((resolve) => { releaseQueue = resolve; });
      const held = originalLocal.withLocalUpdate(() => gate);
      const pending = staleSync.doTask("/notes/private.txt");
      const getNodesSpy = sinon.spy(originalLocal, "getNodes");

      this.rs.local = new InMemoryStorage();
      this.rs.sync = new Sync(this.rs);

      releaseQueue();
      await held;

      await expect(pending).to.be.rejectedWith(/session ended/);
      expect(getNodesSpy.called).to.be.false;
    });

    it("observes a discarded task's rejection to avoid an unhandled rejection", async function() {
      const unhandled = [];
      const onUnhandled = (reason) => { unhandled.push(reason); };
      process.on("unhandledRejection", onUnhandled);
      try {
        const staleSync = this.rs.sync;
        let rejectGet;
        const promise = new Promise((resolve, reject) => { rejectGet = reject; });
        const task = { action: "get", path: "/notes/private.txt", promise };

        this.rs.local = new InMemoryStorage();
        this.rs.sync = new Sync(this.rs);

        // finishTask() hits the stale-session guard and discards the task
        // without ever awaiting its promise.
        await staleSync.finishTask(task, false);

        rejectGet(new Error("held request failed"));

        // Give the runtime a couple of turns to surface a rejection.
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(unhandled).to.be.empty;
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });
  });

  describe("Edge cases", function() {
    describe("Syncing multiple new documents in the same folder while there are local changes", function() {
      beforeEach(function(done) {
        this.rs.remote.connected = true;
        this.rs.remote.online = true;
        this.rs.sync.doTasks = this.original.doTasks;
        this.rs.sync.doTask = async function(path) {
          return {
            action: 'get',
            path,
            promise: Promise.resolve({
              statusCode: 200,
              body: path,
              contentType: 'text/plain',
              revision: path
            })
          };
        };
        this.rs.sync._tasks = {
          '/foo/2': [], '/foo/3': [], '/foo/4': [], '/foo/5': [],
          '/foo/6': [], '/foo/7': [], '/foo/8': [], '/foo/9': [],
          '/foo/10': [], '/foo/11': [],
        };
        this.rs.local.setNodes({
          '/foo/': {
            path: '/foo/',
            common: {
              itemsMap: { '1': true, },
              revision: 'remotefolderrevision',
              timestamp: 1397210425598,
            },
            local: {
              itemsMap: { '1': true },
              revision: 'localfolderrevision',
              timestamp: 1397210425612
            }
          },
          '/foo/1': {
            path: '/foo/1',
            local: { body: '/foo/1', contentType: 'test/plain', timestamp: 1234567891000 }
          }
        });

        this.rs.on('sync-done', () => done());
        this.rs.sync.doTasks();
      });

      it("merges the folder without missing any documents", async function() {
        const nodes = await this.rs.local.getNodes(['/foo/']);
        const node = nodes['/foo/'];
        expect(node.local.itemsMap).to.deep.equal({
          '1': true,
          '2': true,
          '3': true,
          '4': true,
          '5': true,
          '6': true,
          '7': true,
          '8': true,
          '9': true,
          '10': true,
          '11': true,
        });
      });
    });
  });
});
