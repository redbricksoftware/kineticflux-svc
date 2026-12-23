/**
 * TypeScript tells Nest the class of a constructor parameter only if its type is that
 * class alone. For `X | null` it says Object: Nest finds nothing to inject, and with
 * @Optional() nobody hears of it (svc-957-01). Such a parameter needs its token.
 */
import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const SRC = fileURLToPath(new URL('..', import.meta.url));

/** Parameters of decorated classes whose type is a union, without `@Inject…()`. */
function withoutToken(file: string, text: string): string[] {
  const found: string[] = [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const decorators = (node: ts.Node): string[] => (ts.canHaveDecorators(node) ? (ts.getDecorators(node) ?? []) : []).map((d) => d.expression.getText());
  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && decorators(node).length > 0) {
      for (const { parameters } of node.members.filter(ts.isConstructorDeclaration)) {
        for (const parameter of parameters) {
          if (parameter.type && ts.isUnionTypeNode(parameter.type) && !decorators(parameter).some((d) => d.startsWith('Inject'))) found.push(`${file}: ${parameter.name.getText()}`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

it('finds a parameter that Nest cannot resolve', () => {
  const text = (parameter: string) => `@Injectable() class A { constructor(${parameter}) {} }`;
  expect(withoutToken('a.ts', text('@Optional() private readonly b: B | null = null'))).toEqual(['a.ts: b']);
  expect(withoutToken('a.ts', text('@Optional() @Inject(B) private readonly b: B | null = null'))).toEqual([]);
  expect(withoutToken('a.ts', text('private readonly b: B'))).toEqual([]);
});

it('no class of svc has one', () => {
  const files = globSync('**/*.ts', { cwd: SRC }).filter((file) => !file.endsWith('spec.ts'));
  expect(files.length).toBeGreaterThan(500);
  expect(files.flatMap((file) => withoutToken(file, readFileSync(`${SRC}/${file}`, 'utf8')))).toEqual([]);
});
