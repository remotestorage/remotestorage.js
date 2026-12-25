import 'mocha';
import * as chai from "chai";
import { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import fetchMock from 'fetch-mock';

import { localStorage } from '../helpers/memoryStorage.mjs';
import { backendBehavior } from '../helpers/backend-behavior.mjs';

import { Authorize } from "../../build/authorize.js";
import config from "../../build/config.js";
import Dropbox from "../../build/dropbox.js";
import InMemoryStorage from '../../build/inmemorystorage.js';
import { RemoteStorage } from '../../build/remotestorage.js';
import { Sync } from '../../build/sync.js';
import {expectedPKCECodeChallenge} from "../helpers/expected-code-challenge.mjs";

const SETTINGS_KEY = 'remotestorage:dropbox';
const ACCOUNT_URL = 'https://api.dropboxapi.com/2/users/get_current_account';
const TOKEN_URL = 'https://api.dropboxapi.com/oauth2/token';
const FOLDER_URL = 'https://api.dropboxapi.com/2/files/list_folder';
const DOWNLOAD_URL = 'https://content.dropboxapi.com/2/files/download';
const UPLOAD_URL = 'https://content.dropboxapi.com/2/files/upload';
const DELETE_URL = 'https://api.dropboxapi.com/2/files/delete';
const METADATA_URL = 'https://api.dropboxapi.com/2/files/get_metadata';
const SHARING_URL = 'https://api.dropboxapi.com/2/sharing/create_shared_link_with_settings';
const USER_ADDRESS = 'smith@gmail.com';
const ACCESS_TOKEN = 'sl.BPZFhZaFfYqb88';
const REFRESH_TOKEN = '4-_IbSBsp5wAAA';

chai.use(chaiAsPromised);

// This function is simple and has OK performance compared to more
// complicated ones: http://jsperf.com/json-escape-unicode/4
const charsToEncode = /[\u007f-\uffff]/g;
function httpHeaderSafeJson(obj) {
  return JSON.stringify(obj).replace(charsToEncode,
    function(c) {
      return '\\u'+('000'+c.charCodeAt(0).toString(16)).slice(-4);
    }
  );
}

describe('Dropbox backend', () => {
  const CLIENT_ID = 'some-client-id';
  const sandbox = sinon.createSandbox();
  const originalTimeout = config.requestTimeout;
  let rs, dropbox;
  const textEncoder = new TextEncoder();

  beforeEach(() => {
    localStorage.removeItem(SETTINGS_KEY);
    rs = new RemoteStorage();
    rs.setApiKeys({dropbox: CLIENT_ID});   // an app would do this

    // Prevent the background sync engine and fetchDelta from starting on 'connected'
    rs.stopSync();
    rs._handlers['connected'] = [];

    dropbox = rs.dropbox;
    dropbox.configure({
      userAddress: USER_ADDRESS,
      token: ACCESS_TOKEN,
      refreshToken: REFRESH_TOKEN,
      tokenType: 'bearer',
    });
    dropbox.connected = true;
    dropbox.online = true;
    dropbox._initialFetchDone = true;
  });

  afterEach(() => {
    config.requestTimeout = originalTimeout;
    rs.stopSync();
    rs.disconnect();
    Dropbox._rs_cleanup(rs);
    fetchMock.reset();
    sandbox.restore();
  });

  after(() => {
    localStorage.clear();
  });

  describe("infrastructure", () => {
    it("has a function `stopWaitingForToken`", () => {
      expect(typeof dropbox.stopWaitingForToken).to.equal('function');
    });

    it("aborts requests if they don't resolve by the configured timeout", async () => {
      config.requestTimeout = 20;

      const REVISION = '101';
      const CONTENT = "Able was I ere I saw Elba";
      const apiResult = {
        name: "grault",
        path_lower: "/remotestorage/corge/grault",
        path_display: "/remotestorage/corge/grault",
        rev: REVISION,
        size: CONTENT.length,
        content_hash: "3489e9a9d9"
      };
      fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, {status: 200, body: CONTENT, headers: {'Dropbox-API-Result': httpHeaderSafeJson(apiResult)}}, {delay: 100});
      await expect(dropbox.get('/wug/blicket')).to.be.rejectedWith(/timeout/);
    });

    it("fetchDelta doesn't reject on timeouts", async () => {
      config.requestTimeout = 20;

      fetchMock.mock(
        {name: 'postFolder', method: 'POST', url: FOLDER_URL},
        {status: 200, body: JSON.stringify({entries: []})},
        {delay: 100}
      );
      await expect(dropbox.fetchDelta()).to.be.fulfilled;
    });

    it("fetchDelta fails when offline", async () => {
      const errorSpy = sinon.spy();
      const wireBusySpy = sinon.spy();
      const wireDoneSpy = sinon.spy();
      const networkOfflineSpy = sinon.spy();
      rs.on('error', errorSpy);
      rs.on('wire-busy', wireBusySpy);
      rs.on('wire-done', wireDoneSpy);
      rs.on('network-offline', networkOfflineSpy);

      fetchMock.mock(
        {name: 'postFolder', method: 'POST', url: FOLDER_URL},
        {throws: new TypeError("Failed to fetch")},
      );
      await expect(dropbox.fetchDelta()).to.be.rejected;

      expect(errorSpy.callCount).to.equal(1);
      expect(wireBusySpy.callCount).to.equal(1);
      expect(wireDoneSpy.callCount).to.equal(1);
      expect(networkOfflineSpy.callCount).to.equal(1);
    });

    it("fetchDelta, when access token is expired, makes two attempts and does not retry when the token is unchanged", async () => {
      const configureSpy = sinon.spy(dropbox, 'configure');
      const storeTokensSpy = sinon.spy(dropbox, '_storeTokens');
      const errorSpy = sinon.spy();
      const wireBusySpy = sinon.spy();
      const wireDoneSpy = sinon.spy();
      const networkOfflineSpy = sinon.spy();
      rs.on('error', errorSpy);
      rs.on('wire-busy', wireBusySpy);
      rs.on('wire-done', wireDoneSpy);
      rs.on('network-offline', networkOfflineSpy);

      fetchMock.mock(
        {name: 'postFolder', method: 'POST', url: FOLDER_URL},
        {status: 401, body: JSON.stringify({error_summary: "expired_access_token/", error: {".tag": "expired_access_token"}})}
      );
      const newAccessToken = 'ALLTHETHINGS';
      const tokenResponse = {
        access_token: newAccessToken,
        expires_in: 14_400,
        token_type: 'bearer',
        scope: 'account_info.read files.content.read files.content.write files.metadata.read files.metadata.write',
        account_id: 'dbid:AAH4f99',
        refresh_token: REFRESH_TOKEN,
      };
      fetchMock.mock(
        {name: 'postToken', method: 'POST', url: TOKEN_URL},
        {status: 200, body:JSON.stringify(tokenResponse)}
      );
      await expect(dropbox.fetchDelta()).to.be.rejected;

      expect(storeTokensSpy.callCount).to.equal(2);
      for (let i = 0; i < 2; ++i) {
        expect(storeTokensSpy.getCall(i).args).to.deep.equal([newAccessToken, REFRESH_TOKEN, 'bearer']);
      }
      expect(configureSpy.called).to.equal(false);

      expect(errorSpy.called).to.equal(true);
      expect(wireBusySpy.called).to.equal(true);
      expect(wireDoneSpy.called).to.equal(true);
      expect(wireDoneSpy.callCount).to.equal(wireBusySpy.callCount);
      expect(networkOfflineSpy.called).to.equal(false);

      const folderCalls = fetchMock.calls('postFolder');
      expect(folderCalls).to.have.lengthOf(2);
      for (let c=0; c < 2; ++c) {
        expect(folderCalls[c][1]).to.have.property('headers');
        // The first download does use the original token - it appears to be
        // a bug in fetch-mock that this test doesn't observe that.
        expect(folderCalls[c][1].headers).to.have.property('Authorization', 'Bearer ' + newAccessToken);
        expect(folderCalls[c][1].headers).to.have.property('Content-Type').which.matches(/^application\/json\b/);
        expect(folderCalls[c][1].body).to.equal(JSON.stringify({path: '/remotestorage', recursive: true, include_deleted: true}));
      }

      const authCalls = fetchMock.calls('postToken');
      expect(authCalls).to.have.length(2);
      for (let a=0; a < 2; ++a) {
        expect(authCalls[a][1]).to.have.property('headers');
        expect(authCalls[a][1].headers).to.have.property('Content-Type', 'application/x-www-form-urlencoded');
        const formValues = new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: CLIENT_ID,
          refresh_token: REFRESH_TOKEN,
        });
        expect(authCalls[a][1].body).to.equal(formValues.toString());
      }
    });

    it("hooks itself into sync cycle when activated", async () => {
      // TODO: change the setup to be more like the real sequence of events
      fetchMock.mock(
        {name: 'postFolder', method: 'POST', url: FOLDER_URL},
        {status: 200, body: JSON.stringify({entries: []})}
      );

      const rs2 = new RemoteStorage();
      rs2.setApiKeys({dropbox: 'swcj8jbc9i1jf1m'});   // an app would do this
      rs2.backend = 'dropbox';
      rs2.local = new InMemoryStorage();
      rs2.sync = new Sync(rs2);
      rs2.sync.sync = sinon.spy();
      Dropbox._rs_init(rs2);

      const fetchDeltaSpy = sandbox.spy(rs2.dropbox, 'fetchDelta');

      rs2._emit('connected');

      expect(fetchDeltaSpy.callCount).to.equal(1);

      rs2.sync.sync();

      expect(fetchDeltaSpy.callCount).to.equal(2);
    });
  });

  describe("connect", () => {
    it("starts the PKCE code flow and stores a transaction when there is no token", async () => {
      // A fresh, disconnected Dropbox; beforeEach() configured a token
      dropbox.token = undefined;
      dropbox.connected = false;
      // Stub the storage, redirect and location, so the test needs neither
      // sessionStorage nor a real document.location
      const saveStub = sandbox.stub(Authorize, 'savePkceTransaction');
      const authorizeStub = sandbox.stub(Authorize, 'authorize');
      sandbox.stub(Authorize, 'getLocation').returns({
        origin: 'https://app.example',
        pathname: '/'
      });

      await dropbox.connect();

      expect(rs.backend).to.equal('dropbox');

      expect(saveStub.calledOnce).to.equal(true);
      const transaction = saveStub.getCall(0).args[0];
      expect(transaction.codeVerifier).to.be.a('string').with.length.within(43, 128);
      expect(transaction.state).to.be.a('string').with.length.above(0);
      // Dropbox sets its own token endpoint and client id, so it stores neither
      expect(transaction.tokenURL).to.be.undefined;
      expect(transaction.clientId).to.be.undefined;

      expect(authorizeStub.calledOnce).to.equal(true);
      const options = authorizeStub.getCall(0).args[1];
      expect(options.authURL).to.equal('https://www.dropbox.com/oauth2/authorize');
      expect(options.response_type).to.equal('code');
      expect(options.code_challenge_method).to.equal('S256');
      expect(options.code_challenge).to.equal(await expectedPKCECodeChallenge(transaction.codeVerifier));
      // The same random state is sent and stored, so the callback can be matched
      expect(options.state).to.equal(transaction.state);
      expect(options.clientId).to.equal(CLIENT_ID);
      // Dropbox needs a refresh token, so it asks for offline access
      expect(options.token_access_type).to.equal('offline');
    });

    it("makes Dropbox the active remote without redirecting when a token is already present", async () => {
      dropbox.connected = false;
      const saveStub = sandbox.stub(Authorize, 'savePkceTransaction');
      const authorizeStub = sandbox.stub(Authorize, 'authorize');

      await dropbox.connect();   // beforeEach() left a token in place

      expect(saveStub.called).to.equal(false);
      expect(authorizeStub.called).to.equal(false);
      expect(rs.backend).to.equal('dropbox');
      // hookIt(rs) calls hookRemote(rs) which redirects rs.remote to the dropbox
      // instance; if that call is omitted, rs.remote stays as the WireClient default
      expect(rs.remote).to.equal(rs.dropbox);
    });
  });

  describe("configure", () => {
    it('sets the the userAddress', async () => {
      await dropbox.configure({userAddress: 'foo@bar.com'});

      expect(dropbox.userAddress).to.equal('foo@bar.com');
    });

    it("doesn't overwrite parameters if they are given as 'undefined'", async () => {
      await dropbox.configure({userAddress: 'bob@bob.org'});
      expect(dropbox.userAddress).to.equal('bob@bob.org');

      await dropbox.configure({token: 'another-token'});
      expect(dropbox.token).to.equal('another-token');
      expect(dropbox.userAddress).to.equal('bob@bob.org');

      await dropbox.configure({refreshToken: 'refresh-token'});
      expect(dropbox.refreshToken).to.equal('refresh-token');
      expect(dropbox.token).to.equal('another-token');
      expect(dropbox.userAddress).to.equal('bob@bob.org');

      const persistent = JSON.parse(await localStorage.getItem(SETTINGS_KEY));
      expect(persistent.userAddress).to.equal('bob@bob.org');
      expect(persistent.token).to.equal('another-token');
      expect(persistent.refreshToken).to.equal('refresh-token');

      await dropbox.configure({userAddress: null, token: null, refreshToken: null});
      expect(dropbox.refreshToken).to.be.null;
      expect(dropbox.token).to.be.null;
      expect(dropbox.userAddress).to.be.null;

      const persistent2 = JSON.parse(await localStorage.getItem(SETTINGS_KEY));
      expect(persistent2).to.be.null;
    });

    it('fetches the user info when token but no userAddress is given', async () => {
      localStorage.removeItem(SETTINGS_KEY);
      const rs2 = new RemoteStorage();
      rs2.dropbox.connected = false;
      rs2.dropbox.online = true;

      fetchMock.mock(ACCOUNT_URL, {
        status: 200, body: {"email": "jane.doe@example.org"}
      });
      await rs2.dropbox.configure({token: 'new-access-token'});
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(rs2.dropbox.userAddress).to.equal('jane.doe@example.org');
      expect(rs2.dropbox.token).to.equal('new-access-token');
      expect(rs2.dropbox.connected).to.equal(true);
    });

    it('emits error event but resolves promise when a network error prevents fetching user info', async () => {
      localStorage.removeItem(SETTINGS_KEY);
      const rs2 = new RemoteStorage();
      const errorHandlerSpy = sinon.spy();
      rs2.on('error', errorHandlerSpy);
      rs2.dropbox.connected = false;
      rs2.dropbox.online = true;

      fetchMock.mock(ACCOUNT_URL, {throws: new TypeError('Failed to fetch')});
      await rs2.dropbox.configure({token: 'some-access-token'});
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(errorHandlerSpy.called).to.equal(true);
      expect(errorHandlerSpy.args[0]).to.match(/Could not fetch user info/);
      expect(rs2.dropbox.online).to.equal(false);
      expect(rs2.dropbox.connected).to.equal(false);
      expect(rs2.dropbox.token).to.equal('some-access-token');
      expect(rs2.dropbox.userAddress).to.be.undefined;
      expect(localStorage.getItem(SETTINGS_KEY)).to.be.a('string');
      const persistent = JSON.parse(await localStorage.getItem(SETTINGS_KEY));
      expect(persistent).to.have.property('token', 'some-access-token');
    });

    it("doesn't emit connected again when a refresh replaces the tokens", async () => {
      const emitSpy = sinon.spy(dropbox, '_emit');

      await dropbox.configure({ token: 'refreshed-token', refreshToken: 'refreshed-refresh' });

      expect(emitSpy.args.some(args => args[0] === 'connected')).to.equal(false);
      expect(dropbox.connected).to.equal(true);
      expect(dropbox.token).to.equal('refreshed-token');
      expect(dropbox.refreshToken).to.equal('refreshed-refresh');
    });

    it("_storeTokens replaces the tokens without emitting connected", async () => {
      const emitSpy = sinon.spy(dropbox, '_emit');

      dropbox._storeTokens('new-token', 'new-refresh', 'bearer');

      expect(emitSpy.args.some(args => args[0] === 'connected')).to.equal(false);
      expect(dropbox.token).to.equal('new-token');
      expect(dropbox.refreshToken).to.equal('new-refresh');
      expect(dropbox.tokenType).to.equal('bearer');
      const persistent = JSON.parse(await localStorage.getItem(SETTINGS_KEY));
      expect(persistent).to.include({
        token: 'new-token', refreshToken: 'new-refresh', tokenType: 'bearer'
      });
    });

    it("emits connected once when a disconnected Dropbox is configured", async () => {
      dropbox.connected = false;
      const emitSpy = sinon.spy(dropbox, '_emit');

      await dropbox.configure({ token: 'some-token', userAddress: 'a@b.c' });

      expect(emitSpy.args.filter(args => args[0] === 'connected')).to.have.lengthOf(1);
      expect(dropbox.connected).to.equal(true);
    });

    function deferred () {
      const d = {};
      d.promise = new Promise((resolve, reject) => { d.resolve = resolve; d.reject = reject; });
      return d;
    }

    describe("with overlapping calls that fetch the user info", () => {
      let errorSpy, firstInfo, secondInfo;

      beforeEach(() => {
        dropbox.connected = false;
        dropbox.userAddress = null;
        errorSpy = sinon.spy();
        rs.on('error', errorSpy);
        firstInfo = deferred();
        secondInfo = deferred();
        sinon.stub(dropbox, 'info')
          .onFirstCall().returns(firstInfo.promise)
          .onSecondCall().returns(secondInfo.promise);
      });

      it("ignores the earlier call when it succeeds last", async () => {
        const first = dropbox.configure({ token: 'first-token' });
        const second = dropbox.configure({ token: 'second-token' });
        secondInfo.resolve({ email: 'second@example.com' });
        await second;
        firstInfo.resolve({ email: 'first@example.com' });
        await first;

        expect(dropbox.connected).to.equal(true);
        expect(dropbox.userAddress).to.equal('second@example.com');
        const persistent = JSON.parse(localStorage.getItem(SETTINGS_KEY));
        expect(persistent).to.include({ userAddress: 'second@example.com', token: 'second-token' });
      });

      it("stays connected when the earlier call fails after the later one succeeded", async () => {
        const first = dropbox.configure({ token: 'first-token' });
        const second = dropbox.configure({ token: 'second-token' });
        secondInfo.resolve({ email: 'second@example.com' });
        await second;
        firstInfo.reject(new Error('network error'));
        await first;

        expect(dropbox.connected).to.equal(true);
        expect(dropbox.userAddress).to.equal('second@example.com');
        expect(errorSpy.called).to.equal(false);
      });

      it("stays connected when the earlier call fails before the later one succeeds", async () => {
        const first = dropbox.configure({ token: 'first-token' });
        const second = dropbox.configure({ token: 'second-token' });
        firstInfo.reject(new Error('network error'));
        await first;
        secondInfo.resolve({ email: 'second@example.com' });
        await second;

        expect(dropbox.connected).to.equal(true);
        expect(dropbox.userAddress).to.equal('second@example.com');
        expect(errorSpy.called).to.equal(false);
      });
    });

    describe("when disconnecting while the user info is pending", () => {
      let emitSpy, errorSpy, info, pending;

      beforeEach(async () => {
        await dropbox.connect();   // a token is present, so this only hooks Dropbox in
        expect(rs.remote).to.equal(dropbox);
        dropbox.connected = false;
        dropbox.userAddress = null;
        emitSpy = sinon.spy(dropbox, '_emit');
        errorSpy = sinon.spy();
        rs.on('error', errorSpy);
        info = deferred();
        sinon.stub(dropbox, 'info').returns(info.promise);

        pending = dropbox.configure({ token: 'new-token' });
        rs.disconnect();
      });

      it("doesn't restore the user info when the fetch succeeds", async () => {
        info.resolve({ email: 'jane.doe@example.org' });
        await pending;

        expect(dropbox.userAddress).to.be.null;
        expect(emitSpy.args.some(args => args[0] === 'connected')).to.equal(false);
        expect(localStorage.getItem(SETTINGS_KEY)).to.be.null;
      });

      it("doesn't report an error or store settings when the fetch fails", async () => {
        info.reject(new Error('network error'));
        await pending;

        expect(dropbox.connected).to.equal(false);
        expect(errorSpy.called).to.equal(false);
        expect(localStorage.getItem(SETTINGS_KEY)).to.be.null;
      });
    });
  });

  describe("token refresh", () => {
    const NEW_TOKEN = 'NEWTOKEN';
    const FILE_RESULT = {
      name: 'foo',
      path_lower: '/remotestorage/foo',
      path_display: '/remotestorage/foo',
      id: 'id:abc123',
      client_modified: '2022-09-17T02:48:10Z',
      server_modified: '2022-09-18T12:00:00Z',
      rev: '2002',
      size: 3,
      is_downloadable: true,
    };

    function mockExpiredGetFile () {
      fetchMock.mock(
        {name: 'getFile', url: DOWNLOAD_URL},
        {status: 401, body: JSON.stringify({error_summary: "expired_access_token/", error: {".tag": "expired_access_token"}})}
      );
    }

    function mockTokenResponse (response) {
      fetchMock.mock({name: 'postToken', method: 'POST', url: TOKEN_URL}, response);
    }

    it("keeps the tokens when the token endpoint fails transiently", async () => {
      const configureSpy = sinon.spy(dropbox, 'configure');
      const errorSpy = sinon.spy();
      const networkOfflineSpy = sinon.spy();
      rs.on('error', errorSpy);
      rs.on('network-offline', networkOfflineSpy);
      mockExpiredGetFile();
      mockTokenResponse({status: 500, body: JSON.stringify({error: 'server_error'})});

      const result = await dropbox.get('/foo');

      expect(result).to.have.property('statusCode', 401);
      expect(errorSpy.called).to.equal(true);
      expect(errorSpy.firstCall.args[0]).to.have.property('name', 'Unauthorized');
      expect(networkOfflineSpy.called).to.equal(false);
      expect(dropbox.online).to.equal(true);
      expect(configureSpy.called).to.equal(false);
      expect(dropbox.token).to.equal(ACCESS_TOKEN);
      expect(dropbox.refreshToken).to.equal(REFRESH_TOKEN);
      const persisted = JSON.parse(localStorage.getItem(SETTINGS_KEY));
      expect(persisted).to.include({token: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN});
    });

    it("refreshes successfully on a later 401 after a transient failure", async () => {
      let getFileCalls = 0;
      fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, () => {
        getFileCalls++;
        if (getFileCalls <= 2) {
          return {status: 401, body: JSON.stringify({error_summary: "expired_access_token/", error: {".tag": "expired_access_token"}})};
        }
        return {
          status: 200,
          body: 'abc',
          headers: {'Dropbox-API-Result': httpHeaderSafeJson(FILE_RESULT)}
        };
      });
      let tokenCalls = 0;
      mockTokenResponse(() => {
        tokenCalls++;
        if (tokenCalls === 1) {
          return {status: 500, body: JSON.stringify({error: 'server_error'})};
        }
        return {status: 200, body: JSON.stringify({access_token: NEW_TOKEN, token_type: 'bearer'})};
      });

      const first = await dropbox.get('/first');
      expect(first).to.have.property('statusCode', 401);

      const result = await dropbox.get('/second');

      expect(result).to.have.property('statusCode', 200);
      expect(dropbox.token).to.equal(NEW_TOKEN);
      expect(tokenCalls).to.equal(2);
      expect(getFileCalls).to.equal(3);
    });

    it("keeps the tokens when a successful refresh has no access_token", async () => {
      const configureSpy = sinon.spy(dropbox, 'configure');
      const storeTokensSpy = sinon.spy(dropbox, '_storeTokens');
      const errorSpy = sinon.spy();
      rs.on('error', errorSpy);
      mockExpiredGetFile();
      mockTokenResponse({status: 200, body: JSON.stringify({})});

      const result = await dropbox.get('/foo');

      expect(result).to.have.property('statusCode', 401);
      expect(errorSpy.called).to.equal(true);
      expect(errorSpy.firstCall.args[0]).to.have.property('name', 'Unauthorized');
      expect(configureSpy.called).to.equal(false);
      expect(storeTokensSpy.called).to.equal(false);
      expect(dropbox.token).to.equal(ACCESS_TOKEN);
      expect(dropbox.refreshToken).to.equal(REFRESH_TOKEN);
    });

    it("clears only the refresh token when the server rejects it", async () => {
      const emitSpy = sinon.spy(dropbox, '_emit');
      const configureSpy = sinon.spy(dropbox, 'configure');
      const errorSpy = sinon.spy();
      const networkOfflineSpy = sinon.spy();
      rs.on('error', errorSpy);
      rs.on('network-offline', networkOfflineSpy);
      mockExpiredGetFile();
      mockTokenResponse({status: 400, body: JSON.stringify({error: 'invalid_grant'})});

      const result = await dropbox.get('/foo');

      expect(result).to.have.property('statusCode', 401);
      expect(errorSpy.called).to.equal(true);
      expect(errorSpy.firstCall.args[0]).to.have.property('name', 'Unauthorized');
      expect(networkOfflineSpy.called).to.equal(false);
      expect(dropbox.online).to.equal(true);
      expect(configureSpy.called).to.equal(false);
      expect(dropbox.token).to.equal(ACCESS_TOKEN);
      expect(dropbox.refreshToken).to.be.null;
      const persisted = JSON.parse(localStorage.getItem(SETTINGS_KEY));
      expect(persisted).to.include({token: ACCESS_TOKEN, refreshToken: null});
      expect(emitSpy.args.some(args => args[0] === 'connected')).to.equal(false);
    });

    it("doesn't emit connected during a successful refresh", async () => {
      const dropboxEmitSpy = sinon.spy(dropbox, '_emit');
      let getFileCalls = 0;
      fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, () => {
        getFileCalls++;
        if (getFileCalls === 1) {
          return {status: 401, body: JSON.stringify({error_summary: "expired_access_token/", error: {".tag": "expired_access_token"}})};
        }
        return {
          status: 200,
          body: 'abc',
          headers: {'Dropbox-API-Result': httpHeaderSafeJson(FILE_RESULT)}
        };
      });
      mockTokenResponse({status: 200, body: JSON.stringify({access_token: NEW_TOKEN, token_type: 'bearer'})});

      const result = await dropbox.get('/foo');

      expect(result).to.have.property('statusCode', 200);
      expect(dropboxEmitSpy.args.some(args => args[0] === 'connected')).to.equal(false);
    });

    it("retries with the new token after refreshing", async () => {
      const seenAuthorization = [];
      let getFileCalls = 0;
      fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, (_url, opts) => {
        getFileCalls++;
        seenAuthorization.push(opts.headers.Authorization);
        if (getFileCalls === 1) {
          return {status: 401, body: JSON.stringify({error_summary: "expired_access_token/", error: {".tag": "expired_access_token"}})};
        }
        return {
          status: 200,
          body: 'abc',
          headers: {'Dropbox-API-Result': httpHeaderSafeJson(FILE_RESULT)}
        };
      });
      mockTokenResponse({status: 200, body: JSON.stringify({access_token: NEW_TOKEN, token_type: 'bearer'})});

      const result = await dropbox.get('/foo');

      expect(result).to.have.property('statusCode', 200);
      expect(seenAuthorization).to.deep.equal(['Bearer ' + ACCESS_TOKEN, 'Bearer ' + NEW_TOKEN]);
    });

    it("retries after a 429 when the refresh rotated the refresh token", async function () {
      this.timeout(5000);
      let getFileCalls = 0;
      fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, () => {
        getFileCalls++;
        if (getFileCalls === 1) {
          return {status: 401, body: JSON.stringify({error_summary: "expired_access_token/", error: {".tag": "expired_access_token"}})};
        }
        if (getFileCalls === 2) {
          return {status: 429, headers: {'Retry-After': '1'}, body: JSON.stringify({error: 'too_many_requests'})};
        }
        return {status: 200, body: 'abc', headers: {'Dropbox-API-Result': httpHeaderSafeJson(FILE_RESULT)}};
      });
      // The refresh rotates the refresh token; the retry must carry the new one
      mockTokenResponse({status: 200, body: JSON.stringify({access_token: NEW_TOKEN, refresh_token: 'rotated-refresh', token_type: 'bearer'})});

      const result = await dropbox.get('/foo');

      expect(result).to.have.property('statusCode', 200);
      expect(getFileCalls).to.equal(3);
      expect(fetchMock.calls('getFile')[2][1].headers.Authorization).to.equal('Bearer ' + NEW_TOKEN);
      expect(dropbox.refreshToken).to.equal('rotated-refresh');
    });

    it("does not retry when the refresh returns the same token", async () => {
      let getFileCalls = 0;
      const errorSpy = sinon.spy();
      const wireBusySpy = sinon.spy();
      const wireDoneSpy = sinon.spy();
      rs.on('error', errorSpy);
      rs.on('wire-busy', wireBusySpy);
      rs.on('wire-done', wireDoneSpy);
      fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, () => {
        getFileCalls++;
        return {status: 401, body: JSON.stringify({error_summary: "expired_access_token/", error: {".tag": "expired_access_token"}})};
      });
      mockTokenResponse({status: 200, body: JSON.stringify({access_token: ACCESS_TOKEN, token_type: 'bearer'})});

      const result = await dropbox.get('/foo');

      // Retrying with the same token would only fail again
      expect(result).to.have.property('statusCode', 401);
      expect(getFileCalls).to.equal(1);
      expect(fetchMock.calls('postToken')).to.have.lengthOf(1);
      expect(errorSpy.called).to.equal(true);
      expect(errorSpy.firstCall.args[0]).to.have.property('name', 'Unauthorized');
      // The original request's pair and the refresh's pair are both complete
      expect(wireBusySpy.callCount).to.equal(2);
      expect(wireDoneSpy.callCount).to.equal(2);
      expect(wireDoneSpy.args[0][0]).to.include({ success: true });
      expect(wireDoneSpy.args[1][0]).to.include({ success: false });
      expect(dropbox.token).to.equal(ACCESS_TOKEN);
    });

    it("shares one refresh between concurrent 401s", async () => {
      const refreshResolvers = [];
      fetchMock.mock({name: 'postToken', method: 'POST', url: TOKEN_URL}, () => {
        return new Promise(resolve => { refreshResolvers.push(resolve); });
      });
      let getFileCalls = 0;
      fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, () => {
        getFileCalls++;
        if (getFileCalls === 2) {
          // Both operations have received a 401; release the shared refresh
          setTimeout(() => {
            for (const resolve of refreshResolvers) {
              resolve({status: 200, body: JSON.stringify({access_token: NEW_TOKEN, token_type: 'bearer'})});
            }
          }, 0);
        }
        if (getFileCalls <= 2) {
          return {status: 401, body: JSON.stringify({error_summary: "expired_access_token/", error: {".tag": "expired_access_token"}})};
        }
        return {status: 200, body: 'abc', headers: {'Dropbox-API-Result': httpHeaderSafeJson(FILE_RESULT)}};
      });

      const [first, second] = await Promise.all([dropbox.get('/a'), dropbox.get('/b')]);

      expect(first).to.have.property('statusCode', 200);
      expect(second).to.have.property('statusCode', 200);
      expect(fetchMock.calls('postToken')).to.have.lengthOf(1);
      const getCalls = fetchMock.calls('getFile');
      expect(getCalls).to.have.lengthOf(4);
      expect(getCalls[2][1].headers.Authorization).to.equal('Bearer ' + NEW_TOKEN);
      expect(getCalls[3][1].headers.Authorization).to.equal('Bearer ' + NEW_TOKEN);
    });

    it("does not retry when the session is replaced during the refresh", async () => {
      let getFileCalls = 0;
      fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, () => {
        getFileCalls++;
        return {status: 401, body: JSON.stringify({error_summary: "expired_access_token/", error: {".tag": "expired_access_token"}})};
      });
      fetchMock.mock({name: 'postToken', method: 'POST', url: TOKEN_URL}, () => {
        // Another path replaces the session while the refresh is in flight
        dropbox.token = 'account2-token';
        dropbox.refreshToken = 'account2-refresh';
        return {status: 200, body: JSON.stringify({access_token: NEW_TOKEN, token_type: 'bearer'})};
      });
      const busy = sinon.spy();
      const done = sinon.spy();
      const errorSpy = sinon.spy();
      const networkOfflineSpy = sinon.spy();
      rs.on('wire-busy', busy);
      rs.on('wire-done', done);
      rs.on('error', errorSpy);
      rs.on('network-offline', networkOfflineSpy);

      const result = await dropbox.get('/foo');

      // The original 401 is returned rather than replayed against account2
      expect(result).to.have.property('statusCode', 401);
      expect(getFileCalls).to.equal(1);
      expect(dropbox.token).to.equal('account2-token');
      expect(dropbox.refreshToken).to.equal('account2-refresh');
      expect(errorSpy.called).to.equal(true);
      expect(errorSpy.firstCall.args[0]).to.have.property('name', 'Unauthorized');
      expect(networkOfflineSpy.called).to.equal(false);
      expect(dropbox.online).to.equal(true);
      // The refresh's wire-busy is paired, so listeners don't stay busy
      expect(busy.callCount).to.equal(2);
      expect(done.callCount).to.equal(2);
      expect(done.args[0][0]).to.include({ success: true });
      expect(done.args[1][0]).to.include({ success: false });
    });

    it("does not retry when the session ends after the refresh", async () => {
      let getFileCalls = 0;
      fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, () => {
        getFileCalls++;
        return {status: 401, body: JSON.stringify({error_summary: "expired_access_token/", error: {".tag": "expired_access_token"}})};
      });
      mockTokenResponse({status: 200, body: JSON.stringify({access_token: NEW_TOKEN, token_type: 'bearer'})});
      const errorSpy = sinon.spy();
      const done = sinon.spy();
      let doneCount = 0;
      rs.on('error', errorSpy);
      rs.on('wire-done', event => {
        done(event);
        doneCount++;
        if (doneCount === 2) {
          // The refresh completed; the session ends before the retry starts
          dropbox.connected = false;
          dropbox.token = null;
          dropbox.refreshToken = null;
        }
      });

      const result = await dropbox.get('/foo');

      expect(result).to.have.property('statusCode', 401);
      expect(getFileCalls).to.equal(1);
      expect(fetchMock.calls('postToken')).to.have.lengthOf(1);
      expect(errorSpy.called).to.equal(true);
      expect(errorSpy.firstCall.args[0]).to.have.property('name', 'Unauthorized');
      expect(dropbox.connected).to.be.false;
      expect(dropbox.token).to.be.null;
      expect(done.callCount).to.equal(2);
    });

    it("does not retry when the session ends during a 429 delay", async function () {
      this.timeout(5000);
      let getFileCalls = 0;
      fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, () => {
        getFileCalls++;
        return {status: 429, headers: {'Retry-After': '1'}, body: JSON.stringify({error: 'too_many_requests'})};
      });
      const networkOfflineSpy = sinon.spy();
      rs.on('network-offline', networkOfflineSpy);
      setTimeout(() => {
        dropbox.connected = false;
        dropbox.token = null;
        dropbox.refreshToken = null;
      }, 0);

      const result = await dropbox.get('/foo');

      expect(result).to.have.property('statusCode', 429);
      expect(getFileCalls).to.equal(1);
      expect(networkOfflineSpy.called).to.equal(true);
      expect(dropbox.connected).to.be.false;
      expect(dropbox.token).to.be.null;
    });

    it("retries with the refreshed token when the session refreshes during a 429 delay", async function () {
      this.timeout(5000);
      let getFileCalls = 0;
      fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, () => {
        getFileCalls++;
        if (getFileCalls === 1) {
          return {status: 429, headers: {'Retry-After': '1'}, body: JSON.stringify({error: 'too_many_requests'})};
        }
        return {status: 200, body: 'abc', headers: {'Dropbox-API-Result': httpHeaderSafeJson(FILE_RESULT)}};
      });
      setTimeout(() => {
        // Another request refreshes the same session while we back off, and
        // the server rotates the refresh token
        dropbox._storeTokens(NEW_TOKEN, 'rotated-refresh', 'bearer');
        dropbox._lastRefresh = { from: ACCESS_TOKEN, to: NEW_TOKEN, refreshToken: 'rotated-refresh' };
      }, 0);

      const result = await dropbox.get('/foo');

      expect(result).to.have.property('statusCode', 200);
      expect(getFileCalls).to.equal(2);
      const calls = fetchMock.calls('getFile');
      expect(calls[1][1].headers.Authorization).to.equal('Bearer ' + NEW_TOKEN);
    });

    it("retries after two consecutive 429s when another request rotated the refresh token", async function () {
      this.timeout(5000);
      let getFileCalls = 0;
      fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, () => {
        getFileCalls++;
        if (getFileCalls === 1) {
          // Another request refreshes the same session before this 429 is
          // handled, and the server rotates both tokens
          dropbox._storeTokens(NEW_TOKEN, 'rotated-refresh', 'bearer');
          dropbox._lastRefresh = { from: ACCESS_TOKEN, to: NEW_TOKEN, refreshToken: 'rotated-refresh' };
          return {status: 429, headers: {'Retry-After': '1'}, body: JSON.stringify({error: 'too_many_requests'})};
        }
        if (getFileCalls === 2) {
          return {status: 429, headers: {'Retry-After': '1'}, body: JSON.stringify({error: 'too_many_requests'})};
        }
        return {status: 200, body: 'abc', headers: {'Dropbox-API-Result': httpHeaderSafeJson(FILE_RESULT)}};
      });

      const result = await dropbox.get('/foo');

      expect(result).to.have.property('statusCode', 200);
      expect(getFileCalls).to.equal(3);
      expect(fetchMock.calls('getFile')[2][1].headers.Authorization).to.equal('Bearer ' + NEW_TOKEN);
    });

    it("retries after a same-session refresh that keeps the access token during a 429 delay", async function () {
      this.timeout(5000);
      let getFileCalls = 0;
      fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, () => {
        getFileCalls++;
        if (getFileCalls === 1) {
          return {status: 429, headers: {'Retry-After': '1'}, body: JSON.stringify({error: 'too_many_requests'})};
        }
        return {status: 200, body: 'abc', headers: {'Dropbox-API-Result': httpHeaderSafeJson(FILE_RESULT)}};
      });
      setTimeout(() => {
        // Another request refreshes the same session; the server keeps the
        // access token but rotates the refresh token
        dropbox._storeTokens(ACCESS_TOKEN, 'rotated-refresh', 'bearer');
        dropbox._lastRefresh = { from: ACCESS_TOKEN, to: ACCESS_TOKEN, refreshToken: 'rotated-refresh' };
      }, 0);

      const result = await dropbox.get('/foo');

      expect(result).to.have.property('statusCode', 200);
      expect(getFileCalls).to.equal(2);
      expect(fetchMock.calls('getFile')[1][1].headers.Authorization).to.equal('Bearer ' + ACCESS_TOKEN);
    });

    it("does not retry when the session is replaced during a 429 delay", async function () {
      this.timeout(5000);
      let getFileCalls = 0;
      fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, () => {
        getFileCalls++;
        return {status: 429, headers: {'Retry-After': '1'}, body: JSON.stringify({error: 'too_many_requests'})};
      });
      setTimeout(() => {
        dropbox.connected = true;
        dropbox.token = 'account2-token';
        dropbox.refreshToken = 'account2-refresh';
        dropbox._lastRefresh = null;
      }, 0);

      const result = await dropbox.get('/foo');

      expect(result).to.have.property('statusCode', 429);
      expect(getFileCalls).to.equal(1);
      expect(dropbox.token).to.equal('account2-token');
      expect(dropbox.refreshToken).to.equal('account2-refresh');
    });

    it("does not retry when the session is replaced during a 429 delay with the same access token", async function () {
      this.timeout(5000);
      let getFileCalls = 0;
      fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, () => {
        getFileCalls++;
        return {status: 429, headers: {'Retry-After': '1'}, body: JSON.stringify({error: 'too_many_requests'})};
      });
      setTimeout(() => {
        // A replacement account with the same access token but a different
        // refresh token is not the session that made the request
        dropbox.token = ACCESS_TOKEN;
        dropbox.refreshToken = 'account2-refresh';
        dropbox._lastRefresh = null;
      }, 0);

      const result = await dropbox.get('/foo');

      expect(result).to.have.property('statusCode', 429);
      expect(getFileCalls).to.equal(1);
      expect(dropbox.refreshToken).to.equal('account2-refresh');
    });

    it("retries a late 401 with the token another request refreshed", async () => {
      let getFileCalls = 0;
      fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, (_url, opts) => {
        getFileCalls++;
        if (opts.headers.Authorization === 'Bearer ' + ACCESS_TOKEN) {
          return {status: 401, body: JSON.stringify({error_summary: "expired_access_token/", error: {".tag": "expired_access_token"}})};
        }
        return {status: 200, body: 'abc', headers: {'Dropbox-API-Result': httpHeaderSafeJson(FILE_RESULT)}};
      });
      mockTokenResponse({status: 200, body: JSON.stringify({access_token: NEW_TOKEN, token_type: 'bearer'})});

      // First request refreshes and succeeds
      const first = await dropbox.get('/first');
      expect(first).to.have.property('statusCode', 200);

      // A request sent with the old token arrives after the refresh
      const late = await dropbox._request('GET', DOWNLOAD_URL, {}, 1, ACCESS_TOKEN);

      expect(late).to.have.property('status', 200);
      expect(fetchMock.calls('postToken')).to.have.lengthOf(1);
      expect(getFileCalls).to.equal(4);
    });

    it("does not refresh or retry when the account changed before the refresh starts", async () => {
      let getFileCalls = 0;
      fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, () => {
        getFileCalls++;
        // Another path replaces the session after the request went out, but
        // before its 401 is handled
        dropbox.token = 'account2-token';
        dropbox.refreshToken = 'account2-refresh';
        return {status: 401, body: JSON.stringify({error_summary: "expired_access_token/", error: {".tag": "expired_access_token"}})};
      });
      const errorSpy = sinon.spy();
      rs.on('error', errorSpy);

      const result = await dropbox.get('/foo');

      expect(result).to.have.property('statusCode', 401);
      expect(getFileCalls).to.equal(1);
      expect(fetchMock.calls('postToken')).to.have.lengthOf(0);
      expect(dropbox.token).to.equal('account2-token');
      expect(dropbox.refreshToken).to.equal('account2-refresh');
      expect(errorSpy.called).to.equal(true);
      expect(errorSpy.firstCall.args[0]).to.have.property('name', 'Unauthorized');
    });
  });

  describe("disconnect", () => {
    it("removes SETTINGS_KEY and the shares cache from localStorage", async () => {
      const sharesKey = `${SETTINGS_KEY}:shares`;
      localStorage.setItem(sharesKey, JSON.stringify({ '/public/foo.txt': 'https://db.tt/link' }));

      await dropbox.configure({ userAddress: null, token: null, refreshToken: null });

      expect(localStorage.getItem(SETTINGS_KEY)).to.be.null;
      expect(localStorage.getItem(sharesKey)).to.be.null;
    });

    it("resets credentials and connection state in RemoteStorage", async () => {
      rs.remote = dropbox;
      rs.setBackend('dropbox');
      expect(dropbox.refreshToken).to.equal(REFRESH_TOKEN);

      rs.disconnect();

      expect(dropbox.connected).to.be.false;
      expect(dropbox.refreshToken).to.be.null;
      expect(dropbox.token).to.be.null;
      expect(dropbox.userAddress).to.be.null;
      expect(rs.backend).to.be.undefined;
    });
  });

  describe("get", () => {
    it('rejects a promise if not connected', async () => {
      dropbox.connected = false;

      const p = dropbox.get('/frack');
      expect(p).to.be.instanceof(Promise);
      await expect(p).to.be.rejectedWith(/not connected/);
    });

    it('sends a GET request to the Dropbox download endpoint', async () => {
      fetchMock.mock(
        {name: 'getFile', method: 'GET', url: DOWNLOAD_URL},
        {status: 200, body: 'content', headers: {'Dropbox-API-Result': '{}'}}
      );

      await dropbox.get('/foo/bar');

      const calls = fetchMock.calls();
      expect(calls).to.have.lengthOf(1);
      expect(calls[0][0]).to.equal(DOWNLOAD_URL);
      expect(calls[0][1]).to.have.property('method', 'GET');
    });

    it('with network failure emits network-offline if remote.online was true, and wire-busy & wire-done', async () => {
      const mockNetworkOffline = sinon.spy();
      const mockWireBusy = sinon.spy();
      const mockWireDone = sinon.spy();
      rs.on('network-offline', mockNetworkOffline);
      rs.on('wire-busy', mockWireBusy);
      rs.on('wire-done', mockWireDone);

      fetchMock.mock(DOWNLOAD_URL, {throws: new TypeError('Failed to fetch')});
      await expect(dropbox.get('/baz', {})).to.be.rejectedWith(/Failed to fetch/);

      await new Promise(resolve => setTimeout(resolve, 0));
      expect(dropbox.online).to.equal(false);
      expect(mockNetworkOffline.called).to.equal(true);
      expect(mockWireBusy.called).to.equal(true);
      expect(mockWireDone.called).to.equal(true);
    });

    it('with network failure emits wire-busy & wire-done but not network-offline if remote.online was false', async () => {
      const mockNetworkOffline = sinon.spy();
      const mockWireBusy = sinon.spy();
      const mockWireDone = sinon.spy();
      rs.on('network-offline', mockNetworkOffline);
      rs.on('wire-busy', mockWireBusy);
      rs.on('wire-done', mockWireDone);
      dropbox.connected = true;
      dropbox.online = false;

      fetchMock.mock(DOWNLOAD_URL, {throws: new TypeError('Failed to fetch')}, {});
      await expect(dropbox.get('/qux', {})).to.be.rejectedWith(/Failed to fetch/);

      await new Promise(resolve => setTimeout(resolve, 0));
      expect(mockNetworkOffline.called).to.equal(false);
      expect(mockWireBusy.called).to.equal(true);
      expect(mockWireDone.called).to.equal(true);
    });

    it('with success emits network-online and wire-busy & wire-done if remote.online was false', async () => {
      const mockNetworkOnline = sinon.spy();
      const mockWireBusy = sinon.spy();
      const mockWireDone = sinon.spy();
      rs.on('network-online', mockNetworkOnline);
      rs.on('wire-busy', mockWireBusy);
      rs.on('wire-done', mockWireDone);
      dropbox.connected = true;
      dropbox.online = false;

      fetchMock.mock(DOWNLOAD_URL, {status: 200, body: 'content', headers: {'Dropbox-API-Result': '{}'}});
      await dropbox.get('/quux', {});

      await new Promise(resolve => setTimeout(resolve, 0));
      expect(mockNetworkOnline.called).to.equal(true);
      expect(mockWireBusy.called).to.equal(true);
      expect(mockWireDone.called).to.equal(true);
    });

    it("returns a folder at the root", async () => {
      const body = {
        "entries": [{
          ".tag": "folder",
          name: "stuff",
          path_lower: "/remotestorage/stuff",
          path_display: "/remotestorage/stuff",
          id: "id:T-bOiISzOEQAAA"
        }],
        "cursor": "AAG2vbZJaaYdY3Wc_mS",
        "has_more": false
      };
      fetchMock.mock({name: 'postFolder', method: 'POST', url: FOLDER_URL}, {status: 200, body: body});
      const result = await dropbox.get('/');

      const calls = fetchMock.calls('postFolder');
      expect(calls).to.have.lengthOf(1);
      expect(calls[0][1].headers).to.have.property('Authorization', 'Bearer ' + ACCESS_TOKEN);
      expect(calls[0][1].headers).to.have.property('Content-Type').which.matches(/^application\/json\b/);
      expect(calls[0][1].body).to.equal(JSON.stringify({path: '/remotestorage'}));
      expect(result).to.have.property('statusCode', 200);
      expect(result).to.have.property('revision');
      expect(result).to.have.property('contentType').and.match(/^application\/json\b/);
      expect(result).to.have.property('body').which.is.an('object');
      expect(result.body).to.have.property('stuff/');
      expect(result.body['stuff/']).to.have.property('ETag').which.is.a('string').which.is.not.empty;
    });

    it("returns an empty listing when the root folder doesn't exist", async () => {
      fetchMock.mock({name: 'postFolder', method: 'POST', url: FOLDER_URL}, {status: 409, body: JSON.stringify({
        error_summary: 'path/not_found/..'
      })});
      const result = await dropbox.get('/');

      const calls = fetchMock.calls('postFolder');
      expect(calls).to.have.lengthOf(1);
      expect(calls[0][1].headers).to.have.property('Authorization', 'Bearer ' + ACCESS_TOKEN);
      expect(calls[0][1].headers).to.have.property('Content-Type').which.matches(/^application\/json\b/);
      expect(calls[0][1].body).to.equal(JSON.stringify({path: '/remotestorage'}));
      expect(result).to.have.property('statusCode', 200);
      expect(result).to.have.property('revision');
      expect(result).to.have.property('body').which.is.an('object').that.is.empty;
    });

    it("returns an empty listing when a nested folder doesn't exist", async () => {
      fetchMock.mock({name: 'postFolder', method: 'POST', url: FOLDER_URL}, {status: 409, body: JSON.stringify({
        error_summary: 'path/not_found/.'
      })});
      const result = await dropbox.get('/bookmarks/');

      const calls = fetchMock.calls('postFolder');
      expect(calls).to.have.lengthOf(1);
      expect(calls[0][1].headers).to.have.property('Authorization', 'Bearer ' + ACCESS_TOKEN);
      expect(calls[0][1].headers).to.have.property('Content-Type').which.matches(/^application\/json\b/);
      expect(calls[0][1].body).to.equal(JSON.stringify({path: '/remotestorage/bookmarks'}));
      expect(result).to.have.property('statusCode', 200);
      expect(result).to.have.property('revision');
      expect(result).to.have.property('body').which.is.an('object').that.is.empty;
    });

    it("makes as many requests as needed for folders with many entries", async () => {
      function payload(num, hasMore) {
        return {
          entries: [
            {
              ".tag": "folder",
              name: "Folder" + num,
              path_lower: "/category/folder" + num,
              path_display: "/Category/Folder" + num,
              id: "id:T-bOiISzOEQA" + num
            },
            {
              ".tag": "file",
              name: "File" + num,
              path_lower: "/category/folder" + num + "/file" + num,
              path_display: "/Category/Folder" + num + "/File" + num,
              id: "id:T-bOiISzOEQAAAAAA" + num,
              client_modified: "2022-04-26T13:55:03Z",
              server_modified: "2022-04-27T13:55:03Z",
              rev: "5dd8f0a21b2fb006" + num,
              size: 280 + num,
              is_downloadable: true,
              content_hash: "6228aa93890acd" + num
            }
          ],
          has_more: hasMore,
          cursor: 'cur' + num
        };
      }
      fetchMock.config.overwriteRoutes = false;
      fetchMock.mock(
        {name: 'postFolder', method: 'POST', url: FOLDER_URL, repeat: 1},
        {status: 200, body: JSON.stringify(payload(1, true))}
      ).mock(
        {method: 'POST', url: FOLDER_URL + '/continue', body: {cursor: 'cur1'}},
        {status: 200, body: JSON.stringify(payload(2, true))}
      ).mock(
        {url: FOLDER_URL + '/continue', body: {cursor: 'cur2'}},
        {status: 200, body: JSON.stringify(payload(3, false))}
      );
      const result = await dropbox.get('/Category/');

      const calls = fetchMock.calls();
      expect(calls).to.have.lengthOf(3);
      expect(calls[0][1].body).to.equal(JSON.stringify({path: '/remotestorage/Category'}));
      expect(calls[1][1].body).to.equal(JSON.stringify({cursor: 'cur1'}));
      expect(calls[2][1].body).to.equal(JSON.stringify({cursor: 'cur2'}));

      expect(result).to.have.property('statusCode', 200);
      expect(result).to.have.property('revision');
      expect(result).to.have.property('contentType').and.match(/^application\/json\b/);
      expect(result).to.have.property('body').which.is.an('object');
      expect(result.body).to.have.property('Folder1/');
      expect(result.body['Folder1/']).to.have.property('ETag').which.is.a('string').which.is.not.empty;
      expect(result.body).to.have.property('File1');
      expect(result.body['File1']).to.have.property('ETag', '5dd8f0a21b2fb0061');
      expect(result.body['File1']).to.have.property('Content-Length', 281);
      expect(result.body['File1']).to.have.property('Last-Modified').which.matches(/^\w\w\w, \d\d \w\w\w \d\d\d\d \d\d:\d\d:\d\d GMT$/);
      // expect(result.body['File1']).to.have.property('Content-Type').which.is.a('string');
      expect(result.body).to.have.property('Folder2/');
      expect(result.body['Folder2/']).to.have.property('ETag').which.is.a('string').which.is.not.empty;
      expect(result.body).to.have.property('File2');
      expect(result.body['File2']).to.have.property('ETag', '5dd8f0a21b2fb0062');
      expect(result.body).to.have.property('Folder3/');
      expect(result.body['Folder3/']).to.have.property('ETag').which.is.a('string').which.is.not.empty;
      expect(result.body).to.have.property('File3');
      expect(result.body['File3']).to.have.property('ETag', '5dd8f0a21b2fb0063');
      expect(result.body['File3']).to.have.property('Content-Length', 283);
      expect(result.body['File3']).to.have.property('Last-Modified').which.matches(/^\w\w\w, \d\d \w\w\w \d\d\d\d \d\d:\d\d:\d\d GMT$/);
      // expect(result.body['File3']).to.have.property('Content-Type').which.is.a('string');
    });

    it("keeps items named __proto__ and constructor in folder listings", async () => {
      function file(name) {
        return {
          ".tag": "file",
          name: name,
          path_lower: "/remotestorage/stuff/" + name.toLowerCase(),
          path_display: "/remotestorage/stuff/" + name,
          id: "id:" + name,
          server_modified: "2022-04-27T13:55:03Z",
          rev: "rev" + name,
          size: 10
        };
      }
      fetchMock.config.overwriteRoutes = false;
      fetchMock.mock(
        {method: 'POST', url: FOLDER_URL, repeat: 1},
        {status: 200, body: JSON.stringify({entries: [file('constructor')], has_more: true, cursor: 'cur1'})}
      ).mock(
        {method: 'POST', url: FOLDER_URL + '/continue'},
        {status: 200, body: JSON.stringify({entries: [file('__proto__')], has_more: false, cursor: 'cur2'})}
      );
      const result = await dropbox.get('/stuff/');

      expect(Object.keys(result.body)).to.deep.equal(['constructor', '__proto__']);
      expect(result.body).to.have.own.property('__proto__').which.has.property('ETag', 'rev__proto__');
      expect(result.body).to.have.own.property('constructor').which.has.property('ETag', 'revconstructor');
    });

    /* happy path */
    it('text file with success emits wire-busy & wire-done but not network-online if remote.online was true', async () => {
      const mockNetworkOnline = sinon.spy();
      const mockWireBusy = sinon.spy();
      const mockWireDone = sinon.spy();
      rs.on('network-online', mockNetworkOnline);
      rs.on('wire-busy', mockWireBusy);
      rs.on('wire-done', mockWireDone);
      dropbox.connected = true;
      dropbox.online = true;

      const CONTENT = "Once and never again.";
      const REVISION = "5e8d6825";
      const apiResult = {
        name: "grault",
        path_lower: "/remotestorage/corge/grault",
        path_display: "/remotestorage/corge/grault",
        id: "id:T-bOiI",
        client_modified: "2022-09-17T02:48:10Z",
        server_modified: "2022-09-18T12:00:00Z",
        rev: REVISION,
        size: CONTENT.length,
        is_downloadable: true,
        content_hash: "f7e2cc8d4c6"
      };
      fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, {status: 200, body: CONTENT, headers: {'Dropbox-API-Result': httpHeaderSafeJson(apiResult), 'Content-Type': 'application/octet-stream'}});
      const result = await dropbox.get('/corge/grault', {});

      const calls = fetchMock.calls('getFile');
      expect(calls).to.have.lengthOf(1);
      expect(calls[0][1]).to.have.property('headers');
      expect(calls[0][1].headers).to.have.property('Authorization', 'Bearer ' + ACCESS_TOKEN);
      expect(calls[0][1].headers).to.have.property('Dropbox-API-Arg', JSON.stringify({path: '/remotestorage/corge/grault'}));
      expect(result).to.have.property('statusCode', 200);
      expect(result).to.have.property('body', CONTENT);
      // expect(result).to.have.property('contentType').and.match(/^text\/plain\b/);
      expect(result).to.have.property('revision', REVISION);

      await new Promise(resolve => setTimeout(resolve, 0));
      expect(mockNetworkOnline.called).to.equal(false);
      expect(mockWireBusy.called).to.equal(true);
      expect(mockWireDone.called).to.equal(true);
    });

    const textTypes = ['text/plain', 'text/markdown', 'text/csv', 'text/html', 'application/mathml+xml','application/xhtml+xml','image/svg+xml','application/x-yaml','application/javascript', 'application/ecmascript','message/rfc822'];
    textTypes.forEach(type => {
      it(`downloads a ${type} file intact`, async () => {
        const content = `Some text nominally of type ${type}`;
        const data = textEncoder.encode(content);
        const REVISION = "1001";
        const apiResult = {
          name: type.split('/')[1],
          path_lower: "/remotestorage/" + type,
          path_display: "/remotestorage/" + type,
          id: "id:B-lkdfjd" + type,
          client_modified: "2022-09-17T02:48:10Z",
          server_modified: "2022-09-18T12:00:00Z",
          rev: REVISION,
          size: content.length,
          is_downloadable: true,
          content_hash: "cde930a"
        };
        fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, {status: 200, body: data, headers: {'Content-Type': 'application/octet-stream', 'Dropbox-API-Result': httpHeaderSafeJson(apiResult)}}, {sendAsJson: false});
        const result = await dropbox.get('/' + type);

        const calls = fetchMock.calls('getFile');
        expect(calls).to.have.lengthOf(1);
        expect(calls[0][1]).to.have.property('headers');
        expect(calls[0][1].headers).to.have.property('Dropbox-API-Arg', JSON.stringify({path: '/remotestorage/' + type}));
        expect(result).to.have.property('statusCode', 200);
        expect(result).to.have.property('body').which.equals(content);
        // expect(result).to.have.property('contentType', type);
        expect(result).to.have.property('revision', REVISION);
      });
    });

    /* also happy path */
    it('returns a JSON file as text', async () => {
      const OBJECT = {
        openapi: "3.1.0",
        servers: [
          { url: "https://example.edu/" }
        ],
      };
      const CONTENT = JSON.stringify(OBJECT);
      const REVISION = "9a8d193fb";
      const apiResult = {
        name: "waldo",
        path_lower: "/remotestorage/garply/waldo",
        path_display: "/remotestorage/garply/waldo",
        id: "id:T-lkjdlf",
        client_modified: "2022-09-17T02:48:10Z",
        server_modified: "2022-09-18T12:00:00Z",
        rev: REVISION,
        size: CONTENT.length,
        is_downloadable: true,
        content_hash: "f7e2cc8d4c6"
      };
      fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, {status: 200, body: CONTENT, headers: {'Content-Type': 'application/octet-stream', 'Dropbox-API-Result': httpHeaderSafeJson(apiResult)}});
      const result = await dropbox.get('/garply/waldo');

      const calls = fetchMock.calls('getFile');
      expect(calls).to.have.lengthOf(1);
      expect(calls[0][1]).to.have.property('headers');
      expect(calls[0][1].headers).to.have.property('Authorization', 'Bearer ' + ACCESS_TOKEN);
      expect(calls[0][1].headers).to.have.property('Dropbox-API-Arg', JSON.stringify({path: '/remotestorage/garply/waldo'}));
      expect(result).to.have.property('statusCode', 200);
      expect(result).to.have.property('body', CONTENT);
      expect(result).to.have.property('contentType').and.match(/^application\/json\b/);
      expect(result).to.have.property('revision', REVISION);
    });

    ['123', 'true', 'null', '{ "a": 1 }\n'].forEach(content => {
      it(`returns a file containing ${JSON.stringify(content)} as text`, async () => {
        const data = textEncoder.encode(content);
        fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, {status: 200, body: data, headers: {'Content-Type': 'application/octet-stream', 'Dropbox-API-Result': httpHeaderSafeJson({rev: '1002'})}}, {sendAsJson: false});
        const result = await dropbox.get('/garply/waldo');

        expect(result).to.have.property('statusCode', 200);
        expect(result).to.have.property('body', content);
        expect(result).to.have.property('contentType').and.match(/^application\/json\b/);
      });
    });

    it('lets BaseClient read a JSON file as text and as an object', async () => {
      const content = '{ "a": 1 }\n';
      const data = textEncoder.encode(content);
      fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, {status: 200, body: data, headers: {'Content-Type': 'application/octet-stream', 'Dropbox-API-Result': httpHeaderSafeJson({rev: '1002'})}}, {sendAsJson: false});
      rs.local = undefined;   // read from Dropbox, not from the cache
      rs.remote = dropbox;
      rs.access.claim('garply', 'rw');
      const client = rs.scope('/garply/');

      await expect(client.getFile('waldo')).to.eventually.have.property('data', content);
      await expect(client.getObject('waldo')).to.eventually.deep.equal({a: 1});
    });

    const binaryTypes = ['application/octet-stream', 'image/jpeg', 'audio/ogg', 'video/mp4', 'font/woff2', 'application/mathematica', 'text/rtf', 'model/gltf-binary'];
    binaryTypes.forEach(type => {
      it(`returns ${type} file as an ArrayBuffer`, async () => {
        const data = new Int32Array([21, 2_147_483_647, -42, 0, 69, -2_147_483_648]);
        const revision = "1001";
        const apiResult = {
          name: type.split('/')[1],
          path_lower: "/remotestorage/" + type,
          path_display: "/remotestorage/" + type,
          id: "id:B-lkdfjd" + type,
          client_modified: "2022-09-17T02:48:10Z",
          server_modified: "2022-09-18T12:00:00Z",
          rev: revision,
          size: data.length,
          is_downloadable: true,
          content_hash: "cde930a"
        };
        fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, {status: 200, body: data, headers: {'Content-Type': 'application/octet-stream', 'Dropbox-API-Result': httpHeaderSafeJson(apiResult)}}, {sendAsJson: false});
        const result = await dropbox.get('/' + type);

        const calls = fetchMock.calls('getFile');
        expect(calls).to.have.lengthOf(1);
        expect(calls[0][1]).to.have.property('headers');
        expect(calls[0][1].headers).to.have.property('Dropbox-API-Arg', JSON.stringify({path: '/remotestorage/' + type}));
        expect(result).to.have.property('statusCode', 200);
        // expect(result).to.have.property('contentType', type);
        expect(result).to.have.property('revision', revision);
        expect(result).to.have.property('body').which.is.instanceof(ArrayBuffer);
        expect(ArrayBuffer.isView(result.body)).to.equal(false);
        expect(new Int32Array(result.body)).to.deep.equal(data);
      });
    });

    it("JSON encodes a Dropbox-API-Arg header", async () => {
      const data = new Uint16Array([21, 31, 65536, 42, 0, 69]);
      const revision = '2001';
      const apiResult = {
        name: "café.txt",
        path_lower: "/remotestorage/straße/café.txt",
        path_display: "/remotestorage/straße/café.txt",
        id: "id:T-oisjl",
        client_modified: "2022-09-17T02:48:10Z",
        server_modified: "2022-09-18T12:00:00Z",
        rev: revision,
        size: data.length * data.BYTES_PER_ELEMENT,
        is_downloadable: true,
        content_hash: "f7e2cc8d4c6"
      };

      fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, {status: 200, body: data, headers: {'Dropbox-API-Result': httpHeaderSafeJson(apiResult)}}, {sendAsJson: false});
      const result = await dropbox.get('/straße/café.txt');

      const calls = fetchMock.calls('getFile');
      expect(calls).to.have.lengthOf(1);
      expect(calls[0][1]).to.have.property('headers');
      expect(calls[0][1].headers).to.have.property('Dropbox-API-Arg', '{"path":"/remotestorage/stra\\u00dfe/cafe\\u0301.txt"}');
      expect(result).to.have.property('statusCode', 200);
      expect(result).to.have.property('contentType', null);
      expect(result).to.have.property('revision', revision);
      expect(result).to.have.property('body').which.is.instanceof(ArrayBuffer);
      expect(ArrayBuffer.isView(result.body)).to.equal(false);
      expect(new Uint16Array(result.body)).to.deep.equal(data);
    });

    it("triggers fetchDelta first when initial fetch isn't complete and ifNoneMatch is given", async () => {
      // Reproduces the guard at src/dropbox.ts:380 — a conditional GET issued
      // before the first fetchDelta must defer until the local rev cache has
      // caught up with the server, so the ifNoneMatch comparison is correct.
      dropbox._initialFetchDone = false;
      const fetchDeltaSpy = sandbox.spy(dropbox, 'fetchDelta');

      fetchMock.mock(
        {name: 'postFolder', method: 'POST', url: FOLDER_URL},
        {status: 200, body: JSON.stringify({entries: []})}
      );
      fetchMock.mock(
        {name: 'getFile', url: DOWNLOAD_URL},
        {status: 304}
      );

      const result = await dropbox.get('/foo', { ifNoneMatch: 'whatever' });

      expect(fetchDeltaSpy.callCount).to.equal(1);
      const calls = fetchMock.calls();
      // fetchDelta (postFolder) must be called before the GET request
      expect(calls[0][0]).to.equal(FOLDER_URL);
      expect(calls[1][0]).to.equal(DOWNLOAD_URL);
      expect(result).to.have.property('statusCode', 304);
    });

    it("responses without a Content-Type header still work", async () => {
      const REVISION = '101';
      const CONTENT = 'response-body';
      // Use a binary body + sendAsJson:false so fetchMock doesn't auto-inject
      // a Content-Type response header. Verifies the dropbox adapter copes
      // when the server doesn't supply one (see src/dropbox.ts:435).
      const data = new TextEncoder().encode(CONTENT);
      const apiResult = { rev: REVISION };
      fetchMock.mock(
        {name: 'getFile', url: DOWNLOAD_URL},
        {status: 200, body: data, headers: {'Dropbox-API-Result': httpHeaderSafeJson(apiResult)}},
        {sendAsJson: false}
      );

      const result = await dropbox.get('/foo/bar');

      expect(result).to.have.property('statusCode', 200);
      expect(result).to.have.property('body', CONTENT);
      expect(result).to.have.property('revision', REVISION);
    });

    it("responds with status 304 Not Modified if revision matches the server", async () => {
      fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, {status: 304});
      const result = await dropbox.get('/fred/plugh', { ifNoneMatch: 'corned-beef-hash' });

      const calls = fetchMock.calls('getFile');
      expect(calls).to.have.lengthOf(1);
      expect(calls[0][1]).to.have.property('headers');
      expect(calls[0][1].headers).to.have.property('Authorization', 'Bearer ' + ACCESS_TOKEN);
      expect(calls[0][1].headers).to.have.property('Dropbox-API-Arg', JSON.stringify({path: '/remotestorage/fred/plugh'}));
      expect(calls[0][1].headers).to.have.property('If-None-Match', 'corned-beef-hash');
      expect(result).to.have.property('statusCode', 304);
    });

    it("returns 200 and content if revision doesn't match the server", async () => {
      const CONTENT = "The rain in Spain stays mainly in the plain.";
      const REVISION = "1002";
      const apiResult = {
        name: "gimbal",
        path_lower: "/remotestorage/orlap/gimbal",
        path_display: "/remotestorage/orlap/gimbal",
        id: "id:A-l329v",
        client_modified: "2022-09-17T02:48:10Z",
        server_modified: "2022-09-18T12:00:00Z",
        rev: REVISION,
        size: CONTENT.length,
        is_downloadable: true,
        content_hash: "939d9a9e9"
      };
      fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL}, {status: 200, body: CONTENT, headers: {'Dropbox-API-Result': httpHeaderSafeJson(apiResult)}});
      const result = await dropbox.get('/orlap/gimbal', { ifNoneMatch: '1001' });

      const calls = fetchMock.calls('getFile');
      expect(calls).to.have.lengthOf(1);
      expect(calls[0][1]).to.have.property('headers');
      expect(calls[0][1].headers).to.have.property('Dropbox-API-Arg', JSON.stringify({path: '/remotestorage/orlap/gimbal'}));
      expect(calls[0][1].headers).to.have.property('If-None-Match', '1001');
      expect(result).to.have.property('statusCode', 200);
      expect(result).to.have.property('body', CONTENT);
    });

    it("when access token is expired, makes two attempts and does not retry when the token is unchanged", async () => {
      const configureSpy = sinon.spy(dropbox, 'configure');
      const storeTokensSpy = sinon.spy(dropbox, '_storeTokens');
      fetchMock.mock(
        {name: 'getFile', url: DOWNLOAD_URL},
        {status: 401, body: JSON.stringify({error_summary: "expired_access_token/", error: {".tag": "expired_access_token"}})}
      );
      const newAccessToken = 'READWRITEEVERYTHING';
      const tokenResponse = {
        access_token: newAccessToken,
        expires_in: 14_400,
        token_type: 'bearer',
        scope: 'account_info.read files.content.read files.content.write files.metadata.read files.metadata.write',
        account_id: 'lkdjflkeo345l09v90vf80',
        refresh_token: REFRESH_TOKEN,
      };
      fetchMock.mock(
        {name: 'postToken', method: 'POST', url: TOKEN_URL},
        {status: 200, body:JSON.stringify(tokenResponse)}
      );
      const result = await dropbox.get('/xyzzy');

      expect(storeTokensSpy.callCount).to.equal(2);
      for (let i = 0; i < 2; ++i) {
        expect(storeTokensSpy.getCall(i).args).to.deep.equal([newAccessToken, REFRESH_TOKEN, 'bearer']);
      }
      expect(configureSpy.called).to.equal(false);

      const getCalls = fetchMock.calls('getFile');
      expect(getCalls).to.have.lengthOf(2);
      for (let c=0; c < 2; ++c) {
        expect(getCalls[c][1]).to.have.property('headers');
        // The first download does use the original token - it appears to be
        // a bug in fetch-mock that this test doesn't observe that.
        expect(getCalls[c][1].headers).to.have.property('Authorization', 'Bearer ' + newAccessToken);
        expect(getCalls[c][1].headers).to.have.property('Dropbox-API-Arg', JSON.stringify({path: '/remotestorage/xyzzy'}));
        expect(getCalls[c][1].headers).not.to.have.property('If-None-Match');
      }

      const authCalls = fetchMock.calls('postToken');
      expect(authCalls).to.have.length(2);
      for (let a=0; a < 2; ++a) {
        expect(authCalls[a][1]).to.have.property('headers');
        expect(authCalls[a][1].headers).to.have.property('Content-Type', 'application/x-www-form-urlencoded');
        const formValues = new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: CLIENT_ID,
          refresh_token: REFRESH_TOKEN,
        });
        expect(authCalls[a][1].body).to.equal(formValues.toString());
      }
      expect(result).to.have.property('statusCode', 401);
    });

    it("returns status 404 when file does not exist", async () => {
      fetchMock.mock(
        {name: 'getFile', url: DOWNLOAD_URL},
        {status: 409, body: JSON.stringify({error_summary: 'path/not_found/...'})}
      );
      const result = await dropbox.get('/hoge');

      const calls = fetchMock.calls('getFile');
      expect(calls).to.have.lengthOf(1);
      expect(calls[0][1]).to.have.property('headers');
      expect(calls[0][1].headers).to.have.property('Authorization', 'Bearer ' + ACCESS_TOKEN);
      expect(calls[0][1].headers).to.have.property('Dropbox-API-Arg', JSON.stringify({path: '/remotestorage/hoge'}));
      expect(calls[0][1].headers).not.to.have.property('If-None-Match');
      expect(result).to.have.property('statusCode', 404);
      expect(result.body).to.be.undefined;
    });

    it("rejects promise on status 409 [most errors] from the server", async () => {
      fetchMock.mock(
        { name: 'getFile', url: DOWNLOAD_URL },
        { status: 409, body: JSON.stringify({
          "error_summary": "to/no_write_permission/..",
          "error": {".tag": "to", "to": {".tag": "no_write_permission"}}
        }) }
      );
      await expect(dropbox.get('/thud')).to.be.rejectedWith(/no_write_permission/);

      const calls = fetchMock.calls('getFile');
      expect(calls).to.have.lengthOf(1);
      expect(calls[0][1]).to.have.property('headers');
      expect(calls[0][1].headers).to.have.property('Authorization', 'Bearer ' + ACCESS_TOKEN);
      expect(calls[0][1].headers).to.have.property('Dropbox-API-Arg', JSON.stringify({path: '/remotestorage/thud'}));
      expect(calls[0][1].headers).not.to.have.property('If-None-Match');
    });

    // TODO: can the user_message field of errors be passed to the user?

    it("reports changes in subfolders after sync", async () => {
      const initialEntries = [
        {'.tag': 'file', path_lower: '/remotestorage/file', path_display: '/remotestorage/file', rev: '1'},
        {'.tag': 'folder', path_lower: '/remotestorage/foo', path_display: '/remotestorage/foo'}
      ];
      fetchMock.config.overwriteRoutes = false;
      fetchMock.mock(
        {name: 'postFolder', method: 'POST', url: FOLDER_URL, repeat: 1},
        {status: 200, body: JSON.stringify({entries: initialEntries})},
        {repeat: 2}
      );
      const result1 = await dropbox.get('/');

      expect(fetchMock.calls()).to.have.lengthOf(1);
      expect(result1).to.have.property('statusCode', 200);
      expect(result1).to.have.property('revision').which.is.a('string');
      expect(result1).to.have.property('body').which.is.an('object');
      expect(result1.body).to.have.property('foo/').which.is.an('object');
      expect(result1.body['foo/']).to.have.property('ETag').which.is.a('string');
      const initialFooRev = result1.body['foo/'].ETag;

      await expect(dropbox.fetchDelta()).to.be.fulfilled;
      expect(fetchMock.calls()).to.have.lengthOf(2);

      const result2 = await dropbox.get('/', { ifNoneMatch: result1.revision });

      expect(fetchMock.calls()).to.have.lengthOf(2);
      expect(result2).to.have.property('statusCode', 304);
      expect(dropbox._revCache.get('/foo/')).equals(initialFooRev);

      fetchMock.reset();
      fetchMock.mock(
        {name: 'postFolder', method: 'POST', url: FOLDER_URL, repeat: 1},
        {status: 200, body: JSON.stringify({
          entries: [...initialEntries,
            {'.tag': 'file', path_lower: '/remotestorage/foo/bar', path_display: '/remotestorage/foo/bar', rev: '1'},
          ]
        })},
        {repeat: 2}
      );
      await expect(dropbox.fetchDelta()).to.be.fulfilled;
      expect(fetchMock.calls()).to.have.lengthOf(1);

      const result3 = await dropbox.get('/', { ifNoneMatch: result1.revision });

      expect(fetchMock.calls()).to.have.lengthOf(2);
      expect(result3).to.have.property('statusCode', 200);   // not 304 Not Modified
      expect(result3).to.have.property('revision').which.is.a('string');
      expect(result3.revision).not.to.equal(result1.revision);
      expect(result3).to.have.property('body').which.is.an('object');
      expect(result3.body).to.have.property('foo/').which.is.an('object');
      expect(result3.body['foo/']).to.have.property('ETag').which.is.a('string');
      expect(result3.body['foo/'].ETag).not.to.equal(initialFooRev);
    });

    it("calls share() after getting a public path (and the value returned by get is unchanged)", async () => {
      sandbox.spy(dropbox, 'share');

      const CONTENT = "Good news!";
      const REVISION = "101";
      const apiResult = {
        name: "announcement",
        path_lower: "/remotestorage/public/announcement",
        path_display: "/remotestorage/public/announcement",
        id: "id:Z-ljsfa9",
        client_modified: "2022-09-17T02:48:10Z",
        server_modified: "2022-09-18T12:00:00Z",
        rev: REVISION,
        size: CONTENT.length,
        is_downloadable: true,
        content_hash: "f7e2cc8d4c6"
      };
      fetchMock.mock({name: 'getFile', url: DOWNLOAD_URL},
        {status: 200, body: CONTENT, headers: {'Dropbox-API-Result': httpHeaderSafeJson(apiResult)}});
      fetchMock.mock({name: 'postSharing', method: 'POST', url: SHARING_URL},
        {status: 200, body: JSON.stringify({
          name: 'announcement',
          path_lower: '/remotestorage/public/announcement',
          url: 'https://dropbox.sharing/url'
        })});
      const result = await dropbox.get('/public/announcement');

      let calls = fetchMock.calls();
      expect(calls.length).to.be.greaterThanOrEqual(1);
      expect(calls[0][1]).to.have.property('headers');
      expect(calls[0][1].headers).to.have.property('Dropbox-API-Arg', JSON.stringify({path: '/remotestorage/public/announcement'}));
      expect(result).to.have.property('statusCode', 200);
      expect(result.body).to.equal(CONTENT);

      await new Promise(resolve => {
        const id = setInterval(() => {
          if (fetchMock.calls().length >= 2) {
            clearInterval(id);
            resolve(null);
          }
        }, 5);
      });
      calls = fetchMock.calls();
      expect(calls[1][0]).to.equal(SHARING_URL);
      expect(calls[1][1].headers).to.have.property('Content-Type').which.matches(/^application\/json\b/);
      const shareBody = JSON.parse(calls[1][1].body);
      expect(shareBody).to.have.property('path', '/remotestorage/public/announcement');
      expect(calls).to.have.lengthOf(2);

      expect(dropbox.share.callCount).to.equal(1);
      expect(dropbox.share.getCall(0).args[0]).to.equal('/public/announcement');
      expect(dropbox._itemRefs['/public/announcement']).to.equal('https://dropbox.sharing/url');
    });
  });

  describe("put", () => {
    it('rejects a promise if not connected', async () => {
      dropbox.connected = false;

      const p = dropbox.put('/bar', 'spam', 'text/plain', {});
      expect(p).to.be.instanceof(Promise);
      await expect(p).to.be.rejectedWith(/not connected/);
    });

    it("responds with status 200 on successful unconditional put", async () => {
      fetchMock.mock(
        {name: 'postUpload', method: 'POST', url: UPLOAD_URL},
        {status: 200, body: JSON.stringify({path: '/remotestorage/straße/Það.txt', rev: '101'})}
      );
      const result = await dropbox.put('/straße/Það.txt', 'some data', 'text/plain');

      const calls = fetchMock.calls();
      expect(calls).to.have.lengthOf(1);
      expect(calls[0][0]).to.equal(UPLOAD_URL);
      expect(calls[0][1].headers).to.have.property('Authorization', 'Bearer ' + ACCESS_TOKEN);
      expect(calls[0][1].headers).to.have.property('Dropbox-API-Arg', '{"path":"/remotestorage/stra\\u00dfe/\\u00dea\\u00f0.txt","mode":{".tag":"overwrite"},"mute":true}');
      expect(calls[0][1].body).to.equal('some data');
      expect(result).to.have.property('statusCode', 200);
      expect(result).to.have.property('revision', '101');
      expect(dropbox._revCache.get('/straße/Það.txt')).to.equal('101');
    });

    it("causes the revision to propagate down in revCache", async () => {
      dropbox._revCache.set('/', '101');
      dropbox._revCache.set('/zwelp/', '101');
      dropbox._revCache.set('/zwelp/onk', '101');

      fetchMock.mock(
        {name: 'postUpload', method: 'POST', url: UPLOAD_URL},
        {status: 200, body: JSON.stringify({path: '/remotestorage/zwelp/onk', rev: '102'})}
      );
      const result = await dropbox.put('/zwelp/onk', 'data', 'text/plain');

      const calls = fetchMock.calls();
      expect(calls).to.have.lengthOf(1);
      expect(calls[0][0]).to.equal(UPLOAD_URL);
      expect(calls[0][1].headers).to.have.property('Dropbox-API-Arg', JSON.stringify({"path":"/remotestorage/zwelp/onk","mode":{".tag":"overwrite"},"mute":true}));
      expect(calls[0][1].body).to.equal('data');
      expect(result).to.have.property('statusCode', 200);
      expect(result).to.have.property('revision', '102');
      expect(dropbox._revCache.get('/zwelp/onk')).to.equal('102');
      expect(dropbox._revCache.get('/zwelp/')).to.not.equal('101');
      expect(dropbox._revCache.get('/')).to.not.equal('101');
    });

    it("responds with status 412 if ifMatch condition doesn't match from cache", async () => {
      dropbox._revCache.set('/rep/lok', '102');

      const result = await dropbox.put('/rep/lok', 'data', 'text/plain', { ifMatch: '101' });
      expect(fetchMock.calls()).to.have.lengthOf(0);
      expect(result).to.have.property('statusCode', 412);
      expect(result).to.have.property('revision', '102');
    });

    it("responds with status 412 if ifMatch condition doesn't match from server", async () => {
      dropbox._revCache.set('/zom/baz', '101');

      fetchMock.mock(
        {name: 'postMetadata', method: 'POST', url: METADATA_URL},
        {status: 200, body: JSON.stringify({
          ".tag": "file",
          path_display: '/remotestorage/zom/baz', path_lower: '/remotestorage/zom/baz',
          rev: '102'})}
      );
      const result = await dropbox.put('/zom/baz', 'data', 'text/plain', { ifMatch: '101' });

      expect(fetchMock.calls()).to.have.lengthOf(1);
      expect(result).to.have.property('statusCode', 412);
      expect(result).to.have.property('revision', '102');
    });

    it("succeeds if ifMatch condition matches", async () => {
      dropbox._revCache.set('/mif/maf', '101');

      fetchMock.mock(
        {name: 'postMetadata', method: 'POST', url: METADATA_URL},
        {status: 200, body: JSON.stringify({
          ".tag": "file",
          path_display: '/remotestorage/mif/maf', path_lower: '/remotestorage/mif/maf',
          rev: '101'})}
      );
      fetchMock.mock(
        {name: 'postUpload', method: 'POST', url: UPLOAD_URL},
        {status: 200, body: JSON.stringify({path: '/remotestorage/mif/maf', rev: '102'})}
      );
      const result = await dropbox.put('/mif/maf', 'data', 'text/plain',  { ifMatch: '101' });

      const calls = fetchMock.calls();
      expect(calls).to.have.lengthOf(2);
      expect(calls[0][0]).to.equal(METADATA_URL);
      expect(calls[0][1].body).to.equal(JSON.stringify({"path":"/remotestorage/mif/maf"}));
      expect(calls[1][0]).to.equal(UPLOAD_URL);
      expect(calls[1][1].body).to.equal("data");
      expect(result).to.have.property('statusCode', 200);
      expect(result).to.have.property('revision', '102');
    });

    it("responds with status 412 if ifNoneMatch * condition fails from cache", async () => {
      dropbox._revCache.set('/zor/fim', '101');

      const result = await dropbox.put('/zor/fim', 'data', 'text/plain',  { ifNoneMatch: '*' });

      const calls = fetchMock.calls();
      expect(calls).to.have.lengthOf(0);
      expect(result).to.have.property('statusCode', 412);
      expect(result).to.have.property('revision', '101');
    });

    it("responds with status 412 if ifNoneMatch * condition fails from server", async () => {
      fetchMock.mock(
        {name: 'postMetadata', method: 'POST', url: METADATA_URL},
        {status: 200, body: JSON.stringify({hash: 'hash123', rev: '101'})}
      );
      const result = await dropbox.put('/zor/fud', 'data', 'text/plain',  { ifNoneMatch: '*' });

      const calls = fetchMock.calls();
      expect(calls).to.have.lengthOf(1);
      expect(calls[0][0]).to.equal(METADATA_URL);
      expect(calls[0][1].body).to.equal(JSON.stringify({"path":"/remotestorage/zor/fud"}));
      expect(result).to.have.property('statusCode', 412);
      expect(result).to.have.property('revision', '101');
    });

    it("succeeds if ifNoneMatch * condition succeeds", async () => {
      fetchMock.mock(
        {name: 'postMetadata', method: 'POST', url: METADATA_URL},
        {status: 409, body: JSON.stringify({
          error_summary: "path/not_found/",
          error: {".tag": "path", path: {".tag": "not_found"}}
        })}
      );
      fetchMock.mock(
        {name: 'postUpload', method: 'POST', url: UPLOAD_URL},
        {status: 200, body: JSON.stringify({path: '/remotestorage/zor/mop', rev: '101'})}
      );
      const result = await dropbox.put('/zor/mop', 'data', 'text/plain',  { ifNoneMatch: '*' });

      const calls = fetchMock.calls();
      expect(calls).to.have.lengthOf(2);
      expect(calls[0][0]).to.equal(METADATA_URL);
      expect(calls[0][1].body).to.equal(JSON.stringify({"path":"/remotestorage/zor/mop"}));
      expect(calls[1][0]).to.equal(UPLOAD_URL);
      expect(calls[1][1].body).to.equal("data");
      expect(result).to.have.property('statusCode', 200);
      expect(result).to.have.property('revision', '101');
    });

    it("returns status 412 if ifMatch condition fails from cache", async () => {
      dropbox._revCache.set('/tutu/tyty', '102');

      const result = await dropbox.put('/tutu/tyty', 'data', 'text/plain',  { ifMatch: '101' });

      const calls = fetchMock.calls();
      expect(calls).to.have.lengthOf(0);
      expect(result).to.have.property('statusCode', 412);
      expect(result).to.have.property('revision', '102');
    });

    it("returns the error status it received from DropBox", async () => {
      fetchMock.mock(
        {name: 'postUpload', method: 'POST', url: UPLOAD_URL},
        {status: 409, body: JSON.stringify({
          "error": {".tag": "other"},
          "error_summary": "other/..."}
        )}
      );
      const result = await dropbox.put('/titi/toto', 'more data', 'text/plain');

      const calls = fetchMock.calls();
      expect(calls).to.have.lengthOf(1);
      expect(calls[0][0]).to.equal(UPLOAD_URL);
      expect(calls[0][1].headers).to.have.property('Dropbox-API-Arg', JSON.stringify({"path":"/remotestorage/titi/toto","mode":{".tag":"overwrite"},"mute":true}));
      expect(calls[0][1].body).to.equal('more data');
      expect(result).to.have.property('statusCode', 409);
      expect(result).not.to.have.property('revision');
      expect(dropbox._revCache.get('/titi/toto')).to.be.a('string');
    });
  });

  describe("delete", () => {
    it('rejects a promise if not connected', async () => {
      dropbox.connected = false;

      const p = dropbox.delete('/spam', {});
      expect(p).to.be.instanceof(Promise);
      await expect(p).to.be.rejectedWith(/not connected/);
    });

    it("deletes file and removes it from revCache, without condition", async () => {
      dropbox._revCache.set('/spam/ham', '1001');

      fetchMock.mock(
        {name: 'postDelete', method: 'POST', url: DELETE_URL},
        {status: 200, body: JSON.stringify({
          '.tag': 'file', rev: '1001', name: 'ham',
          path_display: "/remotestorage/spam/ham", path_lower: "/remotestorage/spam/ham"})}
      );
      const result = await dropbox.delete('/spam/ham');

      const calls = fetchMock.calls();
      expect(calls).to.have.lengthOf(1);
      expect(calls[0][0]).to.equal(DELETE_URL);
      expect(calls[0][1]).to.have.property('method', 'POST');
      expect(calls[0][1].headers).to.have.property('Authorization', 'Bearer ' + ACCESS_TOKEN);
      expect(calls[0][1].headers).to.have.property('Content-Type').which.matches(/^application\/json\b/);
      expect(calls[0][1]).to.have.property('body', JSON.stringify({path: "/remotestorage/spam/ham"}));
      expect(result).to.have.property('statusCode', 200);
      expect(result).to.have.property('revision', '1001');
      expect(dropbox._revCache.get('/spam/ham')).to.be.null;
    });

    it("returns status 412, when ifMatch condition fails", async () => {
      dropbox._revCache.set('/eggs/toast', '1002');

      const result = await dropbox.delete('/eggs/toast', { ifMatch: '1001'});
      expect(fetchMock.calls()).to.have.lengthOf(0);
      expect(result).to.have.property('statusCode', 412);
      expect(dropbox._revCache.get('/eggs/toast')).to.equal('1002');
    });

    it("deletes file and removes it from revCache, when ifMatch condition succeeds", async () => {
      const metadata = {
        '.tag': 'file', rev: '1001', name: 'xyzzy',
        path_display: "/remotestorage/fnord/xyzzy", path_lower: "/remotestorage/fnord/xyzzy"
      };
      dropbox._revCache.set('/fnord/xyzzy', '1001');

      fetchMock.mock(
        {name: 'postMetadata', method: 'POST', url: METADATA_URL},
        {status: 200, body: JSON.stringify(metadata)}
      );
      fetchMock.mock(
        {name: 'postDelete', method: 'POST', url: DELETE_URL},
        {status: 200, body: JSON.stringify(metadata)}
      );
      const result = await dropbox.delete('/fnord/xyzzy', {ifMatch: metadata.rev});

      const calls = fetchMock.calls();
      expect(calls).to.have.lengthOf(2);
      expect(calls[1][0]).to.equal(DELETE_URL);
      expect(calls[1][1]).to.have.property('method', 'POST');
      expect(calls[1][1].headers).to.have.property('Content-Type').which.matches(/^application\/json\b/);
      expect(calls[1][1]).to.have.property('body', JSON.stringify({path: "/remotestorage/fnord/xyzzy"}));
      expect(result).to.have.property('statusCode', 200);
      expect(result).to.have.property('revision', metadata.rev);
      expect(dropbox._revCache.get('/fnord/xyzzy')).to.be.null;
    });

    it("returns the erroneous status it received from DropBox", async () => {
      fetchMock.mock(
        {name: 'postDelete', method: 'POST', url: DELETE_URL},
        {status: 409, body: JSON.stringify({
          "error": {".tag": "too_many_write_operations"},
          "error_summary": "too_many_write_operations/..."
        })}
      );
      const result = await dropbox.delete('/widget/gadget');

      const calls = fetchMock.calls();
      expect(calls).to.have.lengthOf(1);
      expect(calls[0][0]).to.equal(DELETE_URL);
      expect(calls[0][1]).to.have.property('method', 'POST');
      expect(calls[0][1].headers).to.have.property('Content-Type').which.matches(/^application\/json\b/);
      expect(calls[0][1]).to.have.property('body', JSON.stringify({path: "/remotestorage/widget/gadget"}));
      expect(result).to.have.property('statusCode', 409);
    });
  });

  describe("getItemURL", () => {
    const LIST_SHARED_URL = 'https://api.dropboxapi.com/2/sharing/list_shared_links';
    const PUBLIC_PATH = '/public/photo.jpg';
    const SHARE_URL = 'https://www.dropbox.com/s/abc123/photo.jpg?dl=0';

    it("returns undefined for non-public paths", async () => {
      const url = await dropbox.getItemURL('/private/secret.txt');
      expect(url).to.be.undefined;
    });

    it("returns undefined for public folder paths (not files)", async () => {
      const url = await dropbox.getItemURL('/public/');
      expect(url).to.be.undefined;
    });

    it("returns cached URL from _itemRefs without making an API call", async () => {
      dropbox._itemRefs[PUBLIC_PATH] = SHARE_URL;

      const url = await dropbox.getItemURL(PUBLIC_PATH);

      expect(url).to.equal(SHARE_URL);
      expect(fetchMock.calls()).to.have.lengthOf(0);
    });

    it("calls share() and returns new URL when not cached", async () => {
      sandbox.spy(dropbox, 'share');
      fetchMock.mock(
        {name: 'postSharing', method: 'POST', url: SHARING_URL},
        {status: 200, body: JSON.stringify({
          name: 'photo.jpg',
          path_lower: '/remotestorage/public/photo.jpg',
          url: SHARE_URL
        })}
      );

      const url = await dropbox.getItemURL(PUBLIC_PATH);

      expect(url).to.equal(SHARE_URL);
      expect(dropbox.share.callCount).to.equal(1);
      expect(dropbox.share.getCall(0).args[0]).to.equal(PUBLIC_PATH);
      expect(dropbox._itemRefs[PUBLIC_PATH]).to.equal(SHARE_URL);
    });

    it("fetches existing link when Dropbox reports shared_link_already_exists", async () => {
      fetchMock.mock(
        {name: 'postSharing', method: 'POST', url: SHARING_URL},
        {status: 409, body: JSON.stringify({
          error: {'.tag': 'shared_link_already_exists'},
          error_summary: 'shared_link_already_exists/...'
        })}
      );
      fetchMock.mock(
        {name: 'listSharing', method: 'POST', url: LIST_SHARED_URL},
        {status: 200, body: JSON.stringify({
          links: [{url: SHARE_URL}],
          has_more: false
        })}
      );

      const url = await dropbox.getItemURL(PUBLIC_PATH);

      expect(url).to.equal(SHARE_URL);
      expect(dropbox._itemRefs[PUBLIC_PATH]).to.equal(SHARE_URL);
    });

    it("rejects when the Dropbox API returns an unexpected error", async () => {
      const uncachedPath = '/public/other.jpg';
      fetchMock.mock(
        {name: 'postSharing', method: 'POST', url: SHARING_URL},
        {status: 409, body: JSON.stringify({
          error: {'.tag': 'no_permission'},
          error_summary: 'no_permission/...'
        })}
      );

      await expect(dropbox.getItemURL(uncachedPath)).to.be.rejectedWith('API error');
    });
  });
});

// Generic backend assertions shared with other backend adapters.
// Lives in its own describe block (no shared beforeEach) so the helper's
// freshly-constructed client isn't pre-configured/connected by surrounding setup.
describe('Dropbox', () => {
  beforeEach(() => {
    localStorage.removeItem(SETTINGS_KEY);
  });

  backendBehavior(() => {
    const rs = new RemoteStorage();
    rs.setApiKeys({ dropbox: 'some-client-id' });
    return rs.dropbox;
  });
});
