'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const privacyScrub = require('../electron/shared/privacy-scrub.cjs');
const skillPrivacy = require('../electron/features/agents/skill-privacy.cjs');

test('shared privacy-scrub and skill-privacy export the same scrubText function', () => {
  assert.equal(typeof privacyScrub.scrubText, 'function');
  assert.equal(privacyScrub.scrubText, skillPrivacy.scrubText);
});

test('shared scrubText redacts secrets, personal data, paths and caller literals idempotently', () => {
  const input = [
    '-----BEGIN PRIVATE KEY-----\nYWJj\n-----END PRIVATE KEY-----',
    'API_KEY=sk-proj-Abc123def456Ghi789',
    '密码是 local-pass99',
    'Contact lisa.dev@example.org / 13800138000 / 110105200002290021',
    'ssh root@192.168.122.2 from C:\\Users\\fixture\\code on BUILDNODE by alex',
  ].join('\n');
  const context = { homes: ['/srv/custom/fixture'], users: ['alex'], hosts: ['buildnode'] };
  const first = privacyScrub.scrubText(input, context);
  const expected = [
    '<private-key>',
    'API_KEY=<secret>',
    '密码是 <secret>',
    'Contact <email> / <phone> / <id-number>',
    'ssh root@<ip> from <home>\\code on <host> by <user>',
  ].join('\n');
  assert.equal(first.text, expected);
  assert.deepEqual(first.findings, {
    'private-key': 1, secret: 2, email: 1, phone: 1, 'id-number': 1, ip: 1, home: 1, host: 1, user: 1,
  });
  assert.deepEqual(privacyScrub.scrubText(first.text, context), { text: expected, findings: {} });
});

test('shared scrubText respects secretsOnly mode without masking emails or paths', () => {
  const input = 'Email lisa@example.org at /home/lisa/app on 2001:db8::1 with token=ghp_Abc123def456Ghi789';
  const result = privacyScrub.scrubText(input, { secretsOnly: true });
  assert.equal(result.text, 'Email lisa@example.org at /home/lisa/app on 2001:db8::1 with token=<secret>');
  assert.deepEqual(result.findings, { secret: 1 });
});

function checkIdempotent(input, expected, findings, context) {
  const first = privacyScrub.scrubText(input, context);
  assert.deepEqual(first, { text: expected, findings });
  assert.deepEqual(privacyScrub.scrubText(first.text, context), { text: expected, findings: {} });
}

test('1. redacts HTTP Basic authorization credentials without harming ordinary Basic prose', () => {
  checkIdempotent(
    [
      'Authorization: Basic dXNlcjpwYXNz',
      'proxy-authorization: basic YWRtaW46MTIzNA==',
      '"Authorization": "Basic YWJjOjEyMw=="',
      'Basic usage guide; Basic authentication is optional; Authorization: Digest realm="api"; Authorization: Basic ""',
    ].join('\n'),
    [
      'Authorization: Basic <secret>',
      'proxy-authorization: basic <secret>',
      '"Authorization": "Basic <secret>"',
      'Basic usage guide; Basic authentication is optional; Authorization: Digest realm="api"; Authorization: Basic ""',
    ].join('\n'),
    { secret: 3 },
  );
});

test('2. redacts GitHub ghu_ and ghr_ tokens without harming short or unrelated prefixes', () => {
  checkIdempotent(
    'ghu_Abc123def456Ghi789 ghr_Abc123def456Ghi789 ghu_short ghx_Abc123def456Ghi789 my_ghu_Abc123def456Ghi789',
    '<secret> <secret> ghu_short ghx_Abc123def456Ghi789 my_ghu_Abc123def456Ghi789',
    { secret: 2 },
  );
});

test('3. redacts AWS ASIA temporary access keys without harming normal ASIA words or wrong lengths', () => {
  checkIdempotent(
    'ASIAIOSFODNN7EXAMPLE ASIA ASIAN_MARKET_20260101 ASIA1234567890 ASIA12345678901234567 ASIAiosfodnn7example',
    '<secret> ASIA ASIAN_MARKET_20260101 ASIA1234567890 ASIA12345678901234567 ASIAiosfodnn7example',
    { secret: 1 },
  );
});

test('4. redacts Stripe sk_live_ and rk_live_ keys without harming test, publishable, or config names', () => {
  checkIdempotent(
    'sk_live_51Abc123def456Ghi789 rk_live_Abc123def456Ghi789 sk_test_51Abc123def456Ghi789 pk_live_51Abc123def456Ghi789 sk_live_key sk_live_config_url',
    '<secret> <secret> sk_test_51Abc123def456Ghi789 pk_live_51Abc123def456Ghi789 sk_live_key sk_live_config_url',
    { secret: 2 },
  );
});

test('5. redacts npm_ and hf_ tokens without harming npm or Hugging Face env vars and identifiers', () => {
  checkIdempotent(
    [
      // The long hf token is assembled here so that no token-shaped literal sits in the repository.
      `npm_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 ${['hf', 'AbCdEfGhIjKlMnOpQrStUvWxYzAbCdEfGh'].join('_')} npm_Abc123def456 hf_AbCdEfGhIjKl`,
      'npm_config_registry npm_package_name npm_execpath hf_endpoint hf_transfer hf_datasets hf_hub_download hf_token',
    ].join('\n'),
    [
      '<secret> <secret> <secret> <secret>',
      'npm_config_registry npm_package_name npm_execpath hf_endpoint hf_transfer hf_datasets hf_hub_download hf_token',
    ].join('\n'),
    { secret: 4 },
  );
});

