/**
 * TODO rewrite, doesn't expose GPD anymore, it's in cachinglayer now
 *
 * This file exposes a get/put/delete interface, accessing data in an IndexedDB.
 *
 * There are multiple parts to this interface:
 *
 *   The RemoteStorage integration:
 *     - IndexedDB._rs_supported() determines if IndexedDB support
 *       is available. If it isn't, RemoteStorage won't initialize the feature.
 *     - IndexedDB._rs_init() initializes the feature. It returns
 *       a promise that is fulfilled as soon as the database has been opened and
 *       migrated.
 *
 *   The storage interface (IndexedDB object):
 *     - Usually this is accessible via "remoteStorage.local"
 *     - #get() takes a path and returns a promise.
 *     - #put() takes a path, body and contentType and also returns a promise.
 *     - #delete() takes a path and also returns a promise.
 *     - #on('change', ...) events, being fired whenever something changes in
 *       the storage. Change events roughly follow the StorageEvent pattern.
 *       They have "oldValue" and "newValue" properties, which can be used to
 *       distinguish create/update/delete operations and analyze changes in
 *       change handlers. In addition they carry a "origin" property, which
 *       is either "window", "local", or "remote". "remote" events are fired
 *       whenever a change comes in from Sync.
 *
 *   The sync interface (also on IndexedDB object):
 *     - #getNodes([paths]) returns the requested nodes in a promise.
 *     - #setNodes(map) stores all the nodes given in the (path -> node) map.
 *
 * @interface
 */

import type { RSNode, RSNodes } from './interfaces/rs_node';
import EventHandling from './eventhandling';
import CachingLayer from './cachinglayer';
import log from './log';
import {
  applyMixins,
  deepClone,
  getGlobalContext
} from './util';
import type RemoteStorage from './remotestorage';

const DB_VERSION = 2;

const DEFAULT_DB_NAME = 'remotestorage';

// How long to wait for other connections before giving up on a blocked delete
const DELETE_BLOCKED_TIMEOUT = 5000;

// TODO very weird that this is re-assigned
let DEFAULT_DB;

// Connections we closed because another tab wanted to delete or upgrade the database
const closedByVersionChange = new WeakSet<IDBDatabase>();

class IndexedDB extends CachingLayer {
  db: any;
  getsRunning: number;
  putsRunning: number;
  changesQueued: { [key: string]: unknown };
  changesRunning: { [key: string]: unknown };
  commitSlownessWarning: any; // TODO null | number (but node's setInterval returns an unknown type)
  private commitWaiters: { resolve: () => void; reject: (err: unknown) => void }[] = [];
  private commitError: unknown;
  private flushing = false;
  reopening: Promise<any> | null; // TODO Promise<IDBDatabase> once this.db is typed
  disposed = false; // set by closeDB(), so stale operations don't reopen a deleted database

  constructor(database) {
    super();
    this.addEvents(['change', 'local-events-done']);

    this.db = database || DEFAULT_DB;

    if (!this.db) {
      // TODO shouldn't this throw an error?
      log("[IndexedDB] Failed to open DB");
      return undefined;
    }

    this.getsRunning = 0;
    this.putsRunning = 0;

    /**
     * Given a node for which uncommitted changes exist, this cache
     * stores either the entire uncommitted node, or false for a deletion.
     * The node's path is used as the key.
     *
     * changesQueued stores changes for which no IndexedDB transaction has
     * been started yet.
     */
    this.changesQueued = {};

    /**
     * Given a node for which uncommitted changes exist, this cache
     * stores either the entire uncommitted node, or false for a deletion.
     * The node's path is used as the key.
     *
     * At any time there is at most one IndexedDB transaction running.
     * changesRunning stores the changes that are included in that currently
     * running IndexedDB transaction, or if none is running, of the last one
     * that ran.
     */
    this.changesRunning = {};

    // TODO document
    this.commitSlownessWarning = null;
  }

