import { expect, test } from "bun:test"
import { redact } from "../../scripts/redact"

const secret = "fake-credential-value"
const cases = [
  `https://user:${secret}@example.invalid/path`, `ssh://${secret}@example.invalid/repo`,
  ...["credential.helper", "http.extraHeader", "http.https://example.invalid.extraheader", "http.proxy", "remote.origin.proxy", "core.askPass", "core.sshCommand",
    "example.token", "example.password", "example.secret", "example.authorization", "example.apikey", "example.api_key", "example.private-key", "example.signature"]
    .flatMap(key => [`git -c ${key}=${secret} push`, `git --config='${key}=${secret}' push`, `git --config ${key}="${secret}" push`]),
  `git -c color.ui=true -c credential.helper="!echo ${secret}" status`,
  `git -c "http.extraHeader=Authorization: Bearer ${secret}" push`,
  `http.extraHeader=Custom: ${secret}`, `credential.helper=!echo ${secret}`, `HOME=/safe http.extraHeader=Custom: ${secret}`,
  ...["Authorization", "Proxy-Authorization", "Cookie", "Set-Cookie", "X-Api-Key", "Custom"].flatMap(header => [`${header}: ${secret}`, `curl -H '${header}: ${secret}'`]),
  ...["token", "access_token", "password", "secret", "api_key", "private-key", "signature", "key", "sig", "auth"].map(key => `https://example.invalid/?${key}=${secret}&page=2`),
  ...["GH_TOKEN", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "SERVICE_TOKEN", "SERVICE_SECRET_TEXT", "SERVICE_PASSWORD", "SERVICE_KEY"]
    .flatMap(key => [`${key}=${secret} git status`, `${key}='${secret} with spaces' git status`]),
  `provider rejected Bearer ${secret}`, `authentication failed: Basic ${secret}`, `ghp_${secret.replaceAll("-", "_")}`,
]

test.each(cases)("display redacts credentials in %s", input => {
  const output = redact(input)
  expect(output).not.toContain(secret)
  expect(output).toContain("<redacted>")
})

test.each(["git status --porcelain", "HEAD:main", "Accept: application/vnd.github+json", "curl -H 'Accept: application/vnd.github.v3.diff'", "https://example.invalid/?page=2", "HOME=/home/example git status"])("safe display text is preserved: %s", input => {
  expect(redact(input)).toBe(input)
})

test("display redaction handles long credential and noncredential inputs in bounded time", () => {
  const start = performance.now()
  for (const input of ["a".repeat(100_000), "-".repeat(100_000), `GH_TOKEN=${secret.repeat(5000)}`, `https://${secret.repeat(5000)}@example.invalid`]) {
    const output = redact(input)
    expect(output).not.toContain(secret)
  }
  expect(performance.now() - start).toBeLessThan(1000)
})

const structuredCases = [
  ...["token", "password", "authorization", "apiKey", "api_key", "secret", "access_token"].flatMap(key => [
    JSON.stringify({ [key]: secret }), JSON.stringify({ auth: { [key]: secret } }),
  ]),
  `{"Authorization":"Bearer ${secret}"}`, `"api\\u005fkey": "${secret}"`, `{"token":"${secret}`,
  JSON.stringify({ token: `quoted "${secret}"\ncontinued` }),
  ...["NPM_AUTH", "MYSQL_PWD", "DB_PASS", "SERVICE_CREDENTIALS"].flatMap(key => [`${key}=${secret}`, `${key}="${secret} with spaces"`]),
  ...["pass", "pwd", "jwt", "code", "session"].flatMap(key => [`https://example.invalid/?${key}=${secret}`, `https://example.invalid/?page=1;${key}=${secret};limit=2`]),
  ...["X-Service-Token", "X-Service-Key", "X-Service-Secret", "Proxy-Authorization"].map(key => `${key}: ${secret}`),
]

test.each(structuredCases)("sensitive structured values are redacted: %s", input => {
  const output = redact(input)
  expect(output).not.toContain(secret)
  expect(output).toContain("<redacted>")
})

test("JSON key spelling is preserved while its escaped string value is redacted", () => {
  expect(redact(JSON.stringify({ apiKey: secret, name: "example" }))).toBe('{"apiKey":"<redacted>","name":"example"}')
})

test("opaque credential tokens are masked without interpreting the command", () => {
  expect(redact("git fetch origin AbCdEf012345")).toBe("git fetch origin <redacted>")
})

