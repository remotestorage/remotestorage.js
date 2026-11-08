import 'mocha';
import { expect } from 'chai';
import * as util from '../../build/util.js';
import { expectedPKCECodeChallenge } from '../helpers/expected-code-challenge.mjs';

function stringToArrayBuffer(str) {
  const buf = new ArrayBuffer(str.length * 2);
  const view = new Uint16Array(buf);
  for (let i = 0, c = str.length; i < c; i++) {
    view[i] = str.charCodeAt(i);
  }
  return buf;
}

describe('util', () => {
  describe('path checking', () => {
    it('checks if path is a folder', () => {
      expect(util.isFolder('/')).to.equal(true);
      expect(util.isFolder('/foo/')).to.equal(true);
      expect(util.isFolder('/foo//')).to.equal(true);
      expect(util.isFolder('/foo/b ar/')).to.equal(true);
      expect(util.isFolder('/foo')).to.equal(false);
      expect(util.isFolder('/%2F')).to.equal(false);
      expect(util.isFolder('/foo/%2F')).to.equal(false);
      expect(util.isFolder('/foo/ ')).to.equal(false);
    });

    it('checks if path is a document', () => {
      expect(util.isDocument('/')).to.equal(false);
      expect(util.isDocument('/foo/')).to.equal(false);
      expect(util.isDocument('/foo//')).to.equal(false);
      expect(util.isDocument('/foo/b ar/')).to.equal(false);
      expect(util.isDocument('/foo')).to.equal(true);
      expect(util.isDocument('/%2F')).to.equal(true);
      expect(util.isDocument('/foo/%2F')).to.equal(true);
      expect(util.isDocument('/foo/ ')).to.equal(true);
    });
  });

  describe('path encoding', () => {
    it('encodes quotes in paths', () => {
      expect(util.cleanPath("Capture d'écran")).to.equal('Capture%20d%27%C3%A9cran');
      expect(util.cleanPath('So they said "hey"')).to.equal('So%20they%20said%20%22hey%22');
    });
  });

  describe('binary content detection', () => {
    it('treats C1 control characters as binary', () => {
      expect(util.shouldBeTreatedAsBinary('\u0080', '')).to.equal(true);
      expect(util.shouldBeTreatedAsBinary('\u009F', '')).to.equal(true);
    });

    it('does not treat characters above the C1 range as binary', () => {
      expect(util.shouldBeTreatedAsBinary('\u00A0', '')).to.equal(false);
    });
  });

  describe('equality and cloning', () => {
    it('compares objects deeply', () => {
      const deepClone = util.deepClone;
      const equal = util.equal;
      const obj = { str: 'a', i: 0, b: true, obj: { str: 'a' } };
      const obj2 = deepClone(obj);

      expect(equal(obj, obj2)).to.equal(true);
      obj.nested = obj2;
      expect(equal(obj, obj2)).to.equal(false);

      const buf1 = stringToArrayBuffer('foo');
      const buf2 = stringToArrayBuffer('foo');
      const buf3 = stringToArrayBuffer('bar');

      expect(equal(obj, deepClone(obj))).to.equal(true);
      expect(equal(buf1, buf2)).to.equal(true);
      expect(equal(buf1, buf3)).to.equal(false);

      const arr1 = [ stringToArrayBuffer('foo'), function() { return 1; } ];
      const arr2 = [ stringToArrayBuffer('foo'), function() { return 1; } ];
      const arr3 = [ stringToArrayBuffer('bar'), function() { return 1; } ];
      const arr4 = [ stringToArrayBuffer('foo'), function() { return 0; } ];

      expect(equal(arr1, arr2)).to.equal(true);
      expect(equal(arr1, arr3)).to.equal(false);
      expect(equal(arr1, arr4)).to.equal(false);

      expect(equal(null, null)).to.equal(true);
      expect(equal(undefined, null)).to.equal(false);
      expect(equal(null, {key: "value"})).to.equal(false);
      expect(equal({key: "value"}, null)).to.equal(false);
      expect(equal({key: null}, {key: undefined})).to.equal(false);
      expect(equal({key: null}, {key: null})).to.equal(true);
    });

    it('compares objects that have a hasOwnProperty key', () => {
      const equal = util.equal;
      expect(equal({ hasOwnProperty: 0 }, { hasOwnProperty: 0 })).to.equal(true);
      expect(equal({ hasOwnProperty: 0 }, { hasOwnProperty: 1 })).to.equal(false);
    });

    it('does not treat inherited properties as keys when comparing objects', () => {
      const equal = util.equal;
      const withProto = JSON.parse('{"__proto__": true}');

      expect(equal({ constructor: true }, {})).to.equal(false);
      expect(equal({}, { constructor: true })).to.equal(false);
      expect(equal(withProto, {})).to.equal(false);
      expect(equal({}, withProto)).to.equal(false);
      expect(equal(withProto, JSON.parse('{"__proto__": true}'))).to.equal(true);
    });

    it('sets own properties, also for __proto__', () => {
      const obj = {};
      util.setOwn(obj, '__proto__', true);
      util.setOwn(obj, 'constructor', true);

      expect(Object.keys(obj)).to.deep.equal(['__proto__', 'constructor']);
      expect(Object.getPrototypeOf(obj)).to.equal(Object.prototype);
      expect(util.hasOwn(obj, '__proto__')).to.equal(true);
      expect(util.hasOwn({}, '__proto__')).to.equal(false);
      expect(util.hasOwn({}, 'constructor')).to.equal(false);
    });

    it('clones objects deeply', () => {
      const deepClone = util.deepClone;
      const obj = { str: 'a', i: 0, b: true };
      const cloned = deepClone(obj);

      expect(cloned).to.deep.equal(obj);
      obj.nested = cloned;
      const cloned2 = deepClone(obj);
      expect(cloned2).to.deep.equal(obj);
    });
  });

  describe('path utilities', () => {
    it('generates paths from root', () => {
      const pathsFromRoot = util.pathsFromRoot;
      const p1 = '/';
      const p2 = '/a/b/c/d/e';
      const p3 = '/a/b/c';
      const p4 = '/a/b//';
      const p5 = '//';
      const p6 = '/a/b/c d/e/';
      const p7 = '/foo';

      expect(pathsFromRoot(p1)).to.deep.equal([p1]);
      expect(pathsFromRoot(p2)).to.deep.equal([p2, '/a/b/c/d/', '/a/b/c/', '/a/b/', '/a/', '/']);
      expect(pathsFromRoot(p3)).to.deep.equal([p3, '/a/b/', '/a/', '/']);
      expect(pathsFromRoot(p4)).to.deep.equal([p4, '/a/b/', '/a/', '/']);
      expect(pathsFromRoot(p5)).to.deep.equal([p5, '/']);
      expect(pathsFromRoot(p6)).to.deep.equal([p6, '/a/b/c d/', '/a/b/', '/a/', '/']);
      expect(pathsFromRoot(p7)).to.deep.equal([p7, '/']);
    });
  });

  describe('localStorage utilities', () => {
    let originalLocalStorage;

    // Put the real one back, so later specs can still use it
    beforeEach(() => { originalLocalStorage = global.localStorage; });
    afterEach(() => { global.localStorage = originalLocalStorage; });

    it('detects when localStorage is unavailable', () => {
      const QuotaExceededError = function(message) {
        this.name = 'QuotaExceededError';
        this.message = message;
      };
      QuotaExceededError.prototype = new Error();

      global.localStorage = {
        setItem: function(key, value) {
          throw new QuotaExceededError('DOM exception 22');
        }
      };

      expect(util.localStorageAvailable()).to.equal(false);
    });

    it('retrieves JSON from localStorage', () => {
      global.localStorage = {
        getItem: function() {
          return '{ "foo": "bar" }';
        }
      };

      expect(util.getJSONFromLocalStorage('somekey')).to.deep.equal({ foo: 'bar' });
    });

    it('returns null when key is missing', () => {
      global.localStorage = {
        getItem: function() {
          return null;
        }
      };

      expect(util.getJSONFromLocalStorage('somekey')).to.equal(null);
    });
  });

  describe('isSecureEndpoint', () => {
    it('accepts https, and plain http on localhost only', () => {
      expect(util.isSecureEndpoint('https://storage.example/token')).to.equal(true);
      expect(util.isSecureEndpoint('http://localhost:8000/token')).to.equal(true);
      expect(util.isSecureEndpoint('http://127.0.0.1/token')).to.equal(true);
      expect(util.isSecureEndpoint('http://[::1]:8000/token')).to.equal(true);
      expect(util.isSecureEndpoint('http://storage.example/token')).to.equal(false);
      expect(util.isSecureEndpoint('http://localhost.evil.example/token')).to.equal(false);
    });

    it('rejects anything that is not an absolute http(s) URL', () => {
      expect(util.isSecureEndpoint('/token')).to.equal(false);
      expect(util.isSecureEndpoint('javascript:alert(1)')).to.equal(false);
      expect(util.isSecureEndpoint(undefined)).to.equal(false);
    });
  });

  describe('pkceTokenURL', () => {
    const info = (over) => Object.assign({ href: 'h', storageApi: 'v', authURL: 'a', properties: {} }, over);

    it('returns the token endpoint when S256 is advertised', () => {
      expect(util.pkceTokenURL(info({ authorizationURL: 'https://a', tokenURL: 'https://t', pkceMethods: 'S256' }))).to.equal('https://t');
      expect(util.pkceTokenURL(info({ authorizationURL: 'https://a', tokenURL: 'https://t', pkceMethods: 'plain S256' }))).to.equal('https://t');
    });

    it('accepts the methods as an array too, though the spec says a string', () => {
      expect(util.pkceTokenURL(info({ authorizationURL: 'https://a', tokenURL: 'https://t', pkceMethods: ['plain', 'S256'] }))).to.equal('https://t');
      expect(util.pkceTokenURL(info({ authorizationURL: 'https://a', tokenURL: 'https://t', pkceMethods: ['plain'] }))).to.equal(null);
    });

    it('returns null without S256, a token endpoint or an authorization endpoint', () => {
      expect(util.pkceTokenURL(info({ authorizationURL: 'https://a', tokenURL: 'https://t', pkceMethods: 'plain' }))).to.equal(null);
      expect(util.pkceTokenURL(info({ authorizationURL: 'https://a', tokenURL: 'https://t' }))).to.equal(null);
      expect(util.pkceTokenURL(info({ authorizationURL: 'https://a', pkceMethods: 'S256' }))).to.equal(null);
      expect(util.pkceTokenURL(info({ tokenURL: 'https://t', pkceMethods: 'S256' }))).to.equal(null);
      expect(util.pkceTokenURL(info({}))).to.equal(null);
    });
  });

  describe('generateCodeVerifier', () => {
    // The unreserved characters allowed in a PKCE code verifier (RFC 7636 §4.1)
    const UNRESERVED = /^[A-Za-z0-9\-._~]+$/;

    it('defaults to a 128-character verifier from the unreserved set', async () => {
      const { codeVerifier } = await util.generateCodeVerifier();
      expect(codeVerifier).to.have.lengthOf(128);
      expect(codeVerifier).to.match(UNRESERVED);
    });

    it('honors the requested verifier length at both ends of the range', async () => {
      expect((await util.generateCodeVerifier(43)).codeVerifier).to.have.lengthOf(43);
      expect((await util.generateCodeVerifier(128)).codeVerifier).to.have.lengthOf(128);
    });

    it('derives the challenge as the url-safe SHA-256 of the verifier', async () => {
      const { codeVerifier, codeChallenge } = await util.generateCodeVerifier();
      expect(codeChallenge).to.equal(await expectedPKCECodeChallenge(codeVerifier));
    });

    it('url-encodes the challenge without padding', async () => {
      const { codeChallenge } = await util.generateCodeVerifier();
      expect(codeChallenge).not.to.match(/[+/=]/);
    });

    it('returns a state separate from the verifier', async () => {
      const { codeVerifier, state } = await util.generateCodeVerifier();
      expect(state).to.be.a('string').with.length.above(0);
      expect(state).to.match(UNRESERVED);
      expect(state).not.to.equal(codeVerifier);
    });

    it('generates a fresh verifier, challenge and state each call', async () => {
      const a = await util.generateCodeVerifier();
      const b = await util.generateCodeVerifier();
      expect(a.codeVerifier).not.to.equal(b.codeVerifier);
      expect(a.codeChallenge).not.to.equal(b.codeChallenge);
      expect(a.state).not.to.equal(b.state);
    });
  });
});
