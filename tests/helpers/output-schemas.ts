/**
 * @fileoverview The numbers of an output schema as a client reads them, in JSON Schema.
 * @module tests/helpers/output-schemas
 */

import { z } from '@cyanheads/mcp-ts-core';

interface Node {
  anyOf?: Node[];
  description?: string;
  items?: Node;
  properties?: Record<string, Node>;
  type?: string;
}

/** Every numeric field by its path, with all that is said of it but the description. */
export function numbersIn(schema: z.ZodType): Record<string, Omit<Node, 'description'>> {
  const found: Record<string, Omit<Node, 'description'>> = {};
  const visit = ({ description: _said, ...node }: Node, path: string): void => {
    if (node.type === 'integer' || node.type === 'number') found[path] = node;
    if (node.items) visit(node.items, path);
    for (const arm of node.anyOf ?? []) visit(arm, path);
    for (const [name, field] of Object.entries(node.properties ?? {})) {
      visit(field, path ? `${path}.${name}` : name);
    }
  };
  visit(z.toJSONSchema(schema, { io: 'output' }) as Node, '');
  return found;
}

const plain = (type: 'integer' | 'number', paths: readonly string[]) =>
  Object.fromEntries(paths.map((path) => [path, { type }]));

/** What {@link numbersIn} gives for whole numbers of any size. */
export const plainIntegers = (...paths: readonly string[]) => plain('integer', paths);

/** The same for numbers that may have a fraction. */
export const plainNumbers = (...paths: readonly string[]) => plain('number', paths);