  /**
   * TODO: Document
   */
  async getNodes (paths: string[]): Promise<RSNodes> {
    const misses = [], fromCache = {};
    for (let i = 0, len = paths.length; i < len; i++) {
      if (this.changesQueued[paths[i]] !== undefined) {
        fromCache[paths[i]] = deepClone(this.changesQueued[paths[i]] || undefined);
      } else if (this.changesRunning[paths[i]] !== undefined) {
        fromCache[paths[i]] = deepClone(this.changesRunning[paths[i]] || undefined);
      } else {
        misses.push(paths[i]);
      }
    }
    if (misses.length > 0) {
      return this.getNodesFromDb(misses).then(function (nodes) {
        for (const i in fromCache) {
          nodes[i] = fromCache[i];
        }
        return nodes;
      });
    } else {
      return fromCache;
    }
  }

  /**
   * TODO: Document
   */
  async setNodes (nodes: RSNodes): Promise<void> {
    for (const i in nodes) {
      this.changesQueued[i] = nodes[i] || false;
    }
    this.maybeFlush();
  }

  /**
   * TODO: Document
   */
  maybeFlush (): void {
    if (this.putsRunning === 0) {
      this.flushChangesQueued();
    } else {
      if (!this.commitSlownessWarning) {
        this.commitSlownessWarning = global.setInterval(function () {
          console.warn('WARNING: waited more than 10 seconds for previous commit to finish');
        }, 10000);
      }
    }
  }

  /**
   * TODO: Document
   */
  flushChangesQueued (): void {
    if (this.commitSlownessWarning) {
      clearInterval(this.commitSlownessWarning);
      this.commitSlownessWarning = null;
    }
    if (Object.keys(this.changesQueued).length > 0) {
      this.changesRunning = this.changesQueued;
      this.changesQueued = {};
      // Counts as running until the outcome below is recorded.
      this.flushing = true;
      this.setNodesInDb(this.changesRunning).then(() => {
        // Committed nodes are read from the database again, which other tabs
        // may have updated since.
        this.changesRunning = {};
      }, (err) => {
        log('[IndexedDB] Failed to commit changes', err);
        // Don't serve the uncommitted nodes; report the failure to the writer.
        this.changesRunning = {};
        this.commitError = err;
      }).then(() => {
        this.flushing = false;
        this.flushChangesQueued();
      });
    } else if (this.putsRunning === 0 && this.commitWaiters.length > 0) {
      // With no waiters, keep the error for the next waitForCommit call.
      const waiters = this.commitWaiters;
      const err = this.commitError;
      this.commitWaiters = [];
      this.commitError = undefined;
      waiters.forEach(w => err ? w.reject(err) : w.resolve());
    }
  }

  /**
   * Resolves once all queued changes have been written to the database, or
   * rejects if writing them failed.
   *
   * @internal
   */
  protected waitForCommit (): Promise<void> {
    if (!this.flushing && this.putsRunning === 0 && Object.keys(this.changesQueued).length === 0) {
      const err = this.commitError;
      this.commitError = undefined;
      return err ? Promise.reject(err) : Promise.resolve();
    }
    return new Promise((resolve, reject) => { this.commitWaiters.push({ resolve, reject }); });
  }

  /**
   * Tabs sharing this database coordinate updates through this Web Lock.
   *
   * @internal
   */
  protected sharedLockName (): string {
    return `remotestorage:indexeddb:${this.db.name}`;
  }

  /**
   * Retrieve nodes from the database
   *
   * @internal
   */
  async getNodesFromDb (paths: string[]): Promise<RSNodes> {
    const db = this.isClosed() ? await this.reopenDB() : this.db;

    return new Promise((resolve, reject) => {

      const transaction = db.transaction(['nodes'], 'readonly');
      const nodes = transaction.objectStore('nodes');
      const retrievedNodes = {};

      this.getsRunning++;

      paths.map((path: string) => {
        nodes.get(path).onsuccess = (evt) => {
          retrievedNodes[path] = evt.target.result;
        };
      });

      transaction.oncomplete = () => {
        resolve(retrievedNodes);
        this.getsRunning--;
      };

      transaction.onerror = transaction.onabort = () => {
        reject('get transaction error/abort');
        this.getsRunning--;
      };
    });
  }

