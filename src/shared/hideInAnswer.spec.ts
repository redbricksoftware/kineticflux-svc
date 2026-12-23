import { hideInAnswer } from './hideInAnswer.js';

const PEM = `-----BEGIN PRIVATE KEY-----\n${'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n'.repeat(4)}abc=\n-----END PRIVATE KEY-----`;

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
    'Use sk-ant-xxxxxxxxxxxxxxxxxxxxxxxxxxxx as the key.',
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
    ['Key sk_live_4eC39HqLyjWDarjtT1zdp7dc.', 'Key [REDACTED].'],
    [`Here it is:\n\n${PEM}\n\nKeep it safe.`, 'Here it is:\n\n[REDACTED]\n\nKeep it safe.'],
    [`"${PEM.replaceAll('\n', '\\n')}"`, '"[REDACTED]"'],
    [PEM.slice(0, 100), '[REDACTED]'],
    ['pass\u200bword: hun\u200bter2 ok', 'pass\u200bword: [REDACTED] ok'],
    ['password: z.string().min(8),\npassword: hunter2', 'password: z.string().min(8),\npassword: [REDACTED]'],
  ])('hides only the credential in %j', (text, shown) => {
    expect(hideInAnswer(text)).toBe(shown);
    expect(hideInAnswer(shown)).toBe(shown);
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
    ]) {
      const text = part.repeat(256_000 / part.length);
      const started = performance.now();
      hideInAnswer(text);
      expect([part, performance.now() - started < 1_500]).toEqual([part, true]);
    }
  });

  it('does not show a run that is too long to be read', () => {
    expect(hideInAnswer(`password=hunter2 ${'x'.repeat(4_000_001)}`)).toBe('[REDACTED]');
  });
});
