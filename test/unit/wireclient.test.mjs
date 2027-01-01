import 'mocha';
import * as chai from "chai";
import { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import fetchMock from 'fetch-mock';
import sinon from 'sinon';

import { localStorage } from '../helpers/memoryStorage.mjs';
import config from '../../build/config.js';
import { RemoteStorage } from '../../build/remotestorage.js';
import WireClient from '../../build/wireclient.js';
import { noRefreshSettings } from '../../build/remote.js';
import SyncError from '../../build/sync-error.js';

chai.use(chaiAsPromised);

const BASE_URI = 'https://example.com/storage/test';
const TOKEN = 'foobarbaz';
const WIRECLIENT_SETTINGS_KEY = 'remotestorage:wireclient';

describe('WireClient', () => {
  let rs;
  let client;
  let connectedClient;

  beforeEach(() => {
    // A WireClient applies the stored settings in a setTimeout(…, 0), so the
    // previous test's connected settings could connect `client` before the
    // test runs, depending on timing
    localStorage.removeItem(WIRECLIENT_SETTINGS_KEY);
    rs = new RemoteStorage();
    client = new WireClient(rs);
    // Defensive reset to avoid leakage across tests
    client.configure({ href: undefined, token: undefined, userAddress: undefined, storageApi: undefined });
    client.connected = false;

    connectedClient = new WireClient(rs);
    connectedClient.configure({ href: BASE_URI, token: TOKEN });
  });

  afterEach(() => {
    fetchMock.reset();
    // Ensure clients are disconnected and cleaned up
    if (client) {
      client.connected = false;
      client.href = undefined;
      client.token = undefined;
    }
    if (connectedClient) {
      connectedClient.href = undefined;
      connectedClient.token = undefined;
      connectedClient.connected = false;
    }
    rs = undefined;
    client = undefined;
    connectedClient = undefined;
  });

  describe('Detect support', () => {
    it('reports not supported when neither fetch nor XMLHttpRequest exist', () => {
      const origFetch = globalThis.fetch;
      const origXHR = globalThis.XMLHttpRequest;
      try {
        // Temporarily remove globals
        // eslint-disable-next-line no-global-assign
        globalThis.fetch = undefined;
        // eslint-disable-next-line no-global-assign
        globalThis.XMLHttpRequest = undefined;

        expect(WireClient._rs_supported()).to.equal(false);
      } finally {
        // Restore globals
        // eslint-disable-next-line no-global-assign
        globalThis.fetch = origFetch;
        // eslint-disable-next-line no-global-assign
        globalThis.XMLHttpRequest = origXHR;
      }
    });

    it('reports supported when fetch or XMLHttpRequest exist', () => {
      expect(WireClient._rs_supported()).to.equal(true);
    });
  });

  describe(".rs_init", function() {
    it('sets remote correctly', () => {
      expect(rs.remote).to.be.an.instanceof(WireClient);
      expect(rs.remote.online).to.be.true;
    });
  });

  describe('#configure', () => {
    it('sets the given parameters', () => {
      client.configure({
        userAddress: 'test@example.com',
        storageApi: 'draft-dejong-remotestorage-26'
      });
      expect(client.userAddress).to.equal('test@example.com');
      expect(client.storageApi).to.equal('draft-dejong-remotestorage-26');
    });

    it('does not overwrite parameters when not given', () => {
      client.configure({ userAddress: 'test@example.com' });
      expect(client.userAddress).to.equal('test@example.com');
      client.configure({ href: 'http://foo/bar' });
      expect(client.userAddress).to.equal('test@example.com');
      expect(client.href).to.equal('http://foo/bar');
    });

    it('determines if revisions are supported, based on the storageApi', () => {
      client.configure({ storageApi: 'draft-dejong-remotestorage-00' });
      expect(client.supportsRevs).to.be.true;
      client.configure({ storageApi: 'draft-dejong-remotestorage-01' });
      expect(client.supportsRevs).to.be.true;
      client.configure({ storageApi: 'https://www.w3.org/community/rww/wiki/read-write-web-00#simple' });
      expect(client.supportsRevs).to.be.false;
      client.configure({ storageApi: 'draft-dejong-remotestorage-26' });
      expect(client.supportsRevs).to.be.true;
    });

    it('sets "connected" to true, once href and token are given', () => {
      expect(client.connected).to.be.false;
      expect(connectedClient.connected).to.be.true;
    });
  });

  describe('Events', () => {
    let busy, done, online, offline;

    beforeEach(() => {
      busy = done = online = offline = 0;
      rs.on('wire-busy', () => { busy++; });
      rs.on('wire-done', () => { done++; });
      rs.on('network-offline', () => { offline++; });
      rs.on('network-online', () => { online++; });

      fetchMock.mock(
        { name: 'getFile', url: `${BASE_URI}/foo/ok` },
        { status: 200, headers: { 'Content-Type': 'text/plain; charset=UTF-8', 'ETag': '"new"' }, body: 'Hello' }
      );
      fetchMock.mock(
        { name: 'getFileFail', url: `${BASE_URI}/foo/fail` },
        { throws: 'something went wrong at the HTTP request level' }
      );
      fetchMock.mock(
        { name: 'getFolder', url: `${BASE_URI}/foo/ok/` },
        { status: 200, headers: { 'Content-Type': 'text/plain; charset=UTF-8' },
          body: JSON.stringify({'@context':'http://remotestorage.io/spec/folder-description', items: {}}) }
      );
      fetchMock.mock(
        { name: 'getFolderFail', url: `${BASE_URI}/foo/fail/` },
        { throws: 'something went wrong at the HTTP request level' }
      );
      fetchMock.mock(
        { name: 'putFile', url: `${BASE_URI}/foo/ok`, method: 'PUT' },
        { status: 200 }
      );
      fetchMock.mock(
        { name: 'putFileFail', url: `${BASE_URI}/foo/fail`, method: 'PUT' },
        { throws: 'something went wrong at the HTTP request level' }
      );
      fetchMock.mock(
        { name: 'deleteFile', url: `${BASE_URI}/foo/ok`, method: 'DELETE' },
        { status: 200 }
      );
      fetchMock.mock(
        { name: 'deleteFileFail', url: `${BASE_URI}/foo/fail`, method: 'DELETE' },
        { throws: 'something went wrong at the HTTP request level' }
      );
    });

    it('#get emits "wire-busy" and "wire-done" on successful request', async () => {
      await connectedClient.get('/foo/ok');
      expect(busy).to.equal(1);
      expect(done).to.equal(1);
    });

    it('#get emits "wire-busy" and "wire-done" on failed request', async () => {
      await expect(connectedClient.get('/foo/fail')).to.be.rejected;
      expect(busy).to.equal(1);
      expect(done).to.equal(1);
    });

    it('#get emits "wire-busy" and "wire-done" on successful folder request', async () => {
      await connectedClient.get('/foo/ok/');
      expect(busy).to.equal(1);
      expect(done).to.equal(1);
    });

    it('#get emits "wire-busy" and "wire-done" on failed folder request', async () => {
      await expect(connectedClient.get('/foo/fail/')).to.be.rejected;
      expect(busy).to.equal(1);
      expect(done).to.equal(1);
    });

    it('#get emits "network-offline" on request failure when previously online', async () => {
      connectedClient.online = true;
      await expect(connectedClient.get('/foo/fail')).to.be.rejected;
      expect(offline).to.equal(1);
    });

    it('#get does not emit "network-offline" on request failure when previously offline', async () => {
      connectedClient.online = false;
      await expect(connectedClient.get('/foo/fail')).to.be.rejected;
      expect(offline).to.equal(0);
    });

    it('#get emits "network-online" on request success when previously offline', async () => {
      connectedClient.online = false;
      await connectedClient.get('/foo/ok');
      expect(online).to.equal(1);
    });

    it('#get does not emit "network-online" on request success when previously online', async () => {
      connectedClient.online = true;
      await connectedClient.get('/foo/ok');
      expect(online).to.equal(0);
    });

    it('#get emits "network-online" on folder request when previously offline', async () => {
      connectedClient.online = false;
      await connectedClient.get('/foo/ok/');
      expect(online).to.equal(1);
    });

    it('#put emits "wire-busy" and "wire-done" on successful request', async () => {
      await connectedClient.put('/foo/ok', 'body', 'content-type', {});
      expect(busy).to.equal(1);
      expect(done).to.equal(1);
    });

    it('#put emits "wire-busy" and "wire-done" on failed request', async () => {
      await expect(connectedClient.put('/foo/fail', 'body', 'content-type', {})).to.be.rejected;
      expect(busy).to.equal(1);
      expect(done).to.equal(1);
    });

    it('#delete emits "wire-busy" and "wire-done" on successful request', async () => {
      await connectedClient.delete('/foo/ok');
      expect(busy).to.equal(1);
      expect(done).to.equal(1);
    });

    it('#delete emits "wire-busy" and "wire-done" on failed request', async () => {
      await expect(connectedClient.delete('/foo/fail')).to.be.rejected;
      expect(busy).to.equal(1);
      expect(done).to.equal(1);
    });
  });

  describe('#get', () => {
    beforeEach(() => {
      fetchMock.mock(
        { name: 'getOK', url: `${BASE_URI}/foo/bar` },
        { status: 200, headers: { 'Content-Type': 'text/plain; charset=UTF-8' },
          body: 'OK' }
      );
      fetchMock.mock(
        { name: 'getJSON', url: `${BASE_URI}/foo/json` },
        { status: 200, headers: { 'Content-Type': 'application/json; charset=UTF-8' },
          body: '{"foo": "bar"}' }
      );
      fetchMock.mock(
        { name: 'getUnauthorized', url: `${BASE_URI}/foo/unauthorized` },
        { status: 401 }
      );
    });

    it('rejects when not connected', async () => {
      await expect(client.get('/foo')).to.be.rejected;
    });

    it('returns a promise', async () => {
      const res = connectedClient.get('/foo//bar');
      expect(res).to.be.a('promise');
    });

    it('sets "Authorization" header', async () => {
      await connectedClient.get('/foo/bar');
      const call = fetchMock.calls('getOK')[0];
      expect(call[1].headers).to.have.property('Authorization').which.equals('Bearer ' + TOKEN);
    });

    it('sets "If-None-Match" header when revisions supported', async () => {
      connectedClient.configure({ storageApi: 'draft-dejong-remotestorage-01' });
      await connectedClient.get('/foo/bar', { ifNoneMatch: 'something' });
      const call = fetchMock.calls('getOK')[0];
      expect(call[1].headers).to.have.property('If-None-Match').which.equals('"something"');
    });

    it('does not set "If-None-Match" when revisions supported but no rev is given', async () => {
      connectedClient.configure({ storageApi: 'draft-dejong-remotestorage-01' });
      await connectedClient.get('/foo/bar');
      const call = fetchMock.calls('getOK')[0];
      expect(call[1].headers).not.to.have.property('If-None-Match');
    });

    it('does not set "If-None-Match" when revisions are not supported', async () => {
      connectedClient.configure({ storageApi: 'https://www.w3.org/community/rww/wiki/read-write-web-00#simple' });
      await connectedClient.get('/foo/bar', { ifNoneMatch: 'something' });
      const call = fetchMock.calls('getOK')[0];
      expect(call[1].headers).not.to.have.property('If-None-Match');
    });

    it('emits an Unauthorized error on 401 responses', function(done) {
      rs.on('error', (error) => {
        expect(error.name).to.equal('Unauthorized');
        done();
      });
      connectedClient.get('/foo/unauthorized');
    });

    it('strips duplicate slashes from the path', async () => {
      const res = await connectedClient.get('/foo//bar');
      expect(res.body).to.equal('OK');
    });

    it('returns content type, HTTP status, and response body', async () => {
      const res = await connectedClient.get('/foo/bar');
      expect(res.statusCode).to.equal(200);
      expect(res.contentType).to.equal('text/plain; charset=UTF-8');
      expect(res.body).to.equal('OK');
    });

    it('does not unpack JSON responses', async () => {
      const res = await connectedClient.get('/foo/json');
      expect(res.statusCode).to.equal(200);
      expect(res.contentType).to.equal('application/json; charset=UTF-8');
      expect(res.body).to.equal('{"foo": "bar"}');
    });

    it('returns raw response body and strips legacy charset=binary suffix from contentType', async () => {
      fetchMock.mock(`${BASE_URI}/foo/binary`, {
        status: 200, body: 'something',
        headers: { 'Content-Type': 'application/octet-stream; charset=binary' }
      });
      const res = await connectedClient.get('/foo/binary');
      expect(res.statusCode).to.equal(200);
      expect(res.contentType).to.equal('application/octet-stream');
      expect(res.body).to.be.a('ArrayBuffer');
      const text = new TextDecoder('utf-8').decode(new Uint8Array(res.body));
      expect(text).to.equal('something');
    });

    it('preserves legitimate charset parameters in contentType', async () => {
      fetchMock.mock(`${BASE_URI}/foo/text`, {
        status: 200, body: 'hello',
        headers: { 'Content-Type': 'text/html; charset=UTF-8' }
      });
      const res = await connectedClient.get('/foo/text');
      expect(res.statusCode).to.equal(200);
      expect(res.contentType).to.equal('text/html; charset=UTF-8');
    });

    it('returns text when content type missing and body only contains printable characters', async () => {
      const body = new TextEncoder().encode('something else').buffer;
      fetchMock.mock(`${BASE_URI}/foo/no-type`, {
        status: 200, body, headers: { 'Content-Type': '' }
      }, { sendAsJson: false });
      const res = await connectedClient.get('/foo/no-type');
      expect(res.statusCode).to.equal(200);
      expect(res.contentType).to.be.null;
      expect(res.body).to.be.a('string');
      expect(res.body).to.equal('something else');
    });

    it('returns text when content type missing and body is text', async () => {
      fetchMock.mock(`${BASE_URI}/foo/no-type`, {
        status: 200, body: 'stringy', headers: { 'Content-Type': '' }
      }, { sendAsJson: false });
      const res = await connectedClient.get('/foo/no-type');
      expect(res.statusCode).to.equal(200);
      expect(res.contentType).to.be.null;
      expect(res.body).to.be.a('string');
      expect(res.body).to.equal('stringy');
    });

    it('discards the body for document 404s', async () => {
      fetchMock.mock(`${BASE_URI}/foo/nothing-here`, {
        status: 404, body: 'not found',
        headers: { 'Content-Type': 'text/html' }
      });
      const res = await connectedClient.get('/foo/nothing-here');
      expect(res.statusCode).to.equal(404);
      expect(res.body).to.be.undefined;
    });

    it('discards the body for folder 404s', async () => {
      fetchMock.mock(`${BASE_URI}/foo/nothing-here/`, {
        status: 404, body: '{}',
        headers: { 'Content-Type': 'application/ld+json' }
      });
      const res = await connectedClient.get('/foo/nothing-here/');
      expect(res.statusCode).to.equal(404);
      expect(res.body).to.be.undefined;
    });

    it('discards the body for document 412s', async () => {
      fetchMock.mock(`${BASE_URI}/foo/conflict`, {
        status: 412, body: 'conflict',
        headers: { 'Content-Type': 'text/html' }
      });
      const res = await connectedClient.get('/foo/conflict');
      expect(res.statusCode).to.equal(412);
      expect(res.body).to.be.undefined;
    });

    it('discards the body, returns revision for document 304s', async () => {
      fetchMock.mock(`${BASE_URI}/foo/bars`, {
        status: 304, body: undefined,
        headers: { 'Content-Type': 'text/plain', 'ETag': '"foo"' }
      }, { sendAsJson: false });
      const res = await connectedClient.get('/foo/bars', { ifNoneMatch: 'foo' });
      expect(res.statusCode).to.equal(304);
      expect(res.body).to.be.undefined;
      expect(res.revision).to.equal('foo');
    });

    it('unpacks pre-02 folder listing as items map', async () => {
      fetchMock.mock(`${BASE_URI}/foo/01/`, {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: '{"one":"etag1","two/":"etag2"}' }
      );
      const res = await connectedClient.get('/foo/01/');
      expect(res.statusCode).to.equal(200);
      expect(res.contentType).to.equal("application/json; charset=UTF-8");
      expect(res.body['one']['ETag']).to.equal('etag1');
      expect(res.body['two/']['ETag']).to.equal('etag2');
    });

    it('keeps items named __proto__ and constructor in pre-02 folder listings', async () => {
      fetchMock.mock(`${BASE_URI}/foo/01/`, {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: '{"__proto__":"etag1","constructor":"etag2"}' }
      );
      const res = await connectedClient.get('/foo/01/');
      expect(Object.keys(res.body)).to.deep.equal(['__proto__', 'constructor']);
      expect(res.body).to.have.own.property('__proto__').that.deep.equals({ ETag: 'etag1' });
      expect(res.body).to.have.own.property('constructor').that.deep.equals({ ETag: 'etag2' });
    });

    it('unpacks -02 folder listings', async () => {
      fetchMock.mock(`${BASE_URI}/foo/02/`, {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify({
          "@context": "http://remotestorage.io/spec/folder-description",
          items: {
            a: {
              "ETag": "qwer",
              "Content-Length": 5,
              "Content-Type": "text/html"
            },
            "b/": {
              "ETag": "asdf",
              "Content-Type":"application/json",
              "Content-Length": 137
            }
          }
        })
      });
      const res = await connectedClient.get('/foo/02/');
      expect(res.statusCode).to.equal(200);
      expect(res.contentType).to.equal("application/json; charset=UTF-8");
      expect(res.body).to.deep.equal({
        a: { "ETag": "qwer", "Content-Length": 5, "Content-Type": "text/html" },
        "b/": { "ETag": "asdf", "Content-Type":"application/json", "Content-Length": 137 }
      });
    });

    it('aborts requests when response is too slow', async () => {
      const originalTimeout = config.requestTimeout;
      config.requestTimeout = 300;

      fetchMock.mock(`${BASE_URI}/foo/slow`, {
        status: 200, body: 'OK',
        headers: { 'Content-Type': 'text/plain; charset=UTF-8' }
      }, { delay: 500 });

      await expect(connectedClient.get('/foo/slow')).to.be.rejectedWith('timeout');
      config.requestTimeout = originalTimeout;
    });
  });

  describe('#put', () => {
    beforeEach(() => {
      connectedClient.configure({ storageApi: 'draft-dejong-remotestorage-02' });

      fetchMock.mock(
        { name: 'putFileOK', url: `${BASE_URI}/foo/bar`, method: 'PUT' },
        { status: 200, headers: { 'ETag': '"rev123"' } }
      );
      fetchMock.mock(
        { name: 'putBinary', url: `${BASE_URI}/foo/binary`, method: 'PUT' },
        { status: 200 }
      );
    });

    it('rejects when not connected', async () => {
      await expect(client.put('/foo', 'bla', 'text/plain')).to.be.rejected;
    });

    it('uses the PUT method and sends the request body', async () => {
      await connectedClient.put('/foo/bar', 'something', 'text/plain');
      const call = fetchMock.calls('putFileOK')[0];
      expect(call[0]).to.equal(`${BASE_URI}/foo/bar`);
      expect(call[1].method).to.equal('PUT');
      expect(call[1].body).to.equal('something');
    });

    it('sends the correct headers', async () => {
      await connectedClient.put('/foo/bar', 'something else', 'text/foo');
      const call = fetchMock.calls('putFileOK')[0];
      expect(call[1].headers['Content-Type']).to.equal('text/foo');
      expect(call[1].headers['Authorization']).to.equal('Bearer foobarbaz');
      expect(call[1].headers).not.to.have.property('If-None-Match');
      expect(call[1].headers).not.to.have.property('If-Match');
    });

    it('sends If-None-Match header when revisions are supported and rev is given', async () => {
      await connectedClient.put('/foo/bar', '1', 'text/plain', { ifNoneMatch: 'etag1' });
      const call = fetchMock.calls('putFileOK')[0];
      expect(call[1].headers['If-None-Match']).to.equal('"etag1"');
      expect(call[1].headers).not.to.have.property('If-Match');
    });

    it('sends If-Match header when revisions are supported and rev is given', async () => {
      await connectedClient.put('/foo/bar', '1', 'text/plain', { ifMatch: 'etag2' });
      const call = fetchMock.calls('putFileOK')[0];
      expect(call[1].headers['If-Match']).to.equal('"etag2"');
      expect(call[1].headers).not.to.have.property('If-None-Match');
    });

    it('encodes special characters in the path', async () => {
      const url = `${BASE_URI}/foo/A%252FB/bar`;
      fetchMock.mock(
        { name: 'putEncoded', url, method: 'PUT' },
        { status: 200 }
      );

      await connectedClient.put('/foo/A%2FB/bar', 'baz', 'text/plain');
      const calls = fetchMock.calls('putEncoded');
      expect(calls).to.have.lengthOf(1);
      expect(calls[0][0]).to.equal(url);
    });

    it('encodes spaces in the path', async () => {
      const url = `${BASE_URI}/foo/A%20B/bar`;
      fetchMock.mock(
        { name: 'putWithSpace', url, method: 'PUT' },
        { status: 200 }
      );

      await connectedClient.put('/foo/A B/bar', 'baz', 'text/plain');
      const calls = fetchMock.calls('putWithSpace');
      expect(calls).to.have.lengthOf(1);
      expect(calls[0][0]).to.equal(url);
    });

    it('leaves slash characters in the path', async () => {
      const url = `${BASE_URI}/test/foo/A/B/C/D/E`;
      fetchMock.mock(
        { name: 'putWithSlashes', url, method: 'PUT' },
        { status: 200 }
      );

      await connectedClient.put('/test/foo/A/B/C/D/E', 'slash it!', 'text/plain');
      const calls = fetchMock.calls('putWithSlashes');
      expect(calls).to.have.lengthOf(1);
      expect(calls[0][0]).to.equal(url);
    });

    it('removes redundant slash characters in the path', async () => {
      const url = `${BASE_URI}/test/foo/A/B/C/D/E`;
      fetchMock.mock(
        { name: 'putWithSlashes', url, method: 'PUT' },
        { status: 200 }
      );

      await connectedClient.put('/test/foo/A/B/C///D/E', 'slash it!', 'text/plain');
      const calls = fetchMock.calls('putWithSlashes');
      expect(calls).to.have.lengthOf(1);
      expect(calls[0][0]).to.equal(url);
    });

    it('adds no charset for strings', async () => {
      await connectedClient.put('/foo/bar', 'something', 'text/html');
      const call = fetchMock.calls('putFileOK')[0];
      expect(call[1].headers).to.have.property('Content-Type').which.equals('text/html');
    });

    it('preserves charset for strings', async () => {
      await connectedClient.put('/foo/bar', 'something', 'text/html; charset=UTF-8');
      let call = fetchMock.calls('putFileOK')[0];
      expect(call[1].headers).to.have.property('Content-Type').which.equals('text/html; charset=UTF-8');
    });

    it('does not add charset for ArrayBuffer PUT', async () => {
      await connectedClient.put('/foo/binary', new ArrayBuffer(3), 'image/jpeg');
      const call = fetchMock.calls('putBinary')[0];
      expect(call[1].headers).to.have.property('Content-Type').which.equals('image/jpeg');
    });

    it('preserves caller-supplied charset for ArrayBuffer PUT', async () => {
      await connectedClient.put('/foo/binary', new ArrayBuffer(3), 'image/jpeg; charset=custom');
      const call = fetchMock.calls('putBinary')[0];
      expect(call[1].headers).to.have.property('Content-Type').which.equals('image/jpeg; charset=custom');
    });

    it('discards body and content type, returns revision for document 200s', async () => {
      const res = await connectedClient.put(
        '/foo/bar', 'something', 'text/html; charset=UTF-8',
        { ifMatch: 'rev123' }
      );
      expect(res.body).to.be.undefined;
      expect(res.contentType).to.be.undefined;
      expect(res.revision).to.equal('rev123');
    });
  });

  describe('#delete', () => {
    beforeEach(() => {
      connectedClient.configure({ storageApi: 'draft-dejong-remotestorage-26' });
      fetchMock.mock(
        { name: 'deleteOK', url: `${BASE_URI}/foo/bar`, method: 'DELETE' },
        { status: 204, body: undefined }, { sendAsJson: false }
      );
    });

    it('throws error when not connected', () => {
      expect(() => client.delete('/foo')).to.throw(/not connected/);
    });

    it('uses the DELETE method and sets the correct headers', async () => {
      await connectedClient.delete('/foo/bar');
      const call = fetchMock.calls('deleteOK')[0];
      expect(call[0]).to.equal(`${BASE_URI}/foo/bar`);
      expect(call[1].method).to.equal('DELETE');
      expect(call[1].headers['Authorization']).to.equal('Bearer foobarbaz');
      expect(call[1].headers).not.to.have.property('If-None-Match');
      expect(call[1].headers).not.to.have.property('If-Match');
    });

    it('sends If-Match header when revisions are supported and rev is given', async () => {
      await connectedClient.delete('/foo/bar', { ifMatch: 'etag1' });
      const call = fetchMock.calls('deleteOK')[0];
      expect(call[1].headers['If-Match']).to.equal('"etag1"');
      expect(call[1].headers).not.to.have.property('If-None-Match');
    });

    it('discards body and content type, returns revision for document 200s', async () => {
      fetchMock.mock({
        url: `${BASE_URI}/foo/begone`, method: 'DELETE'
      }, {
        status: 200, body: undefined,
        headers: {'Content-Type': 'text/plain', 'ETag': '"ohai"' }
      }, { sendAsJson: false });
      const res = await connectedClient.delete('/foo/begone', { ifMatch: 'ohai' });
      expect(res.statusCode).to.equal(200);
      expect(res.body).to.be.undefined;
      expect(res.contentType).to.be.undefined;
      expect(res.revision).to.equal('ohai');
    });

    it('discards revision for document 200s when no ETag is returned', async () => {
      fetchMock.mock(
        { url: `${BASE_URI}/foo/begone`, method: 'DELETE' },
        { status: 200, body: undefined },
        { sendAsJson: false }
      );
      const res = await connectedClient.delete('/foo/begone');
      expect(res.statusCode).to.equal(200);
      expect(res.body).to.be.undefined;
      expect(res.contentType).to.be.undefined;
      expect(res.revision).to.be.null;
    });

    it('discards body and content type, returns revision for document 204s', async () => {
      fetchMock.mock({
        url: `${BASE_URI}/foo/begone`, method: 'DELETE'
      }, {
        status: 204, body: undefined,
        headers: {'Content-Type': 'text/plain', 'ETag': '"ohai"' }
      }, { sendAsJson: false });
      const res = await connectedClient.delete('/foo/begone', { ifMatch: 'ohai' });
      expect(res.statusCode).to.equal(204);
      expect(res.body).to.be.undefined;
      expect(res.contentType).to.be.undefined;
      expect(res.revision).to.equal('ohai');
    });
  });

  describe('ETags', () => {
    const url = `${BASE_URI}/foo/weak`;

    beforeEach(() => {
      connectedClient.configure({ storageApi: 'draft-dejong-remotestorage-02' });
    });

    it('returns the revision of a weak ETag without the W/ prefix', async () => {
      fetchMock.mock(url, {
        status: 200, body: 'Hello',
        headers: { 'Content-Type': 'text/plain; charset=UTF-8', 'ETag': 'W/"r1"' }
      });
      const res = await connectedClient.get('/foo/weak');
      expect(res.revision).to.equal('r1');
    });

    it('sends a valid If-Match header after receiving a weak ETag', async () => {
      fetchMock.mock(url, { status: 200, headers: { 'ETag': 'W/"r1"' } });
      const res = await connectedClient.put('/foo/weak', 'one', 'text/plain');
      await connectedClient.put('/foo/weak', 'two', 'text/plain', { ifMatch: res.revision });
      expect(fetchMock.calls()[1][1].headers['If-Match']).to.equal('"r1"');
    });

    it('strips quotes from strong, weak and unquoted values', () => {
      expect(connectedClient.stripQuotes('"r1"')).to.equal('r1');
      expect(connectedClient.stripQuotes('W/"r1"')).to.equal('r1');
      expect(connectedClient.stripQuotes('r1')).to.equal('r1');
      expect(connectedClient.stripQuotes('W/r1')).to.equal('W/r1');
      expect(connectedClient.stripQuotes('"aW/"')).to.equal('aW/');
      expect(connectedClient.stripQuotes('')).to.equal('');
      expect(connectedClient.stripQuotes(null)).to.be.null;
    });
  });

  describe('Token refresh', () => {
    const TOKEN_URL = 'https://example.com/oauth/token';
    const CLIENT_ID = 'https://app.example';
    const NEW_TOKEN = 'n3wt0k3n';
    let errors;

    function mockGet (token, status) {
      fetchMock.mock(
        { name: `get-${token}`, url: `${BASE_URI}/foo/bar`, headers: { Authorization: `Bearer ${token}` } },
        { status, headers: { 'Content-Type': 'text/plain' }, body: 'OK' }
      );
    }

    function mockRefresh (response) {
      fetchMock.mock({ name: 'refresh', method: 'POST', url: TOKEN_URL }, response);
    }

    beforeEach(() => {
      connectedClient.configure({ refreshToken: 'r3fr3sh', tokenURL: TOKEN_URL, clientId: CLIENT_ID });
      errors = [];
      rs.on('error', err => errors.push(err));
    });

    it('stores the refresh settings with the rest, so they survive a reload', async () => {
      const stored = JSON.parse(localStorage.getItem(WIRECLIENT_SETTINGS_KEY));
      expect(stored).to.include({ refreshToken: 'r3fr3sh', tokenURL: TOKEN_URL, clientId: CLIENT_ID });

      const reloaded = new WireClient(rs);
      // The constructor applies the stored settings in a setTimeout(…, 0);
      // timers run in order, so this one runs after it
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(reloaded.refreshToken).to.equal('r3fr3sh');
      expect(reloaded.TOKEN_URL).to.equal(TOKEN_URL);
      expect(reloaded.clientId).to.equal(CLIENT_ID);
    });

    it('does not restore the stored session over one configured before the restore runs', async () => {
      localStorage.setItem(WIRECLIENT_SETTINGS_KEY, JSON.stringify({
        userAddress: 'a@ho.st', href: 'https://a.example/storage', token: 'a-token',
        refreshToken: 'a-refresh', tokenURL: 'https://a.example/token', clientId: CLIENT_ID
      }));
      const other = new WireClient(rs);
      // Configured synchronously, before the constructor's deferred restore
      other.configure({
        userAddress: 'b@ho.st', href: 'https://b.example/storage', token: 'b-token',
        refreshToken: 'b-refresh', tokenURL: 'https://b.example/token', clientId: CLIENT_ID
      });

      await new Promise(resolve => setTimeout(resolve, 0));

      expect(other.href).to.equal('https://b.example/storage');
      expect(other.token).to.equal('b-token');
      expect(other.refreshToken).to.equal('b-refresh');
      expect(other.TOKEN_URL).to.equal('https://b.example/token');
      // The unfixed code restored the stored session and flipped this back to 'a@ho.st'
      expect(other.userAddress).to.equal('b@ho.st');
    });

    it('still restores the stored session when only the user address was configured meanwhile', async () => {
      localStorage.setItem(WIRECLIENT_SETTINGS_KEY, JSON.stringify({
        userAddress: 'a@ho.st', href: 'https://a.example/storage', token: 'a-token',
        refreshToken: 'a-refresh', tokenURL: 'https://a.example/token', clientId: CLIENT_ID
      }));
      const loaded = new WireClient(rs);
      // connect() sets the user address synchronously, before the restore
      loaded.configure({ userAddress: 'a@ho.st' });

      await new Promise(resolve => setTimeout(resolve, 0));

      expect(loaded.token).to.equal('a-token');
      expect(loaded.refreshToken).to.equal('a-refresh');
      expect(loaded.TOKEN_URL).to.equal('https://a.example/token');
    });

    it('does not restore the stored session for a different account', async () => {
      localStorage.setItem(WIRECLIENT_SETTINGS_KEY, JSON.stringify({
        userAddress: 'a@ho.st', href: 'https://a.example/storage', token: 'a-token',
        refreshToken: 'a-refresh', tokenURL: 'https://a.example/token', clientId: CLIENT_ID
      }));
      const other = new WireClient(rs);
      // connect() for another account sets the user address synchronously
      other.configure({ userAddress: 'b@ho.st' });

      await new Promise(resolve => setTimeout(resolve, 0));

      expect(other.userAddress).to.equal('b@ho.st');
      expect(other.token).to.equal(undefined);
      expect(other.connected).to.equal(false);
    });

    it('does not restore the stored session over a disconnect() before the restore runs', async () => {
      localStorage.setItem(WIRECLIENT_SETTINGS_KEY, JSON.stringify({
        userAddress: 'a@ho.st', href: 'https://a.example/storage', token: 'a-token',
        refreshToken: 'a-refresh', tokenURL: 'https://a.example/token', clientId: CLIENT_ID
      }));
      const disconnected = new WireClient(rs);
      // disconnect() clears the settings synchronously
      disconnected.configure({
        userAddress: null, href: null, token: null,
        refreshToken: null, tokenURL: null, clientId: null
      });

      await new Promise(resolve => setTimeout(resolve, 0));

      expect(disconnected.href).to.equal(null);
      expect(disconnected.token).to.equal(null);
      expect(disconnected.refreshToken).to.equal(null);
      expect(disconnected.connected).to.equal(false);
    });

    it('keeps the old token while refreshing, so concurrent requests are not refused as "not connected"', async () => {
      mockGet(TOKEN, 401);
      mockGet(NEW_TOKEN, 200);
      let duringRefresh;
      mockRefresh(() => {
        duringRefresh = { connected: connectedClient.connected, token: connectedClient.token };
        return { status: 200, body: JSON.stringify({ access_token: NEW_TOKEN }) };
      });

      await connectedClient.get('/foo/bar');

      expect(duringRefresh).to.deep.equal({ connected: true, token: TOKEN });
    });

    it('refreshes the access token on a 401 and retries the request with it', async () => {
      mockGet(TOKEN, 401);
      mockGet(NEW_TOKEN, 200);
      mockRefresh({ status: 200, body: JSON.stringify({ access_token: NEW_TOKEN }) });

      const res = await connectedClient.get('/foo/bar');

      expect(res.statusCode).to.equal(200);
      const body = new URLSearchParams(fetchMock.calls('refresh')[0][1].body);
      expect(body.get('grant_type')).to.equal('refresh_token');
      expect(body.get('refresh_token')).to.equal('r3fr3sh');
      expect(body.get('client_id')).to.equal(CLIENT_ID);
      expect(connectedClient.token).to.equal(NEW_TOKEN);
      expect(errors).to.be.empty;
    });

    it('refreshes once for concurrent 401s', async () => {
      mockGet(TOKEN, 401);
      mockGet(NEW_TOKEN, 200);
      mockRefresh({ status: 200, body: JSON.stringify({ access_token: NEW_TOKEN }) });

      const results = await Promise.all([connectedClient.get('/foo/bar'), connectedClient.get('/foo/bar')]);

      expect(results.map(r => r.statusCode)).to.deep.equal([200, 200]);
      expect(fetchMock.calls('refresh')).to.have.lengthOf(1);
    });

    it('emits Unauthorized and forgets the refresh settings when the refresh token is rejected', async () => {
      mockGet(TOKEN, 401);
      mockRefresh({ status: 400, body: JSON.stringify({ error: 'invalid_grant' }) });

      const res = await connectedClient.get('/foo/bar');

      expect(res.statusCode).to.equal(401);
      expect(errors.map(e => e.name)).to.deep.equal(['Unauthorized']);
      expect(connectedClient.refreshToken).to.equal(null);
      expect(connectedClient.TOKEN_URL).to.equal(null);
      expect(connectedClient.clientId).to.equal(null);
      // As without a refresh token: the expired token stays, and every 401
      // emits Unauthorized until the app reconnects
      expect(connectedClient.token).to.equal(TOKEN);
    });

    it('keeps the refresh token when the token endpoint fails for another reason', async () => {
      mockGet(TOKEN, 401);
      mockRefresh({ status: 500, body: JSON.stringify({ error: 'server_error' }) });

      const res = await connectedClient.get('/foo/bar');

      expect(res.statusCode).to.equal(401);
      expect(errors.map(e => e.name)).to.deep.equal(['Unauthorized']);
      expect(connectedClient.refreshToken).to.equal('r3fr3sh');
      expect(connectedClient.token).to.equal(TOKEN);
    });

    for (const [outcome, response] of [
      ['succeeds', { status: 200, body: JSON.stringify({ access_token: NEW_TOKEN }) }],
      ['fails', { status: 500, body: JSON.stringify({ error: 'server_error' }) }]
    ]) {
      it(`leaves the session alone when a refresh ${outcome} after it changed`, async () => {
        mockGet(TOKEN, 401);
        mockRefresh(() => {
          // e.g. disconnect() while the refresh is in flight
          connectedClient.configure({ href: null, token: null, refreshToken: null, tokenURL: null, clientId: null });
          return response;
        });

        await connectedClient.get('/foo/bar');

        expect(connectedClient.token).to.equal(null);
        expect(connectedClient.refreshToken).to.equal(null);
        expect(localStorage.getItem(WIRECLIENT_SETTINGS_KEY)).not.to.include(NEW_TOKEN);
        expect(localStorage.getItem(WIRECLIENT_SETTINGS_KEY)).not.to.include(TOKEN);
      });
    }

    it("doesn't retry a request with the token of a session that replaced its own", async () => {
      // The answer arrives after another account connected, keeping the
      // refresh settings; its token must not go to this request's endpoint
      fetchMock.mock(
        { url: `${BASE_URI}/foo/bar`, headers: { Authorization: `Bearer ${TOKEN}` } },
        () => {
          connectedClient.configure({ token: 'other-account' });
          return { status: 401 };
        }
      );
      mockGet('other-account', 200);
      mockRefresh({ status: 200, body: JSON.stringify({ access_token: NEW_TOKEN }) });

      const res = await connectedClient.get('/foo/bar');

      expect(res.statusCode).to.equal(401);
      expect(fetchMock.calls('get-other-account')).to.have.lengthOf(0);
      expect(fetchMock.calls('refresh')).to.have.lengthOf(0);
    });

    it("drops a refresh that finishes after reconnect() cleared the token", async () => {
      // reconnect() clears the token but not the refresh token; the refresh
      // must not quietly restore the session the user is reauthorizing
      mockGet(TOKEN, 401);
      mockRefresh(() => {
        connectedClient.configure({ token: null });
        return { status: 200, body: JSON.stringify({ access_token: NEW_TOKEN }) };
      });

      await connectedClient.get('/foo/bar');

      expect(connectedClient.token).to.equal(null);
      expect(connectedClient.connected).to.equal(false);
    });

    it('retries a request whose token another request already refreshed', async () => {
      mockGet(TOKEN, 401);
      mockGet(NEW_TOKEN, 200);
      mockRefresh({ status: 200, body: JSON.stringify({ access_token: NEW_TOKEN }) });
      await connectedClient.get('/foo/bar');

      // A request that was sent with the old token before the refresh
      const res = await connectedClient._request('GET', `${BASE_URI}/foo/bar`, TOKEN, {}, undefined, false);

      expect(res.statusCode).to.equal(200);
      expect(fetchMock.calls('refresh')).to.have.lengthOf(1);
    });

    describe('with another tab sharing the session', () => {
      // What another tab stores after refreshing (and rotating) the tokens
      function storeFromOtherTab (overrides = {}) {
        localStorage.setItem(WIRECLIENT_SETTINGS_KEY, JSON.stringify({
          href: BASE_URI, token: 'other-tab-token', refreshToken: 'r0tated',
          tokenURL: TOKEN_URL, clientId: CLIENT_ID, ...overrides
        }));
      }

      it("uses the tokens it stored, rather than refresh with a refresh token it rotated", async () => {
        storeFromOtherTab();
        mockGet(TOKEN, 401);
        mockGet('other-tab-token', 200);
        mockRefresh({ status: 200, body: JSON.stringify({ access_token: NEW_TOKEN }) });

        const res = await connectedClient.get('/foo/bar');

        expect(res.statusCode).to.equal(200);
        // A rotated-out refresh token is never sent: servers may revoke the session on reuse
        expect(fetchMock.calls('refresh')).to.have.lengthOf(0);
        expect(connectedClient.refreshToken).to.equal('r0tated');
      });

      it("uses the tokens it stored when they rotated while this tab's refresh was rejected", async () => {
        mockGet(TOKEN, 401);
        mockGet('other-tab-token', 200);
        mockRefresh(() => {
          storeFromOtherTab();
          return { status: 400, body: JSON.stringify({ error: 'invalid_grant' }) };
        });

        const res = await connectedClient.get('/foo/bar');

        expect(res.statusCode).to.equal(200);
        expect(errors).to.be.empty;
        // Not overwritten by forgetting this tab's rejected refresh token
        expect(JSON.parse(localStorage.getItem(WIRECLIENT_SETTINGS_KEY)))
          .to.include({ token: 'other-tab-token', refreshToken: 'r0tated' });
      });

      it("ignores tokens stored for another endpoint", async () => {
        storeFromOtherTab({ href: 'https://elsewhere.example/storage' });
        mockGet(TOKEN, 401);
        mockGet(NEW_TOKEN, 200);
        mockRefresh({ status: 200, body: JSON.stringify({ access_token: NEW_TOKEN }) });

        const res = await connectedClient.get('/foo/bar');

        expect(res.statusCode).to.equal(200);
        expect(fetchMock.calls('refresh')).to.have.lengthOf(1);
        expect(connectedClient.token).to.equal(NEW_TOKEN);
      });
    });

    it("doesn't make a new session's request wait for a refresh the old session started", async () => {
      let refreshStarted;
      const oldRefreshStarted = new Promise(resolve => { refreshStarted = resolve; });
      let releaseOldRefresh;
      fetchMock.mock({ name: 'refresh', method: 'POST', url: TOKEN_URL }, (url, opts) => {
        if (new URLSearchParams(opts.body).get('refresh_token') === 'r3fr3sh') {
          refreshStarted();
          return new Promise(resolve => { releaseOldRefresh = resolve; });
        }
        return { status: 200, body: JSON.stringify({ access_token: 'session2-new' }) };
      });
      mockGet(TOKEN, 401);
      mockGet('session2', 401);
      mockGet('session2-new', 200);

      const oldRequest = connectedClient.get('/foo/bar');
      await oldRefreshStarted;
      // Another session takes over while the old one's refresh is in flight
      connectedClient.configure({ token: 'session2', refreshToken: 'r2' });
      const newResponse = await connectedClient.get('/foo/bar');
      releaseOldRefresh({ status: 200, body: JSON.stringify({ access_token: 'stale' }) });
      const oldResponse = await oldRequest;

      expect(newResponse.statusCode).to.equal(200);
      expect(oldResponse.statusCode).to.equal(401);
      expect(connectedClient.token).to.equal('session2-new');
    });

    for (const [source, setUp] of [
      ['a refresh', () => mockRefresh({ status: 200, body: JSON.stringify({ access_token: NEW_TOKEN }) })],
      ['tokens from another tab', () => localStorage.setItem(WIRECLIENT_SETTINGS_KEY, JSON.stringify({
        href: BASE_URI, token: NEW_TOKEN, refreshToken: 'r0tated', tokenURL: TOKEN_URL, clientId: CLIENT_ID
      }))]
    ]) {
      it(`doesn't fire "connected" again for ${source}, since the session continues`, async () => {
        mockGet(TOKEN, 401);
        mockGet(NEW_TOKEN, 200);
        setUp();
        const connected = sinon.spy();
        connectedClient.on('connected', connected);

        const res = await connectedClient.get('/foo/bar');

        expect(res.statusCode).to.equal(200);
        expect(connected.called).to.equal(false);
        // Still stored, as configure() would
        expect(JSON.parse(localStorage.getItem(WIRECLIENT_SETTINGS_KEY))).to.include({ token: NEW_TOKEN });
      });
    }

    it('emits one wire-busy/wire-done pair for a refresh and retry', async () => {
      mockGet(TOKEN, 401);
      mockGet(NEW_TOKEN, 200);
      mockRefresh({ status: 200, body: JSON.stringify({ access_token: NEW_TOKEN }) });
      const busy = sinon.spy();
      const done = sinon.spy();
      rs.on('wire-busy', busy);
      rs.on('wire-done', done);

      await connectedClient.get('/foo/bar');

      expect(busy.callCount).to.equal(1);
      expect(done.callCount).to.equal(1);
      expect(done.getCall(0).args[0]).to.include({ method: 'GET', success: true });
    });

    it('shares a frozen noRefreshSettings, so no caller can change what it clears', () => {
      expect(Object.isFrozen(noRefreshSettings)).to.equal(true);
    });

    for (const status of [403, 429]) {
      it(`does not refresh on a ${status}`, async () => {
        mockGet(TOKEN, status);
        mockRefresh({ status: 200, body: JSON.stringify({ access_token: NEW_TOKEN }) });

        const res = await connectedClient.get('/foo/bar');

        expect(res.statusCode).to.equal(status);
        expect(fetchMock.calls('refresh')).to.have.lengthOf(0);
        expect(connectedClient.token).to.equal(TOKEN);
      });
    }

    it('keeps the session when the token endpoint can not be reached', async () => {
      mockGet(TOKEN, 401);
      mockRefresh({ throws: new TypeError('Failed to fetch') });

      const res = await connectedClient.get('/foo/bar');

      expect(res.statusCode).to.equal(401);
      expect(errors.map(e => e.name)).to.deep.equal(['Unauthorized']);
      // A later 401 can try again
      expect(connectedClient.token).to.equal(TOKEN);
      expect(connectedClient.refreshToken).to.equal('r3fr3sh');
      expect(connectedClient.connected).to.equal(true);
    });

    it('retries only once', async () => {
      mockGet(TOKEN, 401);
      mockGet(NEW_TOKEN, 401);
      mockRefresh({ status: 200, body: JSON.stringify({ access_token: NEW_TOKEN }) });

      const res = await connectedClient.get('/foo/bar');

      expect(res.statusCode).to.equal(401);
      expect(fetchMock.calls('refresh')).to.have.lengthOf(1);
      expect(errors.map(e => e.name)).to.deep.equal(['Unauthorized']);
    });

    it('emits Unauthorized without refreshing when there is no refresh token', async () => {
      connectedClient.configure({ refreshToken: null });
      mockGet(TOKEN, 401);
      mockRefresh(200);

      const res = await connectedClient.get('/foo/bar');

      expect(res.statusCode).to.equal(401);
      expect(fetchMock.calls('refresh')).to.have.lengthOf(0);
      expect(errors.map(e => e.name)).to.deep.equal(['Unauthorized']);
    });
  });

  describe('Sync error', function() {
    it('does not mark WireClient as offline', function(done) {
      connectedClient.online = true;
      rs._emit('error', new SyncError('Houston, we have a problem.'));
      setTimeout(function() {
        expect(connectedClient.online).to.be.true;
        done();
      }, 100);
    });
  });

  describe('XMLHttpRequest (legacy)', function() {
    it('#get sends the request', function(done) {
      const origFetch = globalThis.fetch;
      const origXHR = globalThis.XMLHttpRequest;
      const instances = [];
      class MockXHR {
        constructor() { this._headers = {}; instances.push(this); }
        open(...args) { this._open = args; }
        send(...args) { this._send = args; setTimeout(() => { if (this._onload) { this._onload(); } }, 0); }
        setRequestHeader(k, v) { this._headers[k] = v; }
        getResponseHeader() { return null; }
        set onload(f) { this._onload = f; }
        set onerror(f) { this._onerror = f; }
      }
      // force XHR path
      // eslint-disable-next-line no-global-assign
      globalThis.fetch = undefined;
      // eslint-disable-next-line no-global-assign
      globalThis.XMLHttpRequest = MockXHR;

      connectedClient.get('/foo/bar');
      setTimeout(() => {
        const req = instances.shift();
        try {
          expect(req._send).to.be.an('array');
        } finally {
          // restore globals
          // eslint-disable-next-line no-global-assign
          globalThis.fetch = origFetch;
          // eslint-disable-next-line no-global-assign
          globalThis.XMLHttpRequest = origXHR;
          done();
        }
      }, 0);
    });

    it('#get installs onload and onerror handlers', function(done) {
      const origFetch = globalThis.fetch;
      const origXHR = globalThis.XMLHttpRequest;
      const instances = [];
      class MockXHR {
        constructor() { this._headers = {}; instances.push(this); }
        open(...args) { this._open = args; }
        send(...args) { this._send = args; setTimeout(() => { if (this._onload) { this._onload(); } }, 0); }
        setRequestHeader(k, v) { this._headers[k] = v; }
        getResponseHeader() { return null; }
        set onload(f) { this._onload = f; }
        set onerror(f) { this._onerror = f; }
      }
      // force XHR path
      // eslint-disable-next-line no-global-assign
      globalThis.fetch = undefined;
      // eslint-disable-next-line no-global-assign
      globalThis.XMLHttpRequest = MockXHR;

      connectedClient.get('/foo/bar/');
      setTimeout(() => {
        const req = instances.shift();
        try {
          expect(req._onload).to.be.a('function');
          expect(req._onerror).to.be.a('function');
        } finally {
          // restore globals
          // eslint-disable-next-line no-global-assign
          globalThis.fetch = origFetch;
          // eslint-disable-next-line no-global-assign
          globalThis.XMLHttpRequest = origXHR;
          done();
        }
      }, 0);
    });
  });
});
