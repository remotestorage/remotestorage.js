'use strict';

import config from './config';
import Env from './env';
import log from './log';
import { extend, logError } from './util';
import SGPD from './syncedgetputdelete';

import Access from './access';
import Authorize from './authorize';
import Discover from './discover';
import BaseClient from './baseclient';
import GoogleDrive from './googledrive';
import Dropbox from './dropbox';
import WireClient from './wireclient';
import Sync from './sync';

// Caching
import Caching from './caching';
import IndexedDB from './indexeddb';
import LocalStorage from './localstorage';
import InMemoryStorage from './inmemorystorage';

const Features = {
  features: [],
  featuresDone: 0,
  readyFired: false,

  loadFeatures (): void {
    this.features = [];
    this.featuresDone = 0;
    this.readyFired = false;
    // Bumped on every (re-)initialization, e.g. after `disconnect()`. An
    // in-flight `featuresLoaded()` compares against the value it captured, so
    // it can stop when a handler has superseded it with a new initialization.
    this._initGeneration = (this._initGeneration || 0) + 1;

    this.featureModules = {
      'WireClient': WireClient,
      'Dropbox': Dropbox,
      'GoogleDrive': GoogleDrive,
      'Access': Access,
      'Discover': Discover,
      'Authorize': Authorize,
      'BaseClient': BaseClient,
      'Env': Env
    };

    // enable caching related modules if needed
    if (config.cache) {
      // TODO replace util.extend with modern JS {...object, ...object}
      extend(this.featureModules, {
        'Caching': Caching,
        'IndexedDB': IndexedDB,
        'LocalStorage': LocalStorage,
        'InMemoryStorage': InMemoryStorage,
        'Sync': Sync
      });
    }

    // disable features set in the config object passed to the RemoteStorage
    // constructor
    // For example: ['IndexedDB']
    config.disableFeatures.forEach(feature => {
      if (this.featureModules[feature]) {
        // this.featureModules[feature] = undefined
        delete this.featureModules[feature];
      }
    });

    this._allLoaded = false;

    for (const featureName in this.featureModules) {
      // FIXME: this has to push the promised return value into an
      // array of promises and use Promise.all to emit `ready`
      // instead of increment a counter of loaded features. -les
      this.loadFeature(featureName);
    }
  },

  /**
   * Method: hasFeature
   *
   * Checks whether a feature is enabled or not within remoteStorage.
   * Returns a boolean.
   *
   * Parameters:
   *   name - Capitalized name of the feature. e.g. Authorize, or IndexedDB
   *
   * Example:
   *   (start code)
   *   if (remoteStorage.hasFeature('LocalStorage')) {
   *     console.log('LocalStorage is enabled!');
   *   }
   *   (end code)
   *
   */
  hasFeature (feature) {
    for (let i = this.features.length - 1; i >= 0; i--) {
      if (this.features[i].name === feature) {
        return this.features[i].supported;
      }
    }
    return false;
  },

  loadFeature (featureName) {
    const feature = this.featureModules[featureName];
    // Capture the generation for this run: a `disconnect()` before the async
    // `_rs_supported()` below settles starts a new run, and this run's result
    // must then be ignored instead of counting towards the new run.
    const generation = this._initGeneration;
    const supported = !feature._rs_supported || feature._rs_supported();

    log(`[RemoteStorage] [FEATURE ${featureName}] initializing ...`);

    if (typeof supported === 'object') {
      supported.then( () => {
        if (this._initGeneration !== generation) { return; }
        this.featureSupported(featureName, true);
        this.initFeature(featureName, generation);
      }, () => {
        if (this._initGeneration !== generation) { return; }
        this.featureSupported(featureName, false);
      });
    } else if (typeof supported === 'boolean') {
      this.featureSupported(featureName, supported);
      if (supported) {
        this.initFeature(featureName, generation);
      }
    } else {
      this.featureSupported(featureName, false);
    }
  },

  initFeature (featureName, generation) {
    const gen = typeof generation !== 'undefined' ? generation : this._initGeneration;
    if (this._initGeneration !== gen) { return; }
    const feature = this.featureModules[featureName];
    let initResult;
    try {
      initResult = feature._rs_init(this);
    } catch(e) {
      this.featureFailed(featureName, e);
      return;
    }

    if (typeof(initResult) === 'object' && typeof(initResult.then) === 'function') {
      initResult.then(
        () => {
          if (this._initGeneration !== gen) { return; }
          this.featureInitialized(featureName);
        },
        (err) => {
          if (this._initGeneration !== gen) { return; }
          this.featureFailed(featureName, err);
        }
      );
    } else {
      this.featureInitialized(featureName);
    }
  },

  featureFailed (featureName, err) {
    log(`[RemoteStorage] [FEATURE ${featureName}] initialization failed (${err})`);
    this.featureDone();
  },

  featureSupported (featureName, success) {
    log(`[RemoteStorage] [FEATURE ${featureName}]${success ? '' : 'not '} supported`);
    if (!success) {
      this.featureDone();
    }
  },

  featureInitialized (featureName) {
    log(`[RemoteStorage] [FEATURE ${featureName}] initialized`);
    this.features.push({
      name : featureName,
      init :  this.featureModules[featureName]._rs_init,
      supported : true,
      cleanup : this.featureModules[featureName]._rs_cleanup
    });
    this.featureDone();
  },

  featureDone () {
    this.featuresDone++;
    if (this.featuresDone === Object.keys(this.featureModules).length) {
      // Capture the generation now, at scheduling time, rather than reading it
      // when the timer fires. A `disconnect()` between scheduling and firing
      // bumps `_initGeneration`; if `featuresLoaded()` read the new value it
      // would treat itself as current and run against the torn-down session.
      const generation = this._initGeneration;
      setTimeout(() => this.featuresLoaded(generation), 0);
    }
  },

  _setCachingModule () {
    const cachingModules = ['IndexedDB', 'LocalStorage', 'InMemoryStorage'];

    cachingModules.some( cachingLayer => {
      if (this.features.some(feature => feature.name === cachingLayer)) {
        this.features.local = this.featureModules[cachingLayer];
        return true;
      }
    });
  },

  _fireReady() {
    try {
      if (!this.readyFired) {
        // Set the flag *before* emitting: a `ready` handler may call
        // `disconnect()`, which re-initializes and resets `readyFired`. If we
        // set it afterwards, we would clobber that reset and the new session
        // would never emit `ready`.
        this.readyFired = true;
        this._emit('ready');
      }
    } catch(e) {
      console.error("'ready' failed: ", e, e.stack);
      this._emit('error', e);
    }
  },

  featuresLoaded (generation = this._initGeneration) {
    log(`[RemoteStorage] All features loaded`);

    // A `disconnect()` (or other re-init) may have happened after this run was
    // scheduled; if so, stop before touching any state or emitting events.
    if (this._initGeneration !== generation) { return; }

    this._setCachingModule();
    // eslint-disable-next-line new-cap
    this.local = config.cache && this.features.local && new this.features.local();

    // Collect the cleanup hooks before any `ready`/`connected` handler can
    // call `disconnect()`, so disconnecting from such a handler still cleans
    // up the backend (e.g. the LocalStorage cache) on a restored session.
    this._collectCleanupFunctions();

    // this.remote set by WireClient._rs_init as lazy property on
    // RS.prototype

    if (this.local && this.remote) {
      this._setGPD(SGPD, this);
      this._bindChange(this.local);
    } else if (this.remote) {
      this._setGPD(this.remote, this.remote);
    }
    if (this.remote) {
      this.remote.on('connected', () => {
        this._fireReady();
        this._emit('connected');
      });
      this.remote.on('not-connected', () => {
        this._fireReady();
        this._emit('not-connected');
      });
      if (this.remote.connected) {
        this._fireReady();
        // A `ready` handler may have disconnected (e.g. a restored session
        // logging out on load). That re-initializes everything, so stop this
        // stale invocation instead of emitting events against the new session.
        if (this._initGeneration !== generation) { return; }
        this._emit('connected');
        if (this._initGeneration !== generation) { return; }
      }

      if (!this.hasFeature('Authorize')) {
        this.remote.stopWaitingForToken();
      }
    }

    if (this._initGeneration !== generation) { return; }

    try {
      this._allLoaded = true;
      this._emit('features-loaded');
    } catch(exc) {
      logError(exc);
      this._emit('error', exc);
    }
    if (this._initGeneration !== generation) { return; }
    this._processPending();
  },

  _collectCleanupFunctions (): void {
    this._cleanups = [];
    for (let i=0; i < this.features.length; i++) {
      const cleanup = this.features[i].cleanup;
      if (typeof(cleanup) === 'function') {
        this._cleanups.push(cleanup);
      }
    }
  }
};

export = Features;
