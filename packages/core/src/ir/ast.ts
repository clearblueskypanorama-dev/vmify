export type AstNode = { type: string } & Record<string, unknown>;

export function asNode(value: unknown): AstNode | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as { type?: unknown };
  return typeof candidate.type === 'string' ? (value as AstNode) : undefined;
}

export function asNodes(value: unknown): AstNode[] {
  if (!Array.isArray(value)) return [];
  const nodes: AstNode[] = [];
  for (const entry of value) {
    const node = asNode(entry);
    if (node !== undefined) nodes.push(node);
  }
  return nodes;
}

export function startOf(node: AstNode): number {
  return typeof node.start === 'number' ? node.start : 0;
}