test.each(["usage: mutation-attestation.ts <evidence-dir>", "note: see docs", "Status: OK", "Error: request failed", "Content-Type: application/json", "X-Request-ID: request-123",
  "evidence health: all required evidence decoded and correlated", "trace lifecycle incomplete: x/y", "ownership incomplete: sampler, registry",
  "sync result and observed attempt outcome disagree or are unavailable: sync-1, pid 17", "time 10:00:00 ok",
  "cg-c0ffee-123-0123456789ab/20260601T100000.000000Z-Hhost-P0000007b", "https://example.invalid/?page=2&per_page=100"])("nonsensitive diagnostic and header text is preserved: %s", input => {
  expect(redact(input)).toBe(input)
})

const bindingSecret = "fkq73opaquevalue"
const bindingCases = [
  `{"tokens":["${secret}","${secret}"]}`, `{"tokens":\n["${secret}"]}`, `{"credentials":{"nested":["${secret}"]}}`,
  `{'token': '${secret}'}`, `{'password': ['${secret}', '${secret}']}`,
  `GH_TOKEN = ${secret}`, `GH_TOKEN\t${secret}`, `AWS_SECRET_ACCESS_KEY\t=\t${secret}`,
  `tоken=${secret}`, `pаssword=${secret}`, `аpi_kеy=${secret}`, `GH_TOKEN＝${secret}`,
  `ｔｏｋｅｎ：${secret}`, `machine example.invalid login user password ${secret}`, `password ${secret}`,
  ...["_authToken", "_auth", "_password"].map(key => `//registry.example.invalid/:${key}=${secret}`),
  `provider failed: x-api-key ${secret}`, `provider failed: api key: ${secret}`,
  `{"password":[{"value":"${secret}"}]}`, `{"api_key": "${secret}", "name": "safe"}`,
  `git -c 'http.extraHeader=Custom: ${secret}' status`, `api\tkey: ${secret}`,
  ...["code", "pass", "SERVICE_KEY"].map(key => `${key}=${secret}`),
].map(input => input.replaceAll(secret, bindingSecret))
test.each(bindingCases)("credential binding shapes are masked: %s", input => {
  expect(redact(input)).not.toContain(bindingSecret)
  expect(redact(input)).toContain("<redacted>")
})

test.each(["ses_3fA9bC12xYzQ7", "call_8Kd02LmQx9Za", "toolu_01ABCdefGHI2345", "msg_01HXYZabcDEF9876", "prt_01ABcDe12345", "tool_aBcDeF123456",
  "part_ABCdef123456", "turn_ABCdef123456", "req_ABCdef123456", "request_ABCdef123456", "a".repeat(40), "b".repeat(64),
  "token-like query parameters are redacted", "N/A-PASS: sync.push unavailable, recorded", "PASS: 53/53 controls", "FAIL: evidence unavailable", "INFO: observation",
  "exit code: 6", "code=6; outcome=unattested", "the key insight is the session boundary", "pass: 3", "key=6;", "https://example.invalid/?code=6"])("safe identifiers and outcome text remain printable: %s", input => {
  expect(redact(input)).toBe(input)
})

test.each(["passed 3 of 4; author: Corvus", "session=ses_ABCdef123456: produced=122; inline=39", "session=ses_smoke; call=call_ABCdef123456; event=8; tool=shell"])("public counter and identifier fields are stable under repeated redaction: %s", input => {
  expect(redact(input)).toBe(input)
  expect(redact(redact(input))).toBe(input)
})

test("unlabelled base64 is not a credential oracle; display consumers must omit arbitrary evidence prose", () => {
  const value = "data=QWxhZGRpbjpvcGVuIHNlc2FtZQ9ma2VxMTJzZWNyZXR2YWx1ZQX4Q=="
  expect(redact(value)).toBe(value)
})

const fieldAndCounterControls = [
  '{"key":"pr_number"}', '"key": "head_sha"', "session=ses_abc123XYZ; call=call_9", "author: Corvus", "passed=45; failed=6; informational=5",
  "tokens: input=92 output=22047", "state sync failed", "keyboard shortcut", "PASS | evidence established", "commit 5cb4f52df16e4d9605468d982a113558573c0bd0",
  '{"keys":["head_sha","pr_number"]}', `key=${bindingSecret}`, `keys=${bindingSecret}`,
  "token: 92", "tokens: total: 1,234", '{"tokens":92}', '{"tokens":{"input":92,"output":22047,"cache":{"read":4,"write":3}}}',
  'Usage: {"steps":1,"cost":0.01,"tokens":{"input":92,"output":22047,"cache.read":4,"cache.write":3},"durationSeconds":1}',
]
test.each(fieldAndCounterControls)("field names and numeric counters are not credentials: %s", input => {
  expect(redact(input)).toBe(input)
})

