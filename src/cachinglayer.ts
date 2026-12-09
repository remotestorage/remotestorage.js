import type { ChangeObj } from './interfaces/change_obj';
import type { QueuedRequestResponse } from './interfaces/queued_request_response';
import type { RSEvent } from './interfaces/rs_event';
import type { RSItem, RSNode, RSNodes, ProcessNodes } from './interfaces/rs_node';
import Env from './env';
import EventHandling from './eventhandling';
import config from './config';
import log from './log';
import {
  applyMixins,
  deepClone,
  equal,
  globalContext,
  isDocument,
  isFolder,
  pathsFromRoot,
  stripLegacyCharsetBinary
} from './util';

function getLatest (node: RSNode): RSItem {
  if (typeof (node) !== 'object' || typeof (node.path) !== 'string') {
    return;
  }
  if (isFolder(node.path)) {
    if (node.local && node.local.itemsMap) {
      return node.local;
    }
    if (node.common && node.common.itemsMap) {
      return node.common;
    }
  } else {
    if (node.local) {
      if (node.local.body && node.local.contentType) {
        return node.local;
      }
      if (node.local.body === false) {
        return;
      }
    }
    if (node.common && node.common.body && node.common.contentType) {
      return node.common;
    }
  }
}

function isOutdated (nodes: RSNodes, maxAge: number): boolean {
  for (const path in nodes) {
    if (nodes[path] && nodes[path].remote) {
      return true;
    }

    const nodeVersion = getLatest(nodes[path]);

    if (nodeVersion && nodeVersion.timestamp && (new Date().getTime()) - nodeVersion.timestamp <= maxAge) {
      return false;
    } else if (!nodeVersion) {
      return true;
    }
  }
  return true;
}


function makeNode (path: string): RSNode {
  const node: RSNode = {path: path, common: {}};

  if (isFolder(path)) {
    node.common.itemsMap = {};
  }
  return node;
}

function updateFolderNodeWithItemName (node: RSNode, itemName: string): RSNode {
  if (!node.common) {
    node.common = {
      itemsMap: {}
    };
  }
  if (!node.common.itemsMap) {
    node.common.itemsMap = {};
  }
  if (!node.local) {
    node.local = deepClone(node.common);
  }
  if (!node.local.itemsMap) {
    node.local.itemsMap = node.common.itemsMap;
  }
  node.local.itemsMap[itemName] = true;

  return node;
}

/**
 * This module defines functions that are mixed into remoteStorage.local when
 * it is instantiated (currently one of indexeddb.js, localstorage.js, or
 * inmemorystorage.js).
 *
 * All remoteStorage.local implementations should therefore implement
 * this.getNodes, this.setNodes, and this.forAllNodes. The rest is blended in
 * here to create a GPD (get/put/delete) interface which the BaseClient can
 * talk to.
 *
 * @interface
 */

abstract class CachingLayer {
  // FIXME
  // this process of updating nodes needs to be heavily documented first, then
  // refactored. Right now it's almost impossible to refactor as there's no
  // explanation of why things are implemented certain ways or what the goal(s)
  // of the behavior are. -slvrbckt (+1 -les)
  private _localUpdates: Promise<void> = Promise.resolve();


  /**
   * Serialize local read–modify–write operations, including sync reconciliation.
   * Acquire before reading and release after persisting. Callbacks must not await
   * another queued operation; sync's internal helpers run within the outer job.
   * Backends whose storage is shared between browser tabs also hold a Web Lock
   * (when the browser supports it), so tabs don't overwrite each other's updates.
   * @internal
   */
  withLocalUpdate<T> (update: () => Promise<T>): Promise<T> {
    const result = this._localUpdates.then(() => this._withSharedLock(update));
    // A rejected operation must not prevent subsequent writes from running.
    this._localUpdates = result.then(() => undefined, () => undefined);
    // Return a derived promise: the handler above marks `result` as handled,
    // which would hide an unobserved rejection from the caller.
    return result.then(value => value);
  }

