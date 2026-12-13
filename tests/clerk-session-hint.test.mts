/**
 * The header shows a working Sign In button before Clerk loads unless a Clerk
 * cookie says this browser may already hold a session (#12481). A false
 * positive only keeps the old skeleton; a false negative flashes Sign In before
 * the avatar, so the hint errs toward "may be signed in".
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { hasClerkSessionCookie } from '../src/services/clerk-session-hint.ts';

describe('hasClerkSessionCookie', () => {
  it('is false for a first-time visitor with no Clerk cookies', () => {
    assert.equal(hasClerkSessionCookie(''), false);
    assert.equal(hasClerkSessionCookie('foo=bar; cf-ipcountry=US'), false);
  });

  it('is false for a browser Clerk marked signed out', () => {
    assert.equal(hasClerkSessionCookie('__client_uat=0'), false);
    assert.equal(hasClerkSessionCookie('a=1; __client_uat_Az-SfkGd=0; b=2'), false);
  });

  it('is true when the client UAT records a sign-in, suffixed or not', () => {
    assert.equal(hasClerkSessionCookie('__client_uat=1765670400'), true);
    assert.equal(hasClerkSessionCookie('a=1; __client_uat_Az-SfkGd=1765670400'), true);
  });

  it('is true for any session token, even an expired one', () => {
    assert.equal(hasClerkSessionCookie('__session=header.payload.sig'), true);
    assert.equal(hasClerkSessionCookie('x=y; __session_Az-SfkGd=header.payload.sig'), true);
  });

  it('ignores empty session cookies and look-alike names', () => {
    assert.equal(hasClerkSessionCookie('__session='), false);
    assert.equal(hasClerkSessionCookie('my__session=abc; x__client_uat=123'), false);
    assert.equal(hasClerkSessionCookie('__client_uat=not-a-number'), false);
  });

  it('is false for a non-string cookie value', () => {
    assert.equal(hasClerkSessionCookie(undefined as unknown as string), false);
  });
});
