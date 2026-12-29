import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import type { Request, Response, NextFunction } from 'express';
import {
  OAuth2Provider,
  OAuthError,
  TokenStore,
  AuthorizationCodeStore,
  createAuthMiddleware,
  parseBearerToken,
  handleOAuthError,
  createToken,
  verifyToken,
  generateCodeChallenge,
  generateId,
  getSigningSecret,
} from '../src/auth';
import type { TokenPayload, AccessToken, RefreshToken, AuthorizationCode } from '../src/auth';

describe('Auth Crypto', () => {
  it('generates unique ids', () => {
    const a = generateId();
    const b = generateId();
    assert.notStrictEqual(a, b);
    assert.strictEqual(a.length > 0, true);
  });

  it('creates and verifies tokens', () => {
    const payload: TokenPayload = {
      sub: 'user-1',
      clientId: 'client-1',
      scope: 'default',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
      jti: generateId(),
      type: 'access',
    };
    const token = createToken(payload);
    const verified = verifyToken(token);
    assert.ok(verified);
    assert.strictEqual(verified!.sub, 'user-1');
    assert.strictEqual(verified!.clientId, 'client-1');
    assert.strictEqual(verified!.type, 'access');
  });

  it('rejects tampered tokens', () => {
    const payload: TokenPayload = {
      sub: 'user-1',
      clientId: 'client-1',
      scope: 'default',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
      jti: generateId(),
      type: 'access',
    };
    const token = createToken(payload);
    const tampered = token.slice(0, -4) + 'XXXX';
    assert.strictEqual(verifyToken(tampered), null);
  });

  it('rejects expired tokens', () => {
    const payload: TokenPayload = {
      sub: 'user-1',
      clientId: 'client-1',
      scope: 'default',
      iat: Math.floor(Date.now() / 1000) - 7200,
      exp: Math.floor(Date.now() / 1000) - 3600,
      jti: generateId(),
      type: 'access',
    };
    const token = createToken(payload);
    assert.strictEqual(verifyToken(token), null);
  });

  it('verifies tokens with custom secret', () => {
    const payload: TokenPayload = {
      sub: 'user-1',
      clientId: 'client-1',
      scope: 'default',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
      jti: generateId(),
      type: 'access',
    };
    const token = createToken(payload, 'custom-secret');
    assert.ok(verifyToken(token, 'custom-secret'));
    assert.strictEqual(verifyToken(token, 'wrong-secret'), null);
  });

  it('generates deterministic code challenges', () => {
    const v = generateId();
    assert.strictEqual(generateCodeChallenge(v), generateCodeChallenge(v));
    assert.notStrictEqual(generateCodeChallenge(v), generateCodeChallenge(v + 'x'));
  });

  it('computes S256 challenge per RFC 7636', () => {
    assert.strictEqual(
      generateCodeChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'),
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
    );
  });

  it('reads secret from env or fallback', () => {
    const original = process.env.VHS_IRC_AUTH_SECRET;
    delete process.env.VHS_IRC_AUTH_SECRET;
    assert.ok(getSigningSecret().includes('vhs-irc-dev-secret'));
    process.env.VHS_IRC_AUTH_SECRET = 'test-secret';
    assert.strictEqual(getSigningSecret(), 'test-secret');
    if (original !== undefined) {
      process.env.VHS_IRC_AUTH_SECRET = original;
    } else {
      delete process.env.VHS_IRC_AUTH_SECRET;
    }
  });
});