test.each(["api_key", "apikey", "access_key", "secret_key", "private_key", "ssh_key", "signing_key", "x-api-key", "SERVICE_KEY", "CLIENT_KEY", "AWS_KEY", "GH_KEY", "GITHUB_KEY", "OPENAI_KEY", "ANTHROPIC_KEY", "AZURE_KEY", "GOOGLE_KEY", "product_key", "NOTES_KEY"])("credential-qualified key bindings remain sensitive: %s", key => {
  for (const input of [`${key}=${bindingSecret}`, JSON.stringify({ [key]: bindingSecret })]) expect(redact(input)).not.toContain(bindingSecret)
})

test.each([`token: ${bindingSecret}`, `tokens: ${bindingSecret}`, `https://example.invalid/?key=${bindingSecret}`, `https://user:password@example.invalid/?key=${bindingSecret}`])("opaque token values and URL key parameters remain sensitive: %s", input => {
  expect(redact(input)).not.toContain(bindingSecret)
})

test.each(["license_key", "encryption_key", "master_key", "STRIPE_KEY", "licenseKey", "encryptionKey", "masterKey", "stripeKey", "license-key", "encryption-key", "master-key", "stripe-key", "customFeatureKey", "é_key", "unusual_key", "_key"])("any qualified key is conservatively masked in every binding context: %s", key => {
  for (const input of [`${key}=${bindingSecret}`, `${key}: ${bindingSecret}`, JSON.stringify({ [key]: bindingSecret }),
    JSON.stringify({ [key]: [bindingSecret] }), `-H '${key}: ${bindingSecret}'`, `https://example.invalid/?${key}=${bindingSecret}`]) {
    expect(redact(input)).not.toContain(bindingSecret)
    expect(redact(input)).toContain("<redacted>")
  }
})

const keyProbeValue = "zq8w7e6r5t4y3u2i1o0plkjhgfdsamnbv"
const keyProbeToken = `ghp_${"A".repeat(36)}`
const keyProbeAccess = `AKIA${"Q".repeat(16)}`
const keyNameProbe: [string, string, boolean][] = [
  [JSON.stringify({ key: keyProbeValue }), keyProbeValue, false], [`key=${keyProbeValue}`, keyProbeValue, false], [`KEY=${keyProbeValue}`, keyProbeValue, false],
  [`api_key=${keyProbeValue}`, keyProbeValue, true], [`apiKey: ${keyProbeValue}`, keyProbeValue, true], [`ssh_key=${keyProbeValue}`, keyProbeValue, true],
  [`private_key: "${keyProbeValue}"`, keyProbeValue, true], [`SECRET_KEY=${keyProbeValue}`, keyProbeValue, true], [`ACCESS_KEY=${keyProbeValue}`, keyProbeValue, true],
  [`AWS_SECRET_ACCESS_KEY=${keyProbeValue}`, keyProbeValue, true], [`aws_access_key_id=${keyProbeAccess}`, keyProbeAccess, true],
  [`https://maps.example.invalid/api?key=${keyProbeValue}`, keyProbeValue, true], [`-H 'x-api-key: ${keyProbeValue}'`, keyProbeValue, true],
  [`--key ${keyProbeValue}`, keyProbeValue, false], [JSON.stringify({ key: keyProbeToken }), keyProbeToken, true],
  [`license_key=${keyProbeValue}`, keyProbeValue, true], [`encryption_key: ${keyProbeValue}`, keyProbeValue, true], [`master_key=${keyProbeValue}`, keyProbeValue, true],
  [`STRIPE_KEY=${keyProbeValue}`, keyProbeValue, true], [`tokens: ${keyProbeValue}`, keyProbeValue, true], [`token: ${keyProbeValue}`, keyProbeValue, true],
  [`{"tokens":{"input":${keyProbeValue}}}`, keyProbeValue, true], [JSON.stringify({ tokens: keyProbeValue }), keyProbeValue, true], [`refresh_token=${keyProbeValue}`, keyProbeValue, true],
]
test.each(keyNameProbe)("key-name evidence preserves only the closed exceptions: %s", (input, value, masked) => {
  if (masked) expect(redact(input)).not.toContain(value)
  else expect(redact(input)).toBe(input)
})

test.each(['{"key":"pr_number"}', '"key": "head_sha"', '{"keys":["pr_number","head_sha"]}', "key=pr_number", "KEY=head_sha"])("bare key field identifiers remain printable: %s", input => {
  expect(redact(input)).toBe(input)
})

test.each(["key", "keys"])("URL query %s remains sensitive even for short values", key => {
  expect(redact(`https://example.invalid/?${key}=6`)).toContain(`${key}=<redacted>`)
  expect(redact(`/path?${key}=${bindingSecret}`)).not.toContain(bindingSecret)
})