  /**
   * Name of the Web Lock guarding storage that other tabs can write to, or
   * `undefined` when the storage belongs to this instance alone.
   * @internal
   */
  protected sharedLockName (): string | undefined {
    return undefined;
  }

  /**
   * Resolves once every node passed to `setNodes` so far has been persisted,
   * so the next lock holder (possibly in another tab) reads it from storage.
   * @internal
   */
  protected waitForCommit (): Promise<void> {
    return Promise.resolve();
  }

  private _withSharedLock<T> (update: () => Promise<T>): Promise<T> {
    const name = this.sharedLockName();
    const locks: LockManager | undefined = globalContext.navigator?.locks;
    // Wait for the commit even without a lock, so a failed write is reported.
    const run = async (): Promise<T> => {
      try {
        const result = await update();
        await this.waitForCommit();
        return result;
      } catch (err) {
        // Wait for the commit even on failure, so the lock is not released
        // while the write buffer drains. Swallow its error to keep the
        // update's own error: a failed commit must not mask why the update
        // failed (e.g. a session that ended mid-operation).
        await this.waitForCommit().catch(() => undefined);
        throw err;
      }
    };
    if (!name || !locks) { return run(); }

    return locks.request(name, run);
  }

  // functions that will be overwritten
  // ----------------------------------
  abstract getNodes(paths: string[]): Promise<RSNodes>;

  abstract diffHandler(...args: any[]);

  abstract forAllNodes(cb: (node) => any): Promise<void>;

  abstract setNodes(nodes: RSNodes): Promise<void>;

  /**
   * Broadcast channel, used to inform other tabs about change events
   */
  broadcastChannel: BroadcastChannel;

  constructor () {
    const env = new Env();
    if (env.isBrowser() && !!globalContext["BroadcastChannel"]) {
      this.broadcastChannel = new BroadcastChannel('remotestorage:changes');
      // Listen for change events from other tabs, and re-emit here
      this.broadcastChannel.onmessage = (event: MessageEvent) => {
        this.emitChange(event.data);
      };
    }
  }

  // --------------------------------------------------

  // TODO: improve our code structure so that this function
  // could call sync.queueGetRequest directly instead of needing
  // this hacky third parameter as a callback
  async get (path: string, maxAge: number, queueGetRequest: (path2: string) => Promise<QueuedRequestResponse>): Promise<QueuedRequestResponse> {
    if (typeof (maxAge) === 'number') {
      return this.getNodes(pathsFromRoot(path))
        .then((objs) => {
          const node: RSNode = objs[path];
          const item: RSItem = getLatest(node);

          if (isOutdated(objs, maxAge)) {
            return queueGetRequest(path);
          } else if (item) {
            return this._itemResponse(path, node, item);
          } else {
            return { statusCode: 404 };
          }
        });
    } else {
      return this.getNodes([path])
        .then((objs) => {
          const node: RSNode = objs[path];
          const item: RSItem = getLatest(node);

          if (item) {
            return this._itemResponse(path, node, item);
          } else {
            return {statusCode: 404};
          }
        });
    }
  }

  /**
   * Build the cached response for a single item.
   *
   * For folders, this produces a listing with the same shape as the wire
   * client returns for a fresh remote folder description: each child name maps
   * to its metadata object, or to `true` when no remote metadata is known (for
   * example a locally created item that has not been synced yet). Children
   * marked as deleted (`false` in the itemsMap) are omitted.
   */
  private _itemResponse (path: string, node: RSNode, item: RSItem): QueuedRequestResponse {
    let body: string | object;

    if (isFolder(path)) {
      body = this._folderListing(node, item);
    } else {
      body = item.body || item.itemsMap;
    }

    return {
      statusCode: 200,
      body: body,
      contentType: stripLegacyCharsetBinary(item.contentType || null)
    };
  }