  /**
   * Store nodes in the database
   *
   * @internal
   */
  async setNodesInDb (nodes: { [key: string]: unknown }): Promise<void> {
    // Count the put before waiting for a reopen, so maybeFlush() doesn't start
    // a second flush in the meantime
    this.putsRunning++;

    let transaction: IDBTransaction;
    try {
      const db = this.isClosed() ? await this.reopenDB() : this.db;
      transaction = db.transaction(['nodes'], 'readwrite');
    } catch (e) {
      this.putsRunning--;
      throw e;
    }

    return new Promise((resolve, reject) => {

      const nodesStore = transaction.objectStore('nodes');
      const startTime = new Date().getTime();
      let settled = false;
      // A failed write fires both error and abort; count it as finished once.
      const finish = (err?: unknown): void => {
        if (settled) { return; }
        settled = true;
        this.putsRunning--;
        if (err) { reject(err); } else { resolve(); }
      };

      log('[IndexedDB] Starting puts', nodes, this.putsRunning);

      for (const path in nodes) {
        const node = nodes[path];
        try {
          if (typeof (node) === 'object') {
            nodesStore.put(node);
          } else {
            nodesStore.delete(path);
          }
        } catch (e) {
          log('[IndexedDB] Error while writing', path, node, e);
          try { transaction.abort(); } catch (abortError) { /* already inactive */ }
          finish(e);
          return;
        }
      }

      transaction.oncomplete = () => {
        log('[IndexedDB] Finished puts', nodes, this.putsRunning - 1, (new Date().getTime() - startTime) + 'ms');
        finish();
      };

      transaction.onerror = () => { finish('transaction error'); };
      transaction.onabort = () => { finish('transaction abort'); };

    });
  }

  /**
   * TODO: Document
   */
  // TODO add real types once known
  reset (callback: (p: unknown) => unknown): void {
    const dbName = this.db.name;

    this.db.close();

    IndexedDB.clean(dbName, (cleanErr) => {
      if (cleanErr) {
        log(`[IndexedDB] Error while resetting database ${dbName}:`, cleanErr);
      }
      // Reopen even if the delete failed, so this instance doesn't keep a closed handle
      IndexedDB.open(dbName, (err, other) => {
        if (err) {
          log(`[IndexedDB] Error while resetting database ${dbName}:`, err);
        } else {
          // hacky!
          this.db = other;
        }
        if (typeof callback === 'function') {
          callback(self);
        }
      });
    });
  }

  /**
   * Whether the connection was closed because another tab deleted or
   * upgraded the database. Checked before awaiting a reopen, so
   * transactions on an open connection still start synchronously.
   *
   * @internal
   */
  isClosed (): boolean {
    return closedByVersionChange.has(this.db);
  }

  /**
   * Reopen the database after the connection was closed on versionchange.
   * Concurrent callers share one reopen.
   *
   * @internal
   */
  reopenDB (): Promise<any> {
    if (this.disposed) {
      return Promise.reject(new Error('IndexedDB backend was closed'));
    }
    if (!this.reopening) {
      const closed = this.db;
      log(`[IndexedDB] Reopening database "${closed.name}" after versionchange`);

      this.reopening = new Promise((resolve, reject) => {
        IndexedDB.open(closed.name, (err, db?: IDBDatabase) => {
          this.reopening = null;
          if (err) {
            reject(err);
            return;
          }
          if (this.disposed) {
            db.close();
            reject(new Error('IndexedDB backend was closed'));
            return;
          }
          db.onerror = closed.onerror;
          if (DEFAULT_DB === closed) { DEFAULT_DB = db; }
          this.db = db;
          resolve(db);
        });
      });
    }

    return this.reopening;
  }