describe('OAuth2Provider', () => {
  let provider: OAuth2Provider;

  beforeEach(() => {
    provider = new OAuth2Provider({
      accessTokenTtlSeconds: 60,
      refreshTokenTtlSeconds: 120,
      authCodeTtlSeconds: 30,
    });

    provider.setCredentialVerifier({
      async verify(username: string, password: string) {
        if (username === 'alice' && password === 'secret') {
          return { userId: '42', nick: 'alice' };
        }
        return null;
      },
    });

    provider.registerClient({
      clientId: 'web',
      name: 'Web Client',
      redirectUris: ['http://localhost:3000/callback'],
      allowedGrants: ['authorization_code', 'refresh_token', 'password'],
      clientSecret: 'web-secret',
    });
  });

  describe('client registration', () => {
    it('returns registered client', () => {
      const client = provider.getClient('web');
      assert.ok(client);
      assert.strictEqual(client!.name, 'Web Client');
    });

    it('returns undefined for unknown client', () => {
      assert.strictEqual(provider.getClient('nope'), undefined);
    });
  });

  describe('password grant', () => {
    it('issues tokens for valid credentials', async () => {
      const response = await provider.token({
        grant_type: 'password',
        client_id: 'web',
        client_secret: 'web-secret',
        username: 'alice',
        password: 'secret',
      });

      assert.ok(response.access_token);
      assert.strictEqual(response.token_type, 'Bearer');
      assert.strictEqual(response.expires_in, 60);
      assert.ok(response.refresh_token);
      assert.strictEqual(response.scope, 'default');
    });

    it('rejects invalid credentials', async () => {
      await assert.rejects(
        provider.token({
          grant_type: 'password',
          client_id: 'web',
          client_secret: 'web-secret',
          username: 'alice',
          password: 'wrong',
        }),
        (err: Error) => err instanceof OAuthError && err.code === 'invalid_grant'
      );
    });

    it('rejects missing verifier', async () => {
      const p = new OAuth2Provider();
      p.registerClient({
        clientId: 'web',
        name: 'Web Client',
        redirectUris: ['http://localhost:3000/callback'],
        allowedGrants: ['password'],
      });

      await assert.rejects(
        p.token({
          grant_type: 'password',
          client_id: 'web',
          username: 'alice',
          password: 'secret',
        }),
        (err: Error) => err instanceof OAuthError && err.code === 'unsupported_grant_type'
      );
    });
  });

  describe('authorization code grant with PKCE', () => {
    it('exchanges code for tokens', async () => {
      const verifier = generateId();
      const challenge = generateCodeChallenge(verifier);

      const authorizeResult = provider.authorize(
        {
          response_type: 'code',
          client_id: 'web',
          redirect_uri: 'http://localhost:3000/callback',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state: 'xyz',
        },
        '42'
      );

      assert.strictEqual(authorizeResult.redirectUri, 'http://localhost:3000/callback');
      assert.strictEqual(authorizeResult.state, 'xyz');
      assert.ok(authorizeResult.code);

      const response = await provider.token({
        grant_type: 'authorization_code',
        client_id: 'web',
        client_secret: 'web-secret',
        code: authorizeResult.code,
        redirect_uri: 'http://localhost:3000/callback',
        code_verifier: verifier,
      });

      assert.ok(response.access_token);
      assert.ok(response.refresh_token);
    });

    it('rejects reused codes', async () => {
      const authorizeResult = provider.authorize(
        {
          response_type: 'code',
          client_id: 'web',
          redirect_uri: 'http://localhost:3000/callback',
        },
        '42'
      );

      await provider.token({
        grant_type: 'authorization_code',
        client_id: 'web',
        client_secret: 'web-secret',
        code: authorizeResult.code,
        redirect_uri: 'http://localhost:3000/callback',
      });

      await assert.rejects(
        provider.token({
          grant_type: 'authorization_code',
          client_id: 'web',
          client_secret: 'web-secret',
          code: authorizeResult.code,
          redirect_uri: 'http://localhost:3000/callback',
        }),
        (err: Error) => err instanceof OAuthError && err.code === 'invalid_grant'
      );
    });

    it('rejects mismatched PKCE verifier', async () => {
      const challenge = generateCodeChallenge(generateId());

      const authorizeResult = provider.authorize(
        {
          response_type: 'code',
          client_id: 'web',
          redirect_uri: 'http://localhost:3000/callback',
          code_challenge: challenge,
          code_challenge_method: 'S256',
        },
        '42'
      );

      await assert.rejects(
        provider.token({
          grant_type: 'authorization_code',
          client_id: 'web',
          client_secret: 'web-secret',
          code: authorizeResult.code,
          redirect_uri: 'http://localhost:3000/callback',
          code_verifier: generateId(),
        }),
        (err: Error) => err instanceof OAuthError && err.code === 'invalid_grant'
      );
    });

    it('rejects unknown clients at authorize', () => {
      assert.throws(
        () =>
          provider.authorize(
            {
              response_type: 'code',
              client_id: 'unknown',
              redirect_uri: 'http://localhost:3000/callback',
            },
            '42'
          ),
        (err: Error) => err instanceof OAuthError && err.code === 'invalid_client'
      );
    });

    it('rejects unsupported response types', () => {
      assert.throws(
        () =>
          provider.authorize(
            {
              response_type: 'token',
              client_id: 'web',
              redirect_uri: 'http://localhost:3000/callback',
            },
            '42'
          ),
        (err: Error) => err instanceof OAuthError && err.code === 'unsupported_response_type'
      );
    });

    it('rejects mismatched redirect_uri', () => {
      assert.throws(
        () =>
          provider.authorize(
            {
              response_type: 'code',
              client_id: 'web',
              redirect_uri: 'http://evil.com/callback',
            },
            '42'
          ),
        (err: Error) => err instanceof OAuthError && err.code === 'invalid_request'
      );
    });

    it('rejects non-S256 or omitted PKCE method so PKCE cannot be silently skipped', () => {
      const challenge = generateCodeChallenge(generateId());

      assert.throws(
        () =>
          provider.authorize(
            {
              response_type: 'code',
              client_id: 'web',
              redirect_uri: 'http://localhost:3000/callback',
              code_challenge: challenge,
            },
            '42'
          ),
        (err: Error) => err instanceof OAuthError && err.code === 'invalid_request'
      );

      assert.throws(
        () =>
          provider.authorize(
            {
              response_type: 'code',
              client_id: 'web',
              redirect_uri: 'http://localhost:3000/callback',
              code_challenge: challenge,
              code_challenge_method: 'plain',
            },
            '42'
          ),
        (err: Error) => err instanceof OAuthError && err.code === 'invalid_request'
      );

      assert.throws(
        () =>
          provider.authorize(
            {
              response_type: 'code',
              client_id: 'web',
              redirect_uri: 'http://localhost:3000/callback',
              code_challenge_method: 'S256',
            },
            '42'
          ),
        (err: Error) => err instanceof OAuthError && err.code === 'invalid_request'
      );
    });

    it('enforces allowedGrants on clients', async () => {
      provider.registerClient({
        clientId: 'code-only',
        name: 'Code Only',
        redirectUris: ['http://localhost:3000/callback'],
        allowedGrants: ['authorization_code'],
      });

      await assert.rejects(
        provider.token({
          grant_type: 'password',
          client_id: 'code-only',
          username: 'alice',
          password: 'secret',
        }),
        (err: Error) => err instanceof OAuthError && err.code === 'unauthorized_client'
      );

      provider.registerClient({
        clientId: 'pw-only',
        name: 'Password Only',
        redirectUris: ['http://localhost:3000/callback'],
        allowedGrants: ['password'],
      });

      const pair = await provider.token({
        grant_type: 'password',
        client_id: 'pw-only',
        username: 'alice',
        password: 'secret',
      });

      await assert.rejects(
        provider.token({
          grant_type: 'refresh_token',
          client_id: 'pw-only',
          refresh_token: pair.refresh_token,
        }),
        (err: Error) => err instanceof OAuthError && err.code === 'unauthorized_client'
      );
      assert.strictEqual(provider.introspect(pair.refresh_token!).active, true);
    });

    it('rejects refresh token scope escalation without revoking token', async () => {
      const first = await provider.token({
        grant_type: 'password',
        client_id: 'web',
        client_secret: 'web-secret',
        username: 'alice',
        password: 'secret',
        scope: 'read write',
      });

      await assert.rejects(
        provider.token({
          grant_type: 'refresh_token',
          client_id: 'web',
          client_secret: 'web-secret',
          refresh_token: first.refresh_token,
          scope: 'admin',
        }),
        (err: Error) => err instanceof OAuthError && err.code === 'invalid_scope'
      );

      const narrowed = await provider.token({
        grant_type: 'refresh_token',
        client_id: 'web',
        client_secret: 'web-secret',
        refresh_token: first.refresh_token,
        scope: 'read',
      });
      assert.strictEqual(narrowed.scope, 'read');
    });
  });

  describe('refresh token grant', () => {
    it('issues new access token from refresh token', async () => {
      const first = await provider.token({
        grant_type: 'password',
        client_id: 'web',
        client_secret: 'web-secret',
        username: 'alice',
        password: 'secret',
      });

      const refreshed = await provider.token({
        grant_type: 'refresh_token',
        client_id: 'web',
        client_secret: 'web-secret',
        refresh_token: first.refresh_token,
      });

      assert.ok(refreshed.access_token);
      assert.notStrictEqual(refreshed.access_token, first.access_token);
    });

    it('rejects invalid refresh tokens', async () => {
      await assert.rejects(
        provider.token({
          grant_type: 'refresh_token',
          client_id: 'web',
          client_secret: 'web-secret',
          refresh_token: 'not-a-token',
        }),
        (err: Error) => err instanceof OAuthError && err.code === 'invalid_grant'
      );
    });

    it('rejects refresh token from different client', async () => {
      provider.registerClient({
        clientId: 'other',
        name: 'Other Client',
        redirectUris: ['http://localhost:3000/callback'],
        allowedGrants: ['password'],
        clientSecret: 'other-secret',
      });

      const first = await provider.token({
        grant_type: 'password',
        client_id: 'web',
        client_secret: 'web-secret',
        username: 'alice',
        password: 'secret',
      });

      await assert.rejects(
        provider.token({
          grant_type: 'refresh_token',
          client_id: 'other',
          client_secret: 'other-secret',
          refresh_token: first.refresh_token,
        }),
        (err: Error) => err instanceof OAuthError && err.code === 'invalid_grant'
      );
    });
  });

  describe('revocation and introspection', () => {
    it('revokes access tokens', async () => {
      const response = await provider.token({
        grant_type: 'password',
        client_id: 'web',
        client_secret: 'web-secret',
        username: 'alice',
        password: 'secret',
      });

      let info = provider.introspect(response.access_token);
      assert.strictEqual(info.active, true);

      provider.revoke(response.access_token);
      info = provider.introspect(response.access_token);
      assert.strictEqual(info.active, false);
    });

    it('revokes refresh tokens', async () => {
      const response = await provider.token({
        grant_type: 'password',
        client_id: 'web',
        client_secret: 'web-secret',
        username: 'alice',
        password: 'secret',
      });

      provider.revoke(response.refresh_token!);

      await assert.rejects(
        provider.token({
          grant_type: 'refresh_token',
          client_id: 'web',
          client_secret: 'web-secret',
          refresh_token: response.refresh_token,
        }),
        (err: Error) => err instanceof OAuthError && err.code === 'invalid_grant'
      );
    });

    it('returns inactive for malformed tokens', () => {
      const info = provider.introspect('nope');
      assert.strictEqual(info.active, false);
    });
  });

  describe('lookupAccessToken', () => {
    it('returns stored token metadata', async () => {
      const response = await provider.token({
        grant_type: 'password',
        client_id: 'web',
        client_secret: 'web-secret',
        username: 'alice',
        password: 'secret',
      });

      const record = provider.lookupAccessToken(response.access_token);
      assert.ok(record);
      assert.strictEqual(record!.userId, '42');
      assert.strictEqual(record!.clientId, 'web');

      provider.revoke(response.access_token);
      assert.strictEqual(provider.lookupAccessToken(response.access_token), undefined);
    });
  });
});

