import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ADMIN_COOKIE,
  adminCookieValue,
  adminLogin,
  isAdminRequest,
  localAdminAllowed,
  usableAdminToken
} from './admin-access.js';

const TOKEN = 'a'.repeat(32);
const local = { host: 'localhost:3000' };

test('direct loopback request is admin', () => {
  assert.equal(isAdminRequest({ ip: '127.0.0.1', headers: local }), true);
  assert.equal(isAdminRequest({ ip: '::1', headers: { host: '[::1]:3000' } }), true);
  assert.equal(isAdminRequest({ ip: '::ffff:127.0.0.1', headers: { host: '127.0.0.1:3000' } }), true);
});

test('loopback IP with a public Host is not admin', () => {
  assert.equal(isAdminRequest({ ip: '127.0.0.1', headers: { host: 'yousaid.example.com' } }), false);
  assert.equal(isAdminRequest({ ip: '127.0.0.1', headers: {} }), false);
});

test('loopback behind a proxy is not admin', () => {
  for (const extra of [
    { 'x-forwarded-for': '203.0.113.7' },
    { 'x-forwarded-proto': 'https' },
    { forwarded: 'for=203.0.113.7' },
    { 'x-real-ip': '203.0.113.7' },
    { via: '1.1 caddy' },
    { 'true-client-ip': '203.0.113.7' },
    { 'cf-connecting-ip': '203.0.113.7' },
    { 'cf-ray': 'abc' }
  ]) {
    assert.equal(isAdminRequest({ ip: '127.0.0.1', headers: { ...local, ...extra } }), false, JSON.stringify(extra));
  }
});

test('remote request is never admin without a token', () => {
  assert.equal(isAdminRequest({ ip: '203.0.113.7', headers: { host: 'localhost:3000' } }), false);
  assert.equal(
    isAdminRequest({ ip: '203.0.113.7', headers: { authorization: `Bearer ${TOKEN}` }, adminToken: undefined }),
    false
  );
});

test('remote request with the right token is admin', () => {
  const ip = '203.0.113.7';
  assert.equal(isAdminRequest({ ip, headers: { authorization: `Bearer ${TOKEN}` }, adminToken: TOKEN }), true);
  assert.equal(isAdminRequest({ ip, headers: { 'x-admin-token': TOKEN }, adminToken: TOKEN }), true);
  assert.equal(
    isAdminRequest({ ip, headers: { cookie: `x=1; ${ADMIN_COOKIE}=${adminCookieValue(TOKEN)}` }, adminToken: TOKEN }),
    true
  );
});

test('remote request with a wrong or missing token is not admin', () => {
  const ip = '203.0.113.7';
  assert.equal(isAdminRequest({ ip, headers: { authorization: `Bearer ${'b'.repeat(32)}` }, adminToken: TOKEN }), false);
  assert.equal(isAdminRequest({ ip, headers: { authorization: 'Bearer' }, adminToken: TOKEN }), false);
  assert.equal(isAdminRequest({ ip, headers: { cookie: `${ADMIN_COOKIE}=${TOKEN}` }, adminToken: TOKEN }), false);
  assert.equal(isAdminRequest({ ip, headers: {}, adminToken: TOKEN }), false);
});

test('a token that is too short is ignored', () => {
  assert.equal(usableAdminToken('short'), null);
  assert.equal(usableAdminToken('  '), null);
  assert.equal(usableAdminToken(undefined), null);
  assert.equal(usableAdminToken(TOKEN), TOKEN);
  assert.equal(isAdminRequest({ ip: '203.0.113.7', headers: { authorization: 'Bearer short' }, adminToken: 'short' }), false);
});

test('login with the right token sets a hardened cookie and strips the parameter', () => {
  const result = adminLogin(`/channels?admin=${TOKEN}&x=1`, { host: 'a.example.com', 'x-forwarded-proto': 'https' }, TOKEN);
  assert.equal(result?.location, '/channels?x=1');
  assert.match(result?.setCookie ?? '', /HttpOnly/);
  assert.match(result?.setCookie ?? '', /SameSite=Strict/);
  assert.match(result?.setCookie ?? '', /Secure/);
  assert.ok(!result?.setCookie?.includes(TOKEN));
});

test('login with a wrong token redirects without a cookie', () => {
  const result = adminLogin('/?admin=nope', {}, TOKEN);
  assert.equal(result?.location, '/');
  assert.equal(result?.setCookie, undefined);
  assert.equal(adminLogin(`/?admin=${TOKEN}`, {}, undefined)?.setCookie, undefined);
});

test('logout clears the cookie and URLs without the parameter are left alone', () => {
  assert.match(adminLogin('/?admin=logout', {}, TOKEN)?.setCookie ?? '', /Max-Age=0/);
  assert.equal(adminLogin('/api/whoami', {}, TOKEN), null);
});

test('redirect never leaves the site', () => {
  assert.equal(adminLogin(`//evil.example?admin=${TOKEN}`, {}, TOKEN)?.location.startsWith('//'), false);
});

test('ADMIN_LOCAL=0 turns the local rule off but keeps the token', () => {
  assert.equal(localAdminAllowed(undefined), true);
  assert.equal(localAdminAllowed('1'), true);
  for (const off of ['0', 'off', 'false', 'No']) assert.equal(localAdminAllowed(off), false);
  assert.equal(isAdminRequest({ ip: '127.0.0.1', headers: local, allowLocal: false }), false);
  assert.equal(
    isAdminRequest({ ip: '127.0.0.1', headers: { ...local, authorization: `Bearer ${TOKEN}` }, adminToken: TOKEN, allowLocal: false }),
    true
  );
});