  /**
   * TODO: Document
   */
  async forAllNodes (cb: (node: RSNode) => void): Promise<void> {
    const db = this.isClosed() ? await this.reopenDB() : this.db;

    return new Promise((resolve/*, reject*/) => {

      const transaction = db.transaction(['nodes'], 'readonly');
      const cursorReq = transaction.objectStore('nodes').openCursor();

      cursorReq.onsuccess = (evt) => {
        const cursor = evt.target.result;

        if (cursor) {
          cb(cursor.value);
          cursor.continue();
        } else {
          resolve();
        }
      };
    });
  }

  /**
   * Close the database once running writes have finished. The backend can't
   * be used or reopened afterwards.
   */
  closeDB (): Promise<void> {
    this.disposed = true;

    return new Promise((resolve) => {
      const tryClose = (): void => {
        if (this.putsRunning === 0) { // check if we are currently writing to the DB
          this.db.close();
          resolve();
        } else {
          setTimeout(tryClose, 100); // try again a little later
        }
      };
      tryClose();
    });
  }

  /**
   * TODO: Document
   */
  // TODO add real types once known
  static open (name: string, cb: (p: unknown, p2?: unknown) => unknown) {
    // The timeout and a late success could both call back; only the first counts
    let settled = false;
    const callback = (err: unknown, db?: IDBDatabase): void => {
      if (settled) {
        if (db) { db.close(); }
        return;
      }
      settled = true;
      cb(err, db);
    };

    const timer = setTimeout(function () {
      callback("timeout trying to open db");
    }, 10000);

    try {
      const req = indexedDB.open(name, DB_VERSION);

      req.onerror = function () {
        log('[IndexedDB] Opening DB failed', req);

        clearTimeout(timer);
        callback(req.error);
      };

      req.onupgradeneeded = function (event) {
        const db = req.result;

        log("[IndexedDB] Upgrade: from ", event.oldVersion, " to ", event.newVersion);

        if (!db.objectStoreNames.contains('nodes')) {
          log("[IndexedDB] Creating object store: nodes");
          db.createObjectStore('nodes', {keyPath: 'path'});
        }

        if (!db.objectStoreNames.contains('changes')) {
          log("[IndexedDB] Creating object store: changes");
          db.createObjectStore('changes', {keyPath: 'path'});
        }
      };

      req.onsuccess = function () {
        clearTimeout(timer);

        // check if all object stores exist
        const db = req.result;
        if (!db.objectStoreNames.contains('nodes') || !db.objectStoreNames.contains('changes')) {
          log("[IndexedDB] Missing object store. Resetting the database.");
          db.close();
          IndexedDB.clean(name, function (err) {
            if (err) {
              callback(err);
              return;
            }
            IndexedDB.open(name, callback);
          });
          return;
        }

        // Let another tab delete or upgrade the database instead of blocking it
        db.onversionchange = () => {
          db.close();
          closedByVersionChange.add(db);
        };

        callback(null, db);
      };
    } catch (error) {
      log("[IndexedDB] Failed to open database: " + error);
      log("[IndexedDB] Resetting database and trying again.");

      clearTimeout(timer);

      IndexedDB.clean(name, function (err) {
        if (err) {
          callback(err);
          return;
        }
        IndexedDB.open(name, callback);
      });
    }
  }

  /**
   * Cleanup: Delete IndexedDB database
   */
  static clean (databaseName: string, cb: (err?: unknown) => void) {
    const req = indexedDB.deleteDatabase(databaseName);
    let blockedTimer = null;
    let settled = false;
    const callback = (err?: unknown): void => {
      if (settled) { return; }
      settled = true;
      clearTimeout(blockedTimer);
      cb(err);
    };

    req.onblocked = function (evt) {
      console.warn(`Deleting IndexedDB database "${databaseName}" is blocked by another open connection`, evt);
      // Our own closing connection can block briefly, so only give up if the
      // delete stays blocked. It still goes ahead once the other connections close.
      if (!blockedTimer) {
        blockedTimer = setTimeout(() => {
          callback(new Error(`Deleting IndexedDB database "${databaseName}" is blocked by another open connection`));
        }, DELETE_BLOCKED_TIMEOUT);
      }
    };

    req.onsuccess = function () {
      log(`[IndexedDB] Deleted database "${databaseName}"`);
      callback();
    };

    // TODO check if this does anything as onabort does not exist on type according to ts
    req.onerror = (req as any).onabort = function (evt) {
      console.error('Failed to remove database "' + databaseName + '"', evt);
      callback(req.error || new Error(`Failed to remove database "${databaseName}"`));
    };
  }