describe('OAuth Error', () => {
  it('exposes code and status', () => {
    const err = new OAuthError('invalid_request', 'Bad request', 400);
    assert.strictEqual(err.code, 'invalid_request');
    assert.strictEqual(err.statusCode, 400);
    assert.strictEqual(err.message, 'Bad request');
  });
});

describe('Session and code expiry boundaries', () => {
  function accessRecord(overrides: Partial<AccessToken> = {}): AccessToken {
    return {
      token: 'access-1',
      type: 'access_token',
      clientId: 'web',
      userId: '42',
      scope: 'default',
      expiresAt: 10_000,
      revoked: false,
      ...overrides,
    };
  }

  function refreshRecord(overrides: Partial<RefreshToken> = {}): RefreshToken {
    return {
      token: 'refresh-1',
      type: 'refresh_token',
      clientId: 'web',
      userId: '42',
      scope: 'default',
      expiresAt: 10_000,
      revoked: false,
      ...overrides,
    };
  }

  function codeRecord(overrides: Partial<AuthorizationCode> = {}): AuthorizationCode {
    return {
      code: 'code-1',
      clientId: 'web',
      redirectUri: 'http://localhost:3000/callback',
      userId: '42',
      scope: 'default',
      expiresAt: 10_000,
      used: false,
      ...overrides,
    };
  }

  function mockResponse() {
    const state: { statusCode: number; body?: unknown; ended: boolean } = { statusCode: 200, ended: false };
    const res = {
      status(code: number) {
        state.statusCode = code;
        return res;
      },
      json(payload: unknown) {
        state.body = payload;
        state.ended = true;
        return res;
      },
    } as unknown as Response;
    return { res, state };
  }

  it('rejects access and refresh tokens at their exact expiry instant', (t) => {
    const store = new TokenStore();
    let now = 49_999;
    t.mock.method(Date, 'now', () => now);

    store.saveAccess(accessRecord({ expiresAt: 50_000 }));
    store.saveRefresh(refreshRecord({ expiresAt: 50_000 }));

    assert.ok(store.findAccess('access-1'));
    assert.ok(store.findRefresh('refresh-1'));

    now = 50_000;
    assert.strictEqual(store.findAccess('access-1'), undefined);
    assert.strictEqual(store.findRefresh('refresh-1'), undefined);
  });

  it('rejects authorization codes at their exact expiry instant', (t) => {
    const store = new AuthorizationCodeStore();
    let now = 29_999;
    t.mock.method(Date, 'now', () => now);

    store.save(codeRecord({ code: 'early', expiresAt: 30_000 }));
    store.save(codeRecord({ code: 'boundary', expiresAt: 30_000 }));

    assert.ok(store.findAndConsume('early'));
    assert.strictEqual(store.findAndConsume('early'), undefined);

    now = 30_000;
    assert.strictEqual(store.findAndConsume('boundary'), undefined);
  });

  it('keeps lookupAccessToken, middleware, and introspection consistent at expiry', async (t) => {
    const provider = new OAuth2Provider({ accessTokenTtlSeconds: 60, refreshTokenTtlSeconds: 120 });
    provider.setCredentialVerifier({
      async verify() {
        return { userId: '42', nick: 'alice' };
      },
    });
    provider.registerClient({
      clientId: 'web',
      name: 'Web',
      redirectUris: ['http://localhost:3000/callback'],
      allowedGrants: ['password'],
    });

    const base = 1_700_000_000_000;
    let now = base;
    t.mock.method(Date, 'now', () => now);

    const pair = await provider.token({
      grant_type: 'password',
      client_id: 'web',
      username: 'alice',
      password: 'secret',
    });
    const middleware = createAuthMiddleware(provider);

    now = base + 60_000 - 1;
    assert.strictEqual(provider.introspect(pair.access_token).active, true);
    assert.ok(provider.lookupAccessToken(pair.access_token));

    {
      const { res, state } = mockResponse();
      const req = { headers: { authorization: `Bearer ${pair.access_token}` } } as unknown as Request;
      let nextCalled = false;
      await middleware(req, res, (() => { nextCalled = true; }) as NextFunction);
      assert.strictEqual(nextCalled, true);
      assert.strictEqual(req.auth?.userId, '42');
      assert.strictEqual(state.ended, false);
    }

    now = base + 60_000;
    assert.strictEqual(provider.introspect(pair.access_token).active, false);
    assert.strictEqual(provider.lookupAccessToken(pair.access_token), undefined);

    {
      const { res, state } = mockResponse();
      const req = { headers: { authorization: `Bearer ${pair.access_token}` } } as unknown as Request;
      let nextCalled = false;
      await middleware(req, res, (() => { nextCalled = true; }) as NextFunction);
      assert.strictEqual(nextCalled, false);
      assert.strictEqual(req.auth, undefined);
      assert.strictEqual(state.statusCode, 401);
    }
  });

  it('rejects authorization code exchange at the exact code expiry', async (t) => {
    const provider = new OAuth2Provider({ authCodeTtlSeconds: 30 });
    provider.registerClient({
      clientId: 'web',
      name: 'Web',
      redirectUris: ['http://localhost:3000/callback'],
      allowedGrants: ['authorization_code'],
    });

    const base = 1_700_000_000_000;
    let now = base;
    t.mock.method(Date, 'now', () => now);

    const auth = provider.authorize(
      {
        response_type: 'code',
        client_id: 'web',
        redirect_uri: 'http://localhost:3000/callback',
      },
      '42'
    );

    now = base + 30_000;
    await assert.rejects(
      provider.token({
        grant_type: 'authorization_code',
        client_id: 'web',
        code: auth.code,
        redirect_uri: 'http://localhost:3000/callback',
      }),
      (err: Error) => err instanceof OAuthError && err.code === 'invalid_grant'
    );
  });

  it('prunes expired and revoked entries so stores do not grow unboundedly', (t) => {
    const tokenStore = new TokenStore();
    const codeStore = new AuthorizationCodeStore();
    let now = 1_000;
    t.mock.method(Date, 'now', () => now);

    for (let i = 0; i < 25; i++) {
      tokenStore.saveAccess(accessRecord({ token: `at-${i}`, expiresAt: 2_000 }));
      tokenStore.saveRefresh(refreshRecord({ token: `rt-${i}`, expiresAt: 2_000 }));
      codeStore.save(codeRecord({ code: `c-${i}`, expiresAt: 2_000 }));
    }

    tokenStore.saveAccess(accessRecord({ token: 'revoked-at', expiresAt: 100_000 }));
    tokenStore.revokeAccess('revoked-at');

    now = 2_000;
    tokenStore.saveAccess(accessRecord({ token: 'fresh-at', expiresAt: 100_000 }));
    tokenStore.saveRefresh(refreshRecord({ token: 'fresh-rt', expiresAt: 100_000 }));
    codeStore.save(codeRecord({ code: 'fresh-code', expiresAt: 100_000 }));

    const accessMap = (tokenStore as unknown as { accessTokens: Map<string, AccessToken> }).accessTokens;
    const refreshMap = (tokenStore as unknown as { refreshTokens: Map<string, RefreshToken> }).refreshTokens;
    const codeMap = (codeStore as unknown as { codes: Map<string, AuthorizationCode> }).codes;

    assert.strictEqual(accessMap.size, 1);
    assert.strictEqual(refreshMap.size, 1);
    assert.strictEqual(codeMap.size, 1);
    assert.ok(tokenStore.findAccess('fresh-at'));
    assert.ok(tokenStore.findRefresh('fresh-rt'));
    assert.ok(codeStore.findAndConsume('fresh-code'));
  });

  it('deletes expired entries encountered during lookup without affecting other users', (t) => {
    const store = new TokenStore();
    let now = 1_000;
    t.mock.method(Date, 'now', () => now);

    store.saveAccess(accessRecord({ token: 'expired-a', userId: 'u1', expiresAt: 1_500 }));
    store.saveAccess(accessRecord({ token: 'active-b', userId: 'u2', expiresAt: 10_000 }));
    store.saveRefresh(refreshRecord({ token: 'expired-rt-a', userId: 'u1', expiresAt: 1_500 }));

    now = 1_500;
    assert.strictEqual(store.findAccess('expired-a'), undefined);
    assert.strictEqual(store.findRefresh('expired-rt-a'), undefined);

    store.revokeAllForUser('u2');
    assert.strictEqual(store.findAccess('active-b'), undefined);

    const accessMap = (store as unknown as { accessTokens: Map<string, AccessToken> }).accessTokens;
    const refreshMap = (store as unknown as { refreshTokens: Map<string, RefreshToken> }).refreshTokens;
    assert.strictEqual(accessMap.has('expired-a'), false);
    assert.strictEqual(refreshMap.has('expired-rt-a'), false);
  });
});

