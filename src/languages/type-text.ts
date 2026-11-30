/**
 * How skeletons print a type.
 *
 * A skeleton is built from one file in isolation, so the type checker cannot
 * resolve imports. Asked for a type, it collapses a union or intersection that
 * contains an imported name to `any`, and (with strictNullChecks off) it drops
 * `| null` and `| undefined` (#29). The source already says what the author
 * meant, so print the written annotation whenever there is one, and ask the
 * checker only where nothing was written.
 */

import { Node as TsNode } from 'ts-morph';
import type { Node, Type } from 'ts-morph';

/**
 * Collapse a written type onto one line, the way the checker prints types.
 * Whitespace inside string and template literal types (`'a  b'`) is kept.
 */
export function oneLine(typeText: string): string {
  let out = '';
  let i = 0;
  while (i < typeText.length) {
    const c = typeText[i];
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < typeText.length && typeText[j] !== c) j += typeText[j] === '\\' ? 2 : 1;
      out += typeText.slice(i, j + 1);
      i = j + 1;
    } else if (/\s/.test(c)) {
      while (i < typeText.length && /\s/.test(typeText[i])) i++;
      out += ' ';
    } else {
      out += c;
      i++;
    }
  }
  return out
    .trim()
    .replace(/^\|\s*/, ''); // a leading `|` on a multi-line union
}

interface Annotated {
  getTypeNode(): Node | undefined;
  getType(): Type;
}

/**
 * For `x = new Foo<A, B>(...)` the type is `Foo<A, B>` whatever the checker says.
 * Without imports the checker prints `any` for an imported `Foo`. With no written
 * type arguments this returns the bare class name (`new Set([1])` gives `Set`),
 * which is less precise than the inferred `Set<number>` but more useful than
 * `any`. Returns undefined when the constructor is not a plain (dotted) name.
 */
function typeFromNew(node: Node): string | undefined {
  if (!TsNode.isVariableDeclaration(node) && !TsNode.isPropertyDeclaration(node)) return undefined;
  const init = node.getInitializer();
  if (!init || !TsNode.isNewExpression(init)) return undefined;
  const ctor = init.getExpression().getText();
  if (!/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(ctor)) return undefined;
  const args = init.getTypeArguments().map((t) => oneLine(t.getText()));
  return args.length > 0 ? `${ctor}<${args.join(', ')}>` : ctor;
}

/** The checker's text, anchored to the node so same-file types print without the absolute-path wrapper (#28). */
function checkerType(node: Node & Annotated): string {
  return node.getType().getText(node);
}

interface WithReturn {
  getReturnTypeNode(): Node | undefined;
  getReturnType(): Type;
}

/**
 * The declared type of a parameter, property or variable: the written
 * annotation if there is one; otherwise the checker's type, except where the
 * checker can only say `any` for a `new SomeClass<...>()` initializer.
 */
export function declaredType(node: Node & Annotated): string {
  const written = node.getTypeNode();
  if (written) return oneLine(written.getText());
  const inferred = checkerType(node);
  if (inferred === 'any') return typeFromNew(node) ?? inferred;
  return inferred;
}

/** The return type of a function or method: written if present, inferred otherwise. */
export function returnType(node: Node & WithReturn): string {
  const written = node.getReturnTypeNode();
  return written ? oneLine(written.getText()) : node.getReturnType().getText(node);
}