test('6. redacts hyphenated secret key assignments and CLI flags without harming non-secret keys', () => {
  checkIdempotent(
    [
      'api-key=abc123; access-key: def456; X-API-Key: ghi789; secret-key=jkl012; private-key: mno345',
      '{"api-key": "pqr678", "aws-access-key": "stu901"} --api-key vwx234 --access-key yza567',
      'api-key=""; access-key=\'\'; api-key-name: X-Api-Key; public-key: ssh-ed25519; primary-key: user_id; cache-key: items_v1',
    ].join('\n'),
    [
      'api-key=<secret>; access-key: <secret>; X-API-Key: <secret>; secret-key=<secret>; private-key: <secret>',
      '{"api-key": "<secret>", "aws-access-key": "<secret>"} --api-key <secret> --access-key <secret>',
      'api-key=""; access-key=\'\'; api-key-name: X-Api-Key; public-key: ssh-ed25519; primary-key: user_id; cache-key: items_v1',
    ].join('\n'),
    { secret: 9 },
  );
});

test('7. redacts PGP private key blocks without harming PGP public keys or signatures', () => {
  const pgpPrivate = '-----BEGIN PGP PRIVATE KEY BLOCK-----\nVersion: GnuPG v2\n\nlQOYB...\n-----END PGP PRIVATE KEY BLOCK-----';
  const pgpPublic = '-----BEGIN PGP PUBLIC KEY BLOCK-----\nVersion: GnuPG v2\n\nmQENBF...\n-----END PGP PUBLIC KEY BLOCK-----';
  const pgpSig = '-----BEGIN PGP SIGNATURE-----\niQIzBA...\n-----END PGP SIGNATURE-----';
  checkIdempotent(
    `${pgpPrivate}\n${pgpPublic}\n${pgpSig}`,
    `<private-key>\n${pgpPublic}\n${pgpSig}`,
    { 'private-key': 1 },
  );
});

test('8. redacts IPv6 addresses without harming times, versions, MACs, namespaces, or loopback', () => {
  checkIdempotent(
    [
      'Full 2001:0db8:85a3:0000:0000:8a2e:0370:7334 and compressed 2001:db8::1.',
      'Link fe80::1%eth0, ULA fd12:3456:789a::1/64, URL http://[2408:8207:18c0::a1]:8080/api',
      'Mapped ::ffff:192.168.1.1 and log 2001:db8::1: timeout',
      'Time 13:45:09, 2026-12-02T13:45:09Z, 01:02:03:04; ver 1:2.3.4; MAC 00:1a:2b:3c:4d:5e',
      'Code std::vector, a::b, A1::B2, dead::beef, ::add, foo:bar:baz, ::1, ::, 2001::db8::1, 11:22:33:44:55:66:77:88:99:aa',
    ].join('\n'),
    [
      'Full <ip> and compressed <ip>.',
      'Link <ip>%eth0, ULA <ip>/64, URL http://[<ip>]:8080/api',
      'Mapped <ip> and log <ip>: timeout',
      'Time 13:45:09, 2026-12-02T13:45:09Z, 01:02:03:04; ver 1:2.3.4; MAC 00:1a:2b:3c:4d:5e',
      'Code std::vector, a::b, A1::B2, dead::beef, ::add, foo:bar:baz, ::1, ::, 2001::db8::1, 11:22:33:44:55:66:77:88:99:aa',
    ].join('\n'),
    { ip: 7 },
  );
});

test('9. redacts Cookie and Set-Cookie header values without harming cookie prose or non-cookie fields', () => {
  checkIdempotent(
    [
      'Cookie: session=abc123; theme=dark; token=xyz789',
      'Set-Cookie: sid=abc123; Path=/; HttpOnly; Secure',
      'curl -H "Cookie: session=abc123; uid=42" https://example.com',
      '{"Cookie": "session=abc123", "Set-Cookie": "sid=xyz; HttpOnly"}',
      'Note about Cookie: it expires after logout.',
      '关于 Set-Cookie: 浏览器会自动保存；cookie-parser: 1.4.6；Cookie: none',
      'curl -H "Cookie: none" https://example.com?a=1',
    ].join('\n'),
    [
      'Cookie: <secret>',
      'Set-Cookie: <secret>',
      'curl -H "Cookie: <secret>" https://example.com',
      '{"Cookie": "<secret>", "Set-Cookie": "<secret>"}',
      'Note about Cookie: it expires after logout.',
      '关于 Set-Cookie: 浏览器会自动保存；cookie-parser: 1.4.6；Cookie: none',
      'curl -H "Cookie: none" https://example.com?a=1',
    ].join('\n'),
    { secret: 5 },
  );
});

test('10. redacts spoken Chinese secrets with space without harming compound terms or ordinary text', () => {
  checkIdempotent(
    [
      '密钥 Abc123def，用完删除。',
      '令牌 tok_9f8e7d。',
      '口令 Qwerty88',
      '密码 P@ss1234',
      '密钥 "pureletters"',
      '密钥管理 Abc123def；令牌桶 1000；密码错误 E4010；口令策略 v2026',
      '密钥 RSA；令牌 accessToken；密码 6 位以上；RSA 密钥 2048 位；令牌 3600 秒有效；密钥 v2',
      '口令 build@example.test',
    ].join('\n'),
    [
      '密钥 <secret>，用完删除。',
      '令牌 <secret>。',
      '口令 <secret>',
      '密码 <secret>',
      '密钥 "<secret>"',
      '密钥管理 Abc123def；令牌桶 1000；密码错误 E4010；口令策略 v2026',
      '密钥 RSA；令牌 accessToken；密码 6 位以上；RSA 密钥 2048 位；令牌 3600 秒有效；密钥 v2',
      '口令 <email>',
    ].join('\n'),
    { secret: 5, email: 1 },
  );
  assert.equal(privacyScrub.scrubText('口令 build@example.test', { secretsOnly: true }).text, '口令 build@example.test');
});