describe('Auth middleware hardening', () => {
  function makeRes(headersSent = false) {
    const state: { statusCode: number; body?: unknown; statusCalled: boolean } = {
      statusCode: 200,
      statusCalled: false,
    };
    const res = {
      headersSent,
      status(code: number) {
        if (headersSent) {
          throw new Error('ERR_HTTP_HEADERS_SENT: Cannot set headers after they are sent');
        }
        state.statusCode = code;
        state.statusCalled = true;
        return res;
      },
      json(payload: unknown) {
        state.body = payload;
        return res;
      },
    } as unknown as Response;
    return { res, state };
  }

  it('extracts Bearer tokens with RFC 7235 spacing and rejects empty credentials', () => {
    assert.strictEqual(parseBearerToken({ authorization: 'Bearer abc.def' }), 'abc.def');
    assert.strictEqual(parseBearerToken({ authorization: 'bearer xyz' }), 'xyz');
    assert.strictEqual(parseBearerToken({ authorization: 'Bearer    multi-space' }), 'multi-space');
    assert.strictEqual(parseBearerToken({ authorization: '  Bearer padded  ' }), 'padded');

    assert.strictEqual(parseBearerToken({ authorization: 'Bearer ' }), undefined);
    assert.strictEqual(parseBearerToken({ authorization: 'Bearer   ' }), undefined);
    assert.strictEqual(parseBearerToken({ authorization: 'Bearer' }), undefined);
    assert.strictEqual(parseBearerToken({ authorization: 'Bearer a b' }), undefined);
    assert.strictEqual(parseBearerToken({ authorization: 'Basic abc' }), undefined);
    assert.strictEqual(parseBearerToken({}), undefined);
    assert.strictEqual(
      parseBearerToken({ authorization: ['Bearer a', 'Bearer b'] as unknown as string }),
      undefined
    );
  });

  it('authenticates valid multi-space Bearer headers through middleware', async () => {
    const provider = new OAuth2Provider({ accessTokenTtlSeconds: 60 });
    provider.setCredentialVerifier({
      async verify() {
        return { userId: '99', nick: 'bob' };
      },
    });
    provider.registerClient({
      clientId: 'web',
      name: 'Web',
      redirectUris: ['http://localhost:3000/callback'],
      allowedGrants: ['password'],
    });

    const pair = await provider.token({
      grant_type: 'password',
      client_id: 'web',
      username: 'bob',
      password: 'pw',
    });

    const middleware = createAuthMiddleware(provider);
    const req = { headers: { authorization: `Bearer   ${pair.access_token}` }, url: '/' } as unknown as Request;
    const { res } = makeRes();
    let nextArgs: unknown[] | undefined;
    await middleware(req, res, ((...args: unknown[]) => { nextArgs = args; }) as NextFunction);

    assert.deepStrictEqual(nextArgs, []);
    assert.strictEqual(req.auth?.userId, '99');
  });

  it('routes token lookup failures to next(err) instead of rejecting the middleware promise', async () => {
    const failure = new Error('token store read failure');
    const failingProvider = {
      lookupAccessToken() {
        throw failure;
      },
    } as unknown as OAuth2Provider;

    const middleware = createAuthMiddleware(failingProvider);
    const req = { headers: { authorization: 'Bearer some-token' }, url: '/' } as unknown as Request;
    const { res, state } = makeRes();
    let nextError: unknown;

    await assert.doesNotReject(async () => {
      await middleware(req, res, ((err?: unknown) => { nextError = err; }) as NextFunction);
    });

    assert.strictEqual(nextError, failure);
    assert.strictEqual(req.auth, undefined);
    assert.strictEqual(state.statusCalled, false);
  });

  it('delegates handleOAuthError to next(err) when headers were already sent', () => {
    const err = new Error('stream failed midway');
    const { res, state } = makeRes(true);
    let nextError: unknown;

    handleOAuthError(err, {} as Request, res, ((e?: unknown) => { nextError = e; }) as NextFunction);

    assert.strictEqual(nextError, err);
    assert.strictEqual(state.statusCalled, false);
    assert.strictEqual(state.body, undefined);
  });

  it('does not leak internal exception details in 500 responses', () => {
    const secretDetail = 'INTERNAL_SQL_SECRET_DETAIL_9f31';
    const { res, state } = makeRes();

    handleOAuthError(new Error(`database constraint failed: ${secretDetail}`), {} as Request, res, (() => {}) as NextFunction);

    assert.strictEqual(state.statusCode, 500);
    const body = state.body as { error: string; error_description: string };
    assert.strictEqual(body.error, 'server_error');
    assert.strictEqual(body.error_description, 'Internal server error');
    assert.ok(!JSON.stringify(body).includes(secretDetail));
  });

  it('still returns OAuthError codes, descriptions, and status codes', () => {
    const { res, state } = makeRes();
    handleOAuthError(
      new OAuthError('invalid_grant', 'Invalid or expired token', 400),
      {} as Request,
      res,
      (() => {}) as NextFunction
    );

    assert.strictEqual(state.statusCode, 400);
    assert.deepStrictEqual(state.body, {
      error: 'invalid_grant',
      error_description: 'Invalid or expired token',
    });
  });
});