  /**
   * Compose the cached folder listing body for `get`.
   *
   * Child existence is taken from the itemsMap of the latest version (`local`
   * if present, otherwise `common`). Metadata is read from `common.itemsMeta`
   * only: a folder's `local` copy can be a stale clone of an older `common`,
   * so it must not be used as a metadata source.
   */
  private _folderListing (node: RSNode, item: RSItem): { [key: string]: unknown } {
    const listing: { [key: string]: unknown } = {};
    const itemsMap = item.itemsMap || {};
    const itemsMeta = (node && node.common && node.common.itemsMeta) || {};

    for (const itemName in itemsMap) {
      if (!Object.prototype.hasOwnProperty.call(itemsMap, itemName)) { continue; }
      if (itemsMap[itemName] === false) { continue; }

      const meta = Object.prototype.hasOwnProperty.call(itemsMeta, itemName)
        ? itemsMeta[itemName]
        : undefined;
      listing[itemName] = meta ? deepClone(meta) : true;
    }

    return listing;
  }

  async put (path: string, body: string | ArrayBuffer | ArrayBufferView, contentType: string): Promise<QueuedRequestResponse> {
    const paths = pathsFromRoot(path);

    function _processNodes(nodePaths: string[], nodes: RSNodes): RSNodes {
      try {
        for (let i = 0, len = nodePaths.length; i < len; i++) {
          const nodePath = nodePaths[i];
          let node = nodes[nodePath];
          let previous: RSItem;

          if (!node) {
            nodes[nodePath] = node = makeNode(nodePath);
          }

          // Document
          if (i === 0) {
            previous = getLatest(node);
            node.local = {
              body: body,
              contentType: contentType,
              previousBody: (previous ? previous.body : undefined),
              previousContentType: (previous ? previous.contentType : undefined),
            };
          }
          // Folder
          else {
            const itemName = nodePaths[i - 1].substring(nodePath.length);
            node = updateFolderNodeWithItemName(node, itemName);
          }
        }
        return nodes;
      } catch (e) {
        log('[Cachinglayer] Error during PUT', nodes, e);
        throw e;
      }
    }

    return this._updateNodes(paths, _processNodes);
  }

  async delete (path: string, remoteConnected: boolean): Promise<QueuedRequestResponse> {
    const paths = pathsFromRoot(path);

    return this._updateNodes(paths, function (nodePaths, nodes) {
      for (let i = 0, len = nodePaths.length; i < len; i++) {
        const nodePath = nodePaths[i];
        const node = nodes[nodePath];
        let previous;

        if (!node) {
          console.error('Cannot delete non-existing node ' + nodePath);
          continue;
        }

        if (i === 0) {
          // Document
          previous = getLatest(node);
          node.local = {
            body: remoteConnected ? false : undefined,
            previousBody: (previous ? previous.body : undefined),
            previousContentType: (previous ? previous.contentType : undefined),
          };
        } else {
          // Folder
          if (!node.local) {
            node.local = deepClone(node.common);
          }
          const itemName = nodePaths[i - 1].substring(nodePath.length);
          delete node.local.itemsMap[itemName];

          if (node.local.itemsMeta) {
            delete node.local.itemsMeta[itemName];
          }

          if (Object.getOwnPropertyNames(node.local.itemsMap).length > 0) {
            // This folder still contains other items, don't remove any further ancestors
            break;
          }
        }
      }

      return nodes;
    });
  }

  flush(path: string): Promise<void> {
    return this.withLocalUpdate(() => this._flush(path));
  }

  private _flush(path: string): Promise<void> {
    return this._getAllDescendentPaths(path).then((paths: string[]) => {
      return this.getNodes(paths);
    }).then(async (nodes: RSNodes) => {
      const changes: ChangeObj[] = [];
      for (const nodePath in nodes) {
        const node = nodes[nodePath];

        if (node && node.common && node.local) {
          changes.push({
            path: node.path,
            origin: 'local',
            oldValue: (node.local.body === false ? undefined : node.local.body),
            newValue: (node.common.body === false ? undefined : node.common.body)
          });
        }
        nodes[nodePath] = undefined;
      }

      await this.setNodes(nodes);
      // Announce changes only once they are persisted; a failed commit rejects.
      await this.waitForCommit();
      changes.forEach(change => this.emitChange(change));
    });
  }

