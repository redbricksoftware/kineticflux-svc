import { hideInAnswer } from './hideInAnswer.js';
import { slowness } from '../../test/helpers/cpuSeconds.js';

const PEM = `-----BEGIN PRIVATE KEY-----\n${'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n'.repeat(4)}abc=\n-----END PRIVATE KEY-----`;

const LONG = 'k3J9xQ2mLp8RtV5wZ7bN_dF4gH6jK1sT0yU-aBcE';

describe('hideInAnswer: what a model has written keeps all but the credentials (svc-1017-02)', () => {
  it.each([
    // Code
    'const Login = z.object({ email: z.string(), password: z.string().min(8), });',
    'password: Joi.string().min(8).max(72).required(),',
    'password = Column(String(128), nullable=False)',
    'password = models.CharField(max_length=128)',
    'password = hashlib.sha256(raw.encode()).hexdigest()',
    'password = input("Password: ")\nuser2 = input("User: ")',
    'token = os.environ["API_TOKEN_V2"]',
    "const apiKey = process.env.OPENAI_API_KEY_2 ?? '';",
    'const token = req.headers.authorization?.split(" ")[1];',
    'function login(user: string, password: string): Promise<Token1>',
    'connect(host=host, user=user, password=db_password)',
    'curl -H "Authorization: Bearer $API_TOKEN_1" https://api.example.com/v2/items',
    'curl -u user:password https://api.example.com',
    'headers = {"Authorization": f"Bearer {token}"}',
    '{"type":"object","properties":{"password":{"type":"string","minLength":8}}}',
    '{"password": "string", "token": null, "apiKey": "<your key 1>"}',
    '<label for="password">Password</label><input type="password" name="password" value="">',
    '<input name="password" pattern=".{8,}" />',
    // Settings
    'MYSQL_ROOT_PASSWORD: ${DB_PASS1}',
    'DB_PASSWORD=${{ secrets.DB_PASSWORD_2 }}',
    'API_KEY=your-api-key-1-here\nTOKEN=<token1>',
    'PASSWORD=changeme\nSECRET_KEY=your_secret_key',
    'POSTGRES_PASSWORD_FILE=/run/secrets/db1',
    'password: {{step1.password}}',
    'token_count: 120\ntoken_limit: 4096\npassword_policy: "strong"\nmax_tokens: 100000',
    'nextPageToken: CAUQAA1x9\npage_token=abc123def',
    // Sentences
    'Passwort: mind.8 Zeichen, davon 1 Ziffer',
    'Password: 8-20 characters. PIN: 4 digits.',
    'The password is hashed with sha256; the token is valid for 24h.',
    'A key file begins with -----BEGIN OPENSSH PRIVATE KEY----- and ends with -----END OPENSSH PRIVATE KEY-----.',
    'Your password is required, and the API key: see Settings > API keys.',
    'Authorization: Bearer <token>, or Basic authentication.',
    'Pin 13: LED1, pin: GPIO13. Tests pass: 1234. Tokens: 12000000. Password: 90days. API key: 1Password.',
    'Password:\n- upper and lower case\n- 1 digit',
    'password: !Ref DbPassword1\ntoken: @{variables.token1}',
    'if (password !== confirmPassword2) return; password === user.password2',
    'Secret: OAuth2 client credentials. Token: JWT.',
    'パスワード：8文字以上にしてください。',
    // Tables
    '| Field | Type |\n|---|---|\n| password | varchar(255) |\n| token | char64 |\n| **Password** | required |',
    // Addresses
    'Server http://10.0.0.1:8080: ask ann@example.com',
    'postgres://user:password@host/db and postgres://app:${DB_PASS1}@db/x and mysql://root:<password1>@h',
    'See https://docs.example.com/reset-password and https://git@git.example.com/a.git',
    // Numbers that belong to the answer
    'Commit 4f2d8c1e9b7a6053d2e1f0a9b8c7d6e5f4a3b2c1, order 7f9c24e8-3b12-4a5d-9c41-2f6a7b8c9d0e, file 1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms.',
    'The id of the stored connection, credential: 7f9c24e8-3b12-4a5d-9c41-2f6a7b8c9d0e',
    'PASSWORD=/etc/app/db_pass1\nTOKEN=./keys/prod.pem\nSECRET="https://vault.example.com/v1/db1"',
    // About a credential
    'The `password` is checked first, the `token` - optional - later; `apiKey` – obtained from the settings.',
    '"password" is checked first.',
    'Password: userPassword, PostgreSQL, JavaScript, GitHub, macOS.',
    '{"password":"must have 8 characters","pin":"Enter your PIN","secret":"${DB_PASS1}","token":"{{step1.token}}"}',
    '{"password":"Neues Kennwort","passwd":"$DB_PASS_1","pwd":"%(password)s"}',
    'const password: string = process.env.DB_PASSWORD_1;\nfunction f(password: string, n: number) {}',
    'password: Column(String(128), nullable=False), token: getToken1(user)',
    'password := os.Getenv("DB_PASSWORD_1")',
    'os.getenv("DB_PASSWORD", "")',
    '{"apiKey":"secrets.kind.apiKey","token":"<hex HMAC-SHA256(a, b)>"}',
    '**Change password:** `POST /auth/change-password` with an empty password: `Basic base64(apiKey:)`.',
    '{ mintClientCredentials: genericHttpMintFn, password: "a", secret: 1 }',
    'Use sk-ant-xxxxxxxxxxxxxxxxxxxxxxxxxxxx as the key.',
    // Labels, messages and code that a model writes often
    '{"password": "Mot de passe oublié", "pwd": "Password forgotten"}',
    '{ password: "Too short", confirm: "x" }',
    '{"password": "error.password.tooShort"}',
    'tokens: cache?.tokens ?? 0, hasToken: !!token || false',
    "case 'password': return",
    '**Re-pin** — `npm install left-pad@1.2.3`',
    'Password: 90days, 128bits, 12characters, 24h, 72bytes, 3months.',
    'Password.string("Enter your password")',
    'connect.sid: s%3Amorning-session-with-ann, sid=s%3Aa-b-c-d-e-f-g-h-i-j-k',
    'session: tuesday-10-keynote-room, session=[object Object]',
    // Beside a word for a credential: numbers of commits, ids, and names made of words
    'Commit 3f2a9c81d7e64b05a1c9e8f7263d54b0a9c8e7f1 fixes the token, sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08 is that of the key file.',
    'The key is in KINETICFLUX_SCHEMA_VALIDATE_TIMEOUT_MS_DEFAULT_VALUE and docs/how-tos/rotate-the-signing-keys-of-a-webhook.',
    'The token belongs to flow 0b7a3c1e-5d0f-4b6e-9a51-3f6f0c0a7f11, table warehouse.customers.addresses.',
    `The file has the id ${LONG}.`,
    'sid: SM0123456789abcdef0123456789abcdef, session_id=cs_test_a1B2c3D4e5F6g7H8i9J0, account_sid: a1b2c3d4e5f6a7b8c9d0',
  ])('leaves %j', (text) => {
    expect(hideInAnswer(text)).toBe(text);
  });

  it.each([
    ['Password: hunter2.', 'Password: [REDACTED].'],
    ['**Password:** hunter2', '**Password:** [REDACTED]'],
    ['**Password**: `hunter2`', '**Password**: `[REDACTED]`'],
    ['| User | ann |\n| Password | hunter2 |', '| User | ann |\n| Password | [REDACTED] |'],
    ['| **API key** | `hunter2-Zq` |', '| **API key** | `[REDACTED]` |'],
    ['The password is hunter2, and the user is ann.', 'The password is [REDACTED], and the user is ann.'],
    ['Password for ann: hunter2', 'Password for ann: [REDACTED]'],
    ['Password (temporary): hunter2', 'Password (temporary): [REDACTED]'],
    ['Passwort: hunter2', 'Passwort: [REDACTED]'],
    ['新しいパスワード：hunter2 です', '新しいパスワード：[REDACTED] です'],
    ['1. Password — hunter2\n2. Password -> hunter2', '1. Password — [REDACTED]\n2. Password -> [REDACTED]'],
    ['Password:\n```\nhunter2\n```', 'Password:\n```\n[REDACTED]\n```'],
    ['if (password === "hunter2") {', 'if (password === "[REDACTED]") {'],
    ["password: 'it\\'s1'", "password: '[REDACTED]'"],
    ['"Authorization": "Bearer hunter2zq"', '"Authorization": "Bearer [REDACTED]"'],
    ['PIN: 4711', 'PIN: [REDACTED]'],
    ['password: "swordfish"', 'password: "[REDACTED]"'],
    ['{"user":"ann","password":"swordfish","token_count":120}', '{"user":"ann","password":"[REDACTED]","token_count":120}'],
    ['{\\"password\\":\\"hunter2\\",\\"a\\":1}', '{\\"password\\":\\"[REDACTED]\\",\\"a\\":1}'],
    ['{"tokens": ["a1b2c3d4", "e5f6a7b8"], "n": 1}', '{"tokens": ["[REDACTED]", "[REDACTED]"], "n": 1}'],
    ['{"password": 12345678}', '{"password": [REDACTED]}'],
    ['{"name":"X-Api-Key","value":"hunter2-Zq"}', '{"name":"X-Api-Key","value":"[REDACTED]"}'],
    ['DB_PASSWORD=swordfish\nDB_HOST=db1', 'DB_PASSWORD=[REDACTED]\nDB_HOST=db1'],
    ['MYSQL_ROOT_PASSWORD: swordfish', 'MYSQL_ROOT_PASSWORD: [REDACTED]'],
    ['const accessToken = "a1b2c3d4e5";', 'const accessToken = "[REDACTED]";'],
    ['api_key_prod: a1b2c3d4e5', 'api_key_prod: [REDACTED]'],
    ['X-Api-Key: hunter2-Zq', 'X-Api-Key: [REDACTED]'],
    ['Authorization: Bearer a1b2c3d4e5f6', 'Authorization: Bearer [REDACTED]'],
    ['Authorization: Basic YW5uOmh1bnRlcjI=', 'Authorization: Basic [REDACTED]'],
    ['Cookie: sid=a1b2c3d4; theme=dark', 'Cookie: [REDACTED]'],
    ['session_id: a1b2c3d4e5f6a7b8c9d0', 'session_id: [REDACTED]'],
    ['connect.sid=s%3Aa1b2c3d4e5f6a7b8c9d0.Zq7%2Bx1Lm; Path=/', 'connect.sid=[REDACTED]; Path=/'],
    ['`koa.sess=a1b2c3d4e5f6a7b8c9d0`, `sid: a1b2c3d4e5f6a7b8c9d0`', '`koa.sess=[REDACTED]`, `sid: [REDACTED]`'],
    ['grant=x&password=swordfish&user=ann', 'grant=x&password=[REDACTED]&user=ann'],
    ['mytool --password swordfish --verbose', 'mytool --password [REDACTED] --verbose'],
    ['curl -u ann:hunter2 https://api.example.com', 'curl -u ann:[REDACTED] https://api.example.com'],
    ["CREATE USER ann IDENTIFIED BY 'swordfish';", "CREATE USER ann IDENTIFIED BY '[REDACTED]';"],
    ['<password>swordfish</password>', '<password>[REDACTED]</password>'],
    ['<td>Password</td><td>hunter2</td>', '<td>Password</td><td>[REDACTED]</td>'],
    ['postgres://admin:hunter2@db.example.com/x', 'postgres://admin:[REDACTED]@db.example.com/x'],
    ['app:hunter2@tcp(db:3306)/x', 'app:[REDACTED]@tcp(db:3306)/x'],
    ['jdbc:oracle:thin:app/hunter2@db:1521:x', 'jdbc:oracle:thin:app/[REDACTED]@db:1521:x'],
    ['git clone https://a1b2c3d4e5f6@git.example.com/a.git', 'git clone https://[REDACTED]@git.example.com/a.git'],
    ['Key sk_' + 'live_4eC39HqLyjWDarjtT1zdp7dc.', 'Key [REDACTED].'],
    [`Here it is:\n\n${PEM}\n\nKeep it safe.`, 'Here it is:\n\n[REDACTED]\n\nKeep it safe.'],
    [`"${PEM.replaceAll('\n', '\\n')}"`, '"[REDACTED]"'],
    [PEM.slice(0, 100), '[REDACTED]'],
    ['pass\u200bword: hun\u200bter2 ok', 'pass\u200bword: [REDACTED] ok'],
    ['{"password":"hunter2(Zq"}', '{"password":"[REDACTED]"}'],
    ['{"password":"abc.def.ghi","token":"user.kXqRz"}', '{"password":"[REDACTED]","token":"[REDACTED]"}'],
    ['{"password":"correct.horse.battery"}', '{"password":"[REDACTED]"}'],
    ['{"password":"hunter2\\\\","a":"b"}', '{"password":"[REDACTED]","a":"b"}'],
    ['Password: hunter2(Zq', 'Password: [REDACTED]'],
    ['Password: kXqRzTbwMpLa', 'Password: [REDACTED]'],
    ['{"password":"correct horse battery staple"}', '{"password":"[REDACTED]"}'],
    ['Password: Sommer.24 and 1234abc', 'Password: [REDACTED] and 1234abc'],
    ['Password: 1234abc', 'Password: [REDACTED]'],
    ['const password: string = "swordfish";', 'const password: string = "[REDACTED]";'],
    ['password: str = "swordfish"', 'password: str = "[REDACTED]"'],
    ['password: Optional[str] = "swordfish"', 'password: Optional[str] = "[REDACTED]"'],
    ['val password: String? = "swordfish"', 'val password: String? = "[REDACTED]"'],
    ['let password: string | undefined = "swordfish"', 'let password: string | undefined = "[REDACTED]"'],
    ['var password string = "swordfish"', 'var password string = "[REDACTED]"'],
    ['password := "swordfish"', 'password := "[REDACTED]"'],
    ['os.getenv("DB_PASSWORD", "swordfish")', 'os.getenv("DB_PASSWORD", "[REDACTED]")'],
    ['const pin = 1234;', 'const pin = [REDACTED];'],
    ['password: |\n  swordfish\nuser: ann', 'password: |\n  [REDACTED]\nuser: ann'],
    ['Ocp-Apim-Subscription-Key: a1b2c3d4e5f6', 'Ocp-Apim-Subscription-Key: [REDACTED]'],
    [`token: ${'a1b2'.repeat(3_000)} end`, 'token: [REDACTED] end'],
    [`Cookie: sid=${'a1b2'.repeat(3_000)}; a=b end`, 'Cookie: [REDACTED] end'],
    [`Cookie: sid=a1b2c3d4${'; a=bc12'.repeat(60)} end`, 'Cookie: [REDACTED] end'],
    ['password_confirmation: "swordfish"', 'password_confirmation: "[REDACTED]"'],
    ['char password[] = "swordfish";', 'char password[] = "[REDACTED]";'],
    ['let password: &str = "swordfish";', 'let password: &str = "[REDACTED]";'],
    ['password = process.env.DB_PASS || "swordfish"', 'password = process.env.DB_PASS || "[REDACTED]"'],
    ['password: process.env.DB_PASS ?? "swordfish",', 'password: process.env.DB_PASS ?? "[REDACTED]",'],
    ['.user("ann").password("swordfish").build()', '.user("ann").password("[REDACTED]").build()'],
    ['password = SecretStr("swordfish")', 'password = SecretStr("[REDACTED]")'],
    ['password: str = Field(default="swordfish")', 'password: str = Field(default="[REDACTED]")'],
    ['password = """swordfish"""', 'password = """[REDACTED]"""'],
    ['dbPass = "swordfish"', 'dbPass = "[REDACTED]"'],
    ['Password is: hunter2', 'Password is: [REDACTED]'],
    // Beside a table a bar belongs to the value, in one it ends it.
    ['Password: hun|ter2', 'Password: [REDACTED]'],
    ['| Password: hunter2| ok |', '| Password: [REDACTED]| ok |'],
    ['Password: kXq"9z7', 'Password: [REDACTED]'],
    ['Password: 90daze, 12charms', 'Password: [REDACTED], 12charms'],
    // A bar in front of the name makes a table of the line, and so does one behind it.
    ['| Password: hunter2|Zq9 |', '| Password: [REDACTED]|Zq9 |'],
    ['Password | hunter2|Zq9', 'Password | [REDACTED]|Zq9'],
    // A cookie of any length, and those of other frameworks
    [`koa.sess=${'k3J9xQ2mLp'.repeat(40)}; path=/`, 'koa.sess=[REDACTED]; path=/'],
    ['koa.sess.sig=k3J9xQ2mLp8RtV5wZ7bN; path=/', 'koa.sess.sig=[REDACTED]; path=/'],
    ['session=k3J9xQ2mLp8RtV5wZ7bN; path=/', 'session=[REDACTED]; path=/'],
    ['laravel_session=eyJpdiI6Ik9xQ2mLp8RtV5%3D; path=/', 'laravel_session=[REDACTED]; path=/'],
    ['.AspNetCore.Session=CfDJ8Kx%2FQ2mLp8RtV5wZ7bN; path=/', '.AspNetCore.Session=[REDACTED]; path=/'],
    ['connect.sid: s:k3J9xQ2mLp8RtV5wZ7bN.Zq7x', 'connect.sid: [REDACTED]'],
    // Beside a word for a credential a long random text is one, whatever the sentence looks like (svc-1017-02)
    [`The access token returned by step 2 is ${LONG}.`, 'The access token returned by step 2 is [REDACTED].'],
    [`It uses the key ${LONG}.`, 'It uses the key [REDACTED].'],
    [`Use \`${LONG}\` as the token.`, 'Use `[REDACTED]` as the token.'],
    [`Der Schlüssel steht hier: ${LONG}`, 'Der Schlüssel steht hier: [REDACTED]'],
    [`This is your new token:\n\n\`\`\`text\n${LONG}\n\`\`\`\nCommit ${LONG} is older.`, `This is your new token:\n\n\`\`\`text\n[REDACTED]\n\`\`\`\nCommit [REDACTED] is older.`],
    [`| Name | Token |\n|---|---|\n| ann | ${LONG} |\n\n| Id |\n| ${LONG} |`, `| Name | Token |\n|---|---|\n| ann | [REDACTED] |\n\n| Id |\n| [REDACTED] |`],
    [`Here is the key:\n- ${LONG}`, 'Here is the key:\n- [REDACTED]'],
    [`Your token:\n${LONG}\n${LONG}`, 'Your token:\n[REDACTED]\n[REDACTED]'],
    // So is one near it: the line before, the next three, and all of a list, a table or a block of code
    ...[
      `The access token is\n${LONG}`,
      `I found the access token.\n\nIt is ${LONG}.`,
      `${LONG}\n\nis the token.`,
      `## Access token\n\n${LONG}`,
      `The token is new.\nOne.\n\nTwo.\n${LONG}`,
      `Here are the tokens:\n\n${'- one\n'.repeat(9)}- ${LONG}`,
      `| Token |\n|---|\n${'| a |\n'.repeat(9)}| ${LONG} |`,
      `- ${LONG}\n${'- one\n'.repeat(9)}\nThese are the tokens.`,
      `\`\`\`\n${LONG}\n1\n2\n3\n\`\`\`\nThat is the token.`,
      `The step gives a token:\n\n\`\`\`json\n{\n"a": 1,\n"b": 2,\n"c": 3,\n"d": "${LONG}"\n}\n\`\`\``,
      ...['jwt', 'auth', 'signature', 'login', 'Signatur', 'Anmeldung', 'Geheimnis', 'segreto', 'segredo', 'hemlighet', 'PAT', 'HMAC'].map((word) => `The ${word} is ${LONG}`),
      // Behind a block of code, which counts as one line, there are two more
      `The token is new.\n\`\`\`\n1\n2\n3\n4\n\`\`\`\nOne.\n${LONG}`,
    ].map((text) => [text, text.replace(LONG, '[REDACTED]')]),
    // Only capitals and digits: a secret for codes of a second factor, and upper-case hex (svc-1017-02)
    ...['K5QW4ZLTNFXGO2LOM4QHI2DFEBZWK3DM', 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', '9F86D081884C7D659A2FEAA0C55AD015', 'A3F5B1C97D2E4860BD13FA7729C04E58', '9F9F81D081884C889A2FEAA8C55AD888', '9f9f81d081884c889a2feaa8c55ad888'].flatMap((token) =>
      [`La clave de la API es: ${token}`, `| Name | Key |\n|---|---|\n| ann | ${token} |`, `The secret that was returned: ${token}`].map((text) => [text, text.replace(token, '[REDACTED]')]),
    ),
    ...['The key is in ORDER-CONFIRMATION-TEMPLATE-2026-FINAL-V2.', 'The token is read by KINETICFLUX-PRODUCTION-EU-WEST-1-RUNNER.'].map((text) => [text, text]),
    [`The token is new.\n\`\`\`\n1\n\`\`\`\nOne.\nTwo.\n${LONG}`, `The token is new.\n\`\`\`\n1\n\`\`\`\nOne.\nTwo.\n${LONG}`],
    [`${LONG}\n\nOne.\n\nThe token is new.\n1\n2\n3\n${LONG}`, `${LONG}\n\nOne.\n\nThe token is new.\n1\n2\n3\n${LONG}`],
    // A password in an address may look like a call
    ['postgres://app:pw(kX9qLmZ2p)@db/x', 'postgres://app:[REDACTED]@db/x'],
    ['password: z.string().min(8),\npassword: hunter2', 'password: z.string().min(8),\npassword: [REDACTED]'],
  ])('hides only the credential in %j', (text, shown) => {
    expect(hideInAnswer(text)).toBe(shown);
    expect(hideInAnswer(shown)).toBe(shown);
  });

  it('hides every generated password in JSON and in quotation marks', () => {
    // A sequence that is the same each time.
    let seed = 7;
    const next = (n: number): number => (seed = (seed * 48_271) % 2_147_483_647) % n;
    const signs = Array.from({ length: 94 }, (_, i) => String.fromCharCode(33 + i));
    const plain = signs.filter((c) => /[A-Za-z0-9]/.test(c));
    const shown: string[] = [];
    for (let i = 0; i < 20_000; i++) {
      const password = Array.from({ length: 12 }, () => (i % 2 ? signs : plain)[next(i % 2 ? 94 : 62)]).join('');
      for (const text of [JSON.stringify({ password }), `const password = ${JSON.stringify(password)};`]) {
        const without = hideInAnswer(text);
        if (without !== text.replace(JSON.stringify(password), () => '"[REDACTED]"')) shown.push(without);
      }
    }
    expect(shown).toEqual([]);
  });

  it('stays quick for a long text of any kind', () => {
    for (const part of [
      'password',
      'password: ',
      'password for a ',
      '"password": "',
      'token=',
      '<password>',
      '</',
      'x',
      'x ',
      '\\',
      '\\"',
      '[',
      '| ',
      '-----BEGIN PRIVATE KEY-----',
      '-----BEGIN PRIVATE KEY-----\n' + 'A'.repeat(20),
      'cookie: a=bbbb; ',
      '{name: token, value: ',
      '_',
      ' ',
      'http://a:',
      'jdbc:oracle:thin:a/',
      'パスワード',
      'token=a1b2',
      'cookie: a=bbbb;',
      'password: string',
      'aB',
      'password: aB',
      '"password": "a ',
      'sid=',
      'sid=a1b2c3d4e5f6a7b8c9d0-',
      'session: ',
      `key ${LONG}\n`,
      'key:\n',
      'key ```\n',
      '- key\n',
      '```\n',
    ]) {
      const text = part.repeat(256_000 / part.length);
      const started = performance.now();
      hideInAnswer(text);
      expect([part, performance.now() - started < 1_500 * slowness()]).toEqual([part, true]);
    }
  });

  it('does not show a run that is too long to be read', () => {
    expect(hideInAnswer(`password=hunter2 ${'x'.repeat(4_000_001)}`)).toBe('[REDACTED]');
  });
});
