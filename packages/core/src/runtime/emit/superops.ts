import type { DynamicSuperopArg, DynamicSuperopSpec } from '../../isa/dynamic-superops.js';
import { Op } from '../../isa/spec.js';

/**
 * Emits one inlined `case id:` arm per fused spec (`M3.3a`).
 *
 * Single-use intermediates live in handler-local `const _tN` temporaries so
 * hot loops avoid redundant `slots` writes/reads; physical `case` labels follow
 * the owning engine's ISA permutation when `physicalOf` is supplied.
 */
export function buildSuperopArms(
  superops: readonly DynamicSuperopSpec[] | undefined,
  used: ReadonlySet<number>,
  physicalOf: (logical: number) => number = (id) => id,
): string[] {
  if (superops === undefined) return [];
  const arms: string[] = [];
  for (const spec of superops) {
    if (!used.has(spec.id)) continue;
    arms.push(formatSuperopArm(spec, physicalOf(spec.id)));
  }
  return arms;
}

/** Arms for the subset of ids an engine actually executes. */
export function buildEngineSuperopArms(
  superops: readonly DynamicSuperopSpec[] | undefined,
  used: ReadonlySet<number>,
  physicalOf: (logical: number) => number = (id) => id,
): string[] {
  return buildSuperopArms(superops, used, physicalOf);
}

function formatSuperopArm(spec: DynamicSuperopSpec, caseId: number): string {
  const word = (index: number): string => `c[pc + ${String(index + 1)}]`;
  const read = (arg: DynamicSuperopArg): string =>
    arg.kind === 'temp' ? `_t${String(arg.index)}` : `s[${word(arg.index)}]`;
  const steps = spec.steps
    .map((step) => {
      const rhs =
        step.op === Op.MOV
          ? read(step.inputs[0]!)
          : expression(step.op, read(step.inputs[0]!), read(step.inputs[1]!));
      if (step.dst.kind === 'temp') return `const _t${String(step.dst.index)} = ${rhs};`;
      return `s[${word(step.dst.index)}] = ${rhs};`;
    })
    .join(' ');
  return `case ${String(caseId)}: { ${steps} pc += ${String(1 + spec.operands.length)}; break; }`;
}

function expression(op: number, left: string, right: string): string {
  switch (op) {
    case Op.ADD_I32:
      return `(${left} + ${right}) | 0`;
    case Op.SUB_I32:
      return `(${left} - ${right}) | 0`;
    case Op.MUL_I32:
      return `(${left} * ${right}) | 0`;
    case Op.IMUL32:
      return `Math.imul(${left}, ${right})`;
    case Op.BIT_AND:
      return `${left} & ${right}`;
    case Op.BIT_OR:
      return `${left} | ${right}`;
    case Op.BIT_XOR:
      return `${left} ^ ${right}`;
    case Op.SHL:
      return `${left} << ${right}`;
    case Op.SHR:
      return `${left} >> ${right}`;
    case Op.USHR:
      return `${left} >>> ${right}`;
    default:
      throw new RangeError(`unsupported superop step ${String(op)}`);
  }
}