  /**
   * Emit a change event
   */
  emitChange(obj: ChangeObj): void {
    if (config.changeEvents[obj.origin]) {
      this._emit('change', obj);
    }
  }

  fireInitial (): void {
    if (!config.changeEvents.local) { return; }

    this.forAllNodes((node) => {
      if (isDocument(node.path)) {
        const latest = getLatest(node);
        if (latest) {
          this.emitChange({
            path: node.path,
            origin: 'local',
            oldValue: undefined,
            oldContentType: undefined,
            newValue: latest.body,
            newContentType: latest.contentType
          });
        }
      }
    }).then(() => {
      this._emit('local-events-done');
    });
  }

  // TODO add proper type
  onDiff(diffHandler: any) {
    this.diffHandler = diffHandler;
  }

  private _updateNodes(paths: string[], _processNodes: ProcessNodes): Promise<QueuedRequestResponse> {
    return this.withLocalUpdate(() => this._doUpdateNodes(paths, _processNodes));
  }

  private async _doUpdateNodes(paths: string[], _processNodes: ProcessNodes): Promise<QueuedRequestResponse> {
    let nodes = await this.getNodes(paths);
    const existingNodes = deepClone(nodes);
    const changeEvents = [];

    nodes = _processNodes(paths, nodes);

    for (const path in nodes) {
      const node = nodes[path];
      if (equal(node, existingNodes[path])) {
        delete nodes[path];
      } else if (isDocument(path)) {
        if (
          !equal(node.local.body, node.local.previousBody) ||
          node.local.contentType !== node.local.previousContentType
        ) {
          changeEvents.push({
            path: path,
            origin: 'window',
            oldValue: node.local.previousBody,
            newValue: node.local.body === false ? undefined : node.local.body,
            oldContentType: node.local.previousContentType,
            newContentType: node.local.contentType
          });
        }
        if (node.local.body === undefined) {
          // no remote connected, remove deleted node from cache immediately
          nodes[path] = undefined;
        } else {
          delete node.local.previousBody;
          delete node.local.previousContentType;
        }
      }
    }

    await this.setNodes(nodes);
    // Announce changes only once they are persisted; a failed commit rejects.
    await this.waitForCommit();
    this._emitChangeEvents(changeEvents);

    return { statusCode: 200 };
  }

  private _emitChangeEvents(events: RSEvent[]) {
    for (let i = 0, len = events.length; i < len; i++) {
      const change = events[i];

      this.emitChange(change);

      if (this.diffHandler) {
        this.diffHandler(change.path);
      }

      if (!!this.broadcastChannel && change.origin === "window") {
        this.broadcastChannel.postMessage(change); // Broadcast to other tabs
      }
    }
  }

  private _getAllDescendentPaths(path: string) {
    if (isFolder(path)) {
      return this.getNodes([path]).then((nodes) => {
        const allPaths = [path];
        const latest = getLatest(nodes[path]);

        const itemNames = Object.keys(latest.itemsMap);
        const calls = itemNames.map((itemName) => {
          return this._getAllDescendentPaths(path + itemName).then((paths) => {
            for (let i = 0, len = paths.length; i < len; i++) {
              allPaths.push(paths[i]);
            }
          });
        });
        return Promise.all(calls).then(() => {
          return allPaths;
        });
      });
    } else {
      return Promise.resolve([path]);
    }
  }

  // treated as private but made public for unit testing
  _getInternals() {
    return {
      getLatest: getLatest,
      makeNode: makeNode,
      isOutdated: isOutdated
    };
  }
}


interface CachingLayer extends EventHandling {}
applyMixins(CachingLayer, [EventHandling]);

export = CachingLayer;
