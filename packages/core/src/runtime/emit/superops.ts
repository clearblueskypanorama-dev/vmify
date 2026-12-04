import type { DynamicSuperopSpec } from '../../isa/dynamic-superops.js';
import { Op } from '../../isa/spec.js';

/**
 * Emits one inlined `case id:` arm per fused spec (`M3.3a`).
 *
 * The operand list is positional (`steps[].args` index into it), so the arm
 * reads every word once and applies the steps in order with canonical `Int32`
 * semantics.
 */
export function buildSuperopArms(
  superops: readonly DynamicSuperopSpec[] | undefined,
  used: ReadonlySet<number>,
): string[] {
  if (superops === undefined) return [];
  const arms: string[] = [];
  for (const spec of superops) {
    if (!used.has(spec.id)) continue;
    arms.push(formatSuperopArm(spec));
  }
  return arms;
}

/** Arms for the subset of ids an engine actually executes. */
export function buildEngineSuperopArms(
  superops: readonly DynamicSuperopSpec[] | undefined,
  used: ReadonlySet<number>,
): string[] {
  return buildSuperopArms(superops, used);
}


function formatSuperopArm(spec: DynamicSuperopSpec): string {
  const word = (index: number): string => `c[pc + ${String(index + 1)}]`;
  const steps = spec.steps
    .map((step) => {
      const dst = word(step.args[0]!);
      const a = word(step.args[1]!);
      if (step.op === Op.MOV) return `s[${dst}] = s[${a}];`;
      const b = word(step.args[2]!);
      return `s[${dst}] = ${expression(step.op, `s[${a}]`, `s[${b}]`)};`;
    })
    .join(' ');
  return `case ${String(spec.id)}: { ${steps} pc += ${String(1 + spec.operands.length)}; break; }`;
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