  /**
   * Initialize the IndexedDB backend.
   *
   * @param {Object} remoteStorage - RemoteStorage instance
   *
   * @protected
   */
  static _rs_init (remoteStorage: RemoteStorage): Promise<void> {
    return new Promise((resolve, reject) => {

      IndexedDB.open(DEFAULT_DB_NAME, function (err, db?: IDBDatabase) {
        if (err) {
          reject(err);
        } else {
          if (!db) {
            reject(new Error('IndexedDB opened without a database instance'));
            return;
          }
          DEFAULT_DB = db;
          // TODO Use specific type
          (db as any).onerror = evt => {
            remoteStorage._emit('error', IndexedDB.eventToError(evt));
          };
          resolve();
        }
      });
    });
  }

  /**
   * Inform about the availability of the IndexedDB backend.
   *
   * @param {Object} rs - RemoteStorage instance
   * @returns {Boolean}
   *
   * @protected
   */
  static _rs_supported (): Promise<void> {
    return new Promise((resolve, reject) => {

      const context = getGlobalContext();

      // FIXME: this is causing an error in chrome
      // context.indexedDB = context.indexedDB    || context.webkitIndexedDB ||
      //                    context.mozIndexedDB || context.oIndexedDB      ||
      //                    context.msIndexedDB;

      // Detect browsers with known IndexedDb issues (e.g. Android pre-4.4)
      let poorIndexedDbSupport = false;
      if (typeof navigator !== 'undefined' &&
        navigator.userAgent.match(/Android (2|3|4\.[0-3])/)) {
        // Chrome and Firefox support IndexedDB
        if (!navigator.userAgent.match(/Chrome|Firefox/)) {
          poorIndexedDbSupport = true;
        }
      }

      if ('indexedDB' in context && !poorIndexedDbSupport) {
        try {
          const check = indexedDB.open("rs-check");
          check.onerror = function (/* event */) {
            reject();
          };
          check.onsuccess = function (/* event */) {
            check.result.close();
            indexedDB.deleteDatabase("rs-check");
            resolve();
          };
        } catch (e) {
          reject();
        }
      } else {
        reject();
      }

    });
  }

  /**
   * Remove IndexedDB as a backend.
   *
   * @param {Object} remoteStorage - RemoteStorage instance
   *
   * @protected
   */
  static async _rs_cleanup (remoteStorage: RemoteStorage): Promise<void> {
    // Close our own connection first, so the delete below doesn't send it a
    // versionchange and make it reopen the database with queued changes
    if (remoteStorage.local instanceof IndexedDB) {
      await remoteStorage.local.closeDB();
    }

    return new Promise((resolve/*, reject*/) => {
      IndexedDB.clean(DEFAULT_DB_NAME, (err) => {
        if (err) {
          // Disconnecting still completes, but the app should know the cache is still there
          remoteStorage._emit('error', err);
        }
        resolve();
      });
    });
  }

  static eventToError(evt: Event) : Error {
    const transaction = (evt?.target as IDBTransaction);
    const error = transaction?.error;
    if (error) {
      return error;
    } else {
      if (transaction?.db?.name) {
        const storeNamesList = transaction.objectStoreNames;
        const storeNames = storeNamesList
          ? Array.from(storeNamesList as unknown as ArrayLike<string>).join(', ')
          : '';
        return new Error(`Error in store(s) “${storeNames}” in database “${transaction.db.name}”`);
      } else {
        return new Error('Unknown IndexedDB error');
      }
    }
  }

  diffHandler() {
    // empty
  }
}

// TODO move to CachingLayer, same for all layers
interface IndexedDB extends EventHandling {}
applyMixins(IndexedDB, [EventHandling]);

export = IndexedDB;
