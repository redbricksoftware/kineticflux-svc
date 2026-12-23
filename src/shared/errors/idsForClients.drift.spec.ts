import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { idsForClient } from './idsForClients.js';

/**
 * Errors whose id fields nobody reads, so the filter removes them in production. A new
 * error with an id is in one of the two lists: somebody has decided (svc-996-01).
 */
const REMOVED = [
  'FLOW_LOCKED lockedByUserId', // the client shows lockedByName
  'FLOW_ALREADY_LOCKED lockedByUserId',
  'FLOW_LOCKED_BY_OTHER lockedByUserId',
  'SECRET_REF_NOT_FOUND missingIds',
  'SECRET_VALUE_SUPERSEDED secretRefId',
  '- unknownCategoryIds',
];

/** `CODE field` for each field of an error body that is named like an id. */
function idFieldsOf(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const collect = (body: ts.ObjectLiteralExpression, code: string, path: string): void => {
    for (const p of body.properties) {
      const name = p.name && ts.isIdentifier(p.name) ? p.name.text : '';
      if (/(^i|I)ds?$/.test(name)) found.push(`${code} ${path}${name}`);
      if (!ts.isPropertyAssignment(p)) continue;
      const inner = (n: ts.Node): void => (ts.isObjectLiteralExpression(n) ? collect(n, code, `${path}${name}.`) : ts.forEachChild(n, inner));
      inner(p.initializer);
    }
  };
  const visit = (n: ts.Node): void => {
    const thrown = ts.isNewExpression(n) && /Exception$/.test(n.expression.getText());
    const passedOn = ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.SuperKeyword;
    const body = thrown || passedOn ? n.arguments?.[0] : undefined;
    if (body && ts.isObjectLiteralExpression(body)) {
      const code = body.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText() === 'code')?.initializer;
      collect(body, code && ts.isStringLiteral(code) ? code.text : '-', '');
    }
    ts.forEachChild(n, visit);
  };
  visit(source);
  return found;
}

it('every id in an error body is either named for clients or removed on purpose', () => {
  const files = readdirSync('src', { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
    .map((f) => join('src', f));
  const found = [...new Set(files.flatMap(idFieldsOf))];
  expect(found).toContain('LAST_OWNER organizationIds'); // the search works
  const undecided = found.filter((f) => {
    const [code, field] = f.split(' ');
    return !idsForClient({ code }).has(field) && !REMOVED.includes(f);
  });
  expect(undecided).toEqual([]);
});
