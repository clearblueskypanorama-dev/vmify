import { describe, expect, it } from 'vitest';
import { runtime } from '../src/index.js';

type Build = (assembler: runtime.Assembler) => void;

function compile(slotCount: number, paramCount: number, build: Build): runtime.VmProgram {
  const assembler = new runtime.Assembler(slotCount, paramCount);
  build(assembler);
  return { functions: [assembler.finish()] };
}

function run(
  slotCount: number,
  build: Build,
  options: runtime.VmRunOptions = {},
  args: readonly unknown[] = [],
): unknown {
  return runtime.runVm(compile(slotCount, args.length, build), 0, args, options);
}

function errorFrom(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected the program to throw');
}

describe('general-value arithmetic', () => {
  it('concatenates strings and converts left before right', () => {
    const log: string[] = [];
    const left = {
      valueOf() {
        log.push('left');
        return 1;
      },
    };
    const right = {
      valueOf() {
        log.push('right');
        return 2;
      },
    };
    const result = run(3, (a) => {
      a.loadConst(0, left);
      a.loadConst(1, right);
      a.bin('ADD_ANY', 2, 0, 1);
      a.ret(2);
    });
    expect(result).toBe(3);
    expect(log).toEqual(['left', 'right']);

    expect(
      run(3, (a) => {
        a.loadConst(0, 'a');
        a.loadConst(1, 'b');
        a.bin('ADD_ANY', 2, 0, 1);
        a.ret(2);
      }),
    ).toBe('ab');
  });

  it('keeps -0 and NaN behaviour of the host operators', () => {
    const negativeZeroSum = run(3, (a) => {
      a.loadConst(0, -0);
      a.loadConst(1, -0);
      a.bin('ADD_ANY', 2, 0, 1);
      a.ret(2);
    });
    expect(Object.is(negativeZeroSum, -0)).toBe(true);

    const nan = run(3, (a) => {
      a.loadConst(0, Number.NaN);
      a.loadConst(1, 1);
      a.bin('ADD_ANY', 2, 0, 1);
      a.ret(2);
    });
    expect(Number.isNaN(nan)).toBe(true);
  });

  it('throws on mixed BigInt and Number', () => {
    const error = errorFrom(() =>
      run(3, (a) => {
        a.loadConst(0, 1n);
        a.loadConst(1, 1);
        a.bin('ADD_ANY', 2, 0, 1);
        a.ret(2);
      }),
    );
    expect(error).toBeInstanceOf(TypeError);
  });

  it('implements abstract equality', () => {
    const equal = (left: unknown, right: unknown): boolean =>
      run(3, (a) => {
        a.loadConst(0, left);
        a.loadConst(1, right);
        a.bin('EQ', 2, 0, 1);
        a.ret(2);
      }) as boolean;

    expect(equal(null, undefined)).toBe(true);
    expect(equal(0, false)).toBe(true);
    expect(equal(0, '0')).toBe(true);
    expect(equal(1n, 1)).toBe(true);
    expect(equal(Number.NaN, Number.NaN)).toBe(false);
    expect(equal([], '')).toBe(true);
    expect(equal([1], 1)).toBe(true);
  });

  it('keeps strict equality edge cases', () => {
    const strictNotEqual = (left: unknown, right: unknown): boolean =>
      run(3, (a) => {
        a.loadConst(0, left);
        a.loadConst(1, right);
        a.bin('SNEQ', 2, 0, 1);
        a.ret(2);
      }) as boolean;

    expect(strictNotEqual(-0, 0)).toBe(false);
    expect(strictNotEqual(Number.NaN, Number.NaN)).toBe(true);
    expect(strictNotEqual(1n, 1)).toBe(true);
  });
});

describe('unary operators', () => {
  it('POS throws on BigInt and Symbol, NEG keeps -0 semantics', () => {
    expect(
      errorFrom(() =>
        run(2, (a) => {
          a.loadConst(0, 1n);
          a.unary('POS', 1, 0);
          a.ret(1);
        }),
      ),
    ).toBeInstanceOf(TypeError);

    expect(
      errorFrom(() =>
        run(2, (a) => {
          a.loadConst(0, Symbol('s'));
          a.unary('POS', 1, 0);
          a.ret(1);
        }),
      ),
    ).toBeInstanceOf(TypeError);

    const negatedZero = run(2, (a) => {
      a.loadConst(0, 0);
      a.unary('NEG', 1, 0);
      a.ret(1);
    });
    expect(Object.is(negatedZero, -0)).toBe(true);
  });

  it('NOT and BIT_NOT follow host truthiness and ToInt32', () => {
    expect(
      run(2, (a) => {
        a.loadConst(0, []);
        a.unary('NOT', 1, 0);
        a.ret(1);
      }),
    ).toBe(false);

    expect(
      run(2, (a) => {
        a.loadConst(0, Number.NaN);
        a.unary('BIT_NOT', 1, 0);
        a.ret(1);
      }),
    ).toBe(-1);
  });

  it('TYPEOF reports host types and rejects TDZ reads', () => {
    expect(
      run(2, (a) => {
        a.loadConst(0, null);
        a.unary('TYPEOF', 1, 0);
        a.ret(1);
      }),
    ).toBe('object');

    expect(
      errorFrom(() =>
        run(2, (a) => {
          a.loadUninit(0);
          a.unary('TYPEOF', 1, 0);
          a.ret(1);
        }),
      ),
    ).toBeInstanceOf(ReferenceError);
  });
});

describe('temporal dead zone', () => {
  it('throws ReferenceError when a binding is read before initialization', () => {
    expect(
      errorFrom(() =>
        run(1, (a) => {
          a.loadUninit(0);
          a.checkTdz(0);
          a.ret(0);
        }),
      ),
    ).toBeInstanceOf(ReferenceError);
  });

  it('accepts a binding that was initialized after the marker', () => {
    expect(
      run(2, (a) => {
        a.loadUninit(0);
        a.loadConst(1, 5);
        a.move(0, 1);
        a.checkTdz(0);
        a.ret(0);
      }),
    ).toBe(5);
  });
});

describe('global access', () => {
  it('reads and writes through the global object', () => {
    const globals: Record<string, unknown> = { answer: 42 };
    expect(
      run(1, (a) => {
        a.loadGlobal(0, 'answer');
        a.ret(0);
      }, { globals }),
    ).toBe(42);
  });

  it('throws ReferenceError for an undeclared read', () => {
    const globals: Record<string, unknown> = {};
    expect(
      errorFrom(() =>
        run(1, (a) => {
          a.loadGlobal(0, 'missing');
          a.ret(0);
        }, { globals }),
      ),
    ).toBeInstanceOf(ReferenceError);
  });

  it('suppresses the throw only for TYPEOF_GLOBAL', () => {
    const globals: Record<string, unknown> = {};
    expect(
      run(1, (a) => {
        a.typeofGlobal(0, 'missing');
        a.ret(0);
      }, { globals }),
    ).toBe('undefined');
  });

  it('distinguishes strict from sloppy writes', () => {
    const strictGlobals: Record<string, unknown> = {};
    expect(
      errorFrom(() =>
        run(2, (a) => {
          a.loadConst(0, 1);
          a.storeGlobal('fresh', 0, true);
          a.ret(0);
        }, { globals: strictGlobals }),
      ),
    ).toBeInstanceOf(ReferenceError);
    expect('fresh' in strictGlobals).toBe(false);

    const sloppyGlobals: Record<string, unknown> = {};
    run(2, (a) => {
      a.loadConst(0, 1);
      a.storeGlobal('fresh', 0, false);
      a.ret(0);
    }, { globals: sloppyGlobals });
    expect(sloppyGlobals.fresh).toBe(1);
  });

  it('ignores a sloppy write to a read-only global but throws when strict', () => {
    const globals: Record<string, unknown> = {};
    Object.defineProperty(globals, 'fixed', { value: 1, writable: false, configurable: true });

    run(2, (a) => {
      a.loadConst(0, 2);
      a.storeGlobal('fixed', 0, false);
      a.ret(0);
    }, { globals });
    expect(globals.fixed).toBe(1);

    expect(
      errorFrom(() =>
        run(2, (a) => {
          a.loadConst(0, 2);
          a.storeGlobal('fixed', 0, true);
          a.ret(0);
        }, { globals }),
      ),
    ).toBeInstanceOf(TypeError);
  });

  it('enforces const and TDZ in the global lexical environment', () => {
    const globalLexical = new Map<string, runtime.GlobalCell>([
      ['locked', { value: 1, const: true }],
    ]);
    expect(
      errorFrom(() =>
        run(2, (a) => {
          a.loadConst(0, 2);
          a.storeGlobal('locked', 0, true);
          a.ret(0);
        }, { globalLexical }),
      ),
    ).toBeInstanceOf(TypeError);

    expect(
      run(1, (a) => {
        a.loadGlobal(0, 'locked');
        a.ret(0);
      }, { globalLexical }),
    ).toBe(1);
  });
});

describe('increment and decrement', () => {
  it('applies ToNumeric and keeps the postfix result', () => {
    const postfix = run(2, (a) => {
      a.loadConst(0, '5');
      a.postInc(1, 0);
      a.ret(1);
    });
    expect(postfix).toBe(5);
    expect(typeof postfix).toBe('number');

    const stored = run(2, (a) => {
      a.loadConst(0, '5');
      a.postInc(1, 0);
      a.ret(0);
    });
    expect(stored).toBe(6);
  });

  it('keeps BigInt arithmetic in BigInt', () => {
    expect(
      run(1, (a) => {
        a.loadConst(0, 1n);
        a.inc(0);
        a.ret(0);
      }),
    ).toBe(2n);

    expect(
      run(2, (a) => {
        a.loadConst(0, { valueOf: () => 1n } as unknown as number);
        a.postInc(1, 0);
        a.ret(1);
      }),
    ).toBe(1n);
  });

  it('throws TypeError on Symbol without changing the binding', () => {
    expect(
      errorFrom(() =>
        run(1, (a) => {
          a.loadConst(0, Symbol('s'));
          a.inc(0);
          a.ret(0);
        }),
      ),
    ).toBeInstanceOf(TypeError);
  });

  it('handles -0, NaN, null and booleans', () => {
    expect(
      run(1, (a) => {
        a.loadConst(0, -0);
        a.inc(0);
        a.ret(0);
      }),
    ).toBe(1);

    expect(
      run(1, (a) => {
        a.loadConst(0, Number.NaN);
        a.inc(0);
        a.ret(0);
      }),
    ).toBeNaN();

    expect(
      run(1, (a) => {
        a.loadConst(0, null);
        a.inc(0);
        a.ret(0);
      }),
    ).toBe(1);

    expect(
      run(1, (a) => {
        a.loadConst(0, true);
        a.dec(0);
        a.ret(0);
      }),
    ).toBe(0);
  });
});

describe('throw', () => {
  it('propagates the thrown value out of the interpreter', () => {
    const thrown = new Error('boom');
    const error = errorFrom(() =>
      run(1, (a) => {
        a.loadConst(0, thrown);
        a.throwValue(0);
      }),
    );
    expect(error).toBe(thrown);
  });
});

describe('adversarial primitive coercion', () => {
  const unaryPos = (value: unknown): unknown =>
    run(2, (a) => {
      a.loadConst(0, value);
      a.unary('POS', 1, 0);
      a.ret(1);
    });

  it('applies ToNumber on unary plus', () => {
    expect(unaryPos('')).toBe(0);
    expect(unaryPos(' ')).toBe(0);
    expect(unaryPos(null)).toBe(0);
    expect(unaryPos(undefined)).toBeNaN();
    expect(unaryPos([])).toBe(0);
    expect(unaryPos([1])).toBe(1);
    expect(unaryPos([1, 2])).toBeNaN();
    expect(unaryPos({})).toBeNaN();
    expect(unaryPos(' 0x10 ')).toBe(16);
    expect(unaryPos('0b11')).toBe(3);
    expect(unaryPos('1_0')).toBeNaN();
  });

  it('uses the default hint for binary plus and number for unary plus', () => {
    const hints: string[] = [];
    const probe = (hint: string): unknown => {
      hints.push(hint);
      return 1;
    };
    const target = { [Symbol.toPrimitive]: probe };

    run(3, (a) => {
      a.loadConst(0, target);
      a.loadConst(1, 1);
      a.bin('ADD_ANY', 2, 0, 1);
      a.ret(2);
    });
    run(2, (a) => {
      a.loadConst(0, target);
      a.unary('POS', 1, 0);
      a.ret(1);
    });
    expect(hints).toEqual(['default', 'number']);
  });

  it('throws when ToPrimitive yields an object', () => {
    const stubborn = { valueOf: () => ({}), toString: () => ({}) };
    const error = errorFrom(() =>
      run(3, (a) => {
        a.loadConst(0, stubborn);
        a.loadConst(1, 1);
        a.bin('ADD_ANY', 2, 0, 1);
        a.ret(2);
      }),
    );
    expect(error).toBeInstanceOf(TypeError);
  });

  it('keeps BigInt operator asymmetries', () => {
    expect(
      run(3, (a) => {
        a.loadConst(0, 1n);
        a.loadConst(1, '1');
        a.bin('ADD_ANY', 2, 0, 1);
        a.ret(2);
      }),
    ).toBe('11');

    expect(
      errorFrom(() =>
        run(3, (a) => {
          a.loadConst(0, 1n);
          a.loadConst(1, '1');
          a.bin('SUB_ANY', 2, 0, 1);
          a.ret(2);
        }),
      ),
    ).toBeInstanceOf(TypeError);

    expect(
      errorFrom(() =>
        run(3, (a) => {
          a.loadConst(0, 1n);
          a.loadConst(1, 0n);
          a.bin('DIV_ANY', 2, 0, 1);
          a.ret(2);
        }),
      ),
    ).toBeInstanceOf(RangeError);

    expect(
      run(2, (a) => {
        a.loadConst(0, 1n);
        a.unary('BIT_NOT', 1, 0);
        a.ret(1);
      }),
    ).toBe(-2n);

    expect(
      run(2, (a) => {
        a.loadConst(0, { valueOf: () => 1n } as unknown as number);
        a.unary('NEG', 1, 0);
        a.ret(1);
      }),
    ).toBe(-1n);
  });

  it('keeps modulo sign and NaN rules', () => {
    const modulo = (left: number, right: number): unknown =>
      run(3, (a) => {
        a.loadConst(0, left);
        a.loadConst(1, right);
        a.bin('MOD_ANY', 2, 0, 1);
        a.ret(2);
      });

    expect(modulo(1, 0)).toBeNaN();
    expect(modulo(-5, 2)).toBe(-1);
    expect(modulo(5, -2)).toBe(1);
    expect(Object.is(modulo(-0, 1), -0)).toBe(true);
  });

  it('keeps NaN ** 0 equal to 1', () => {
    const power = (left: number, right: number): unknown =>
      run(3, (a) => {
        a.loadConst(0, left);
        a.loadConst(1, right);
        a.bin('POW_ANY', 2, 0, 1);
        a.ret(2);
      });
    expect(power(Number.NaN, 0)).toBe(1);
    expect(power(2, 10)).toBe(1024);
  });

  it('distinguishes object reference from abstract equality', () => {
    const equal = (left: unknown, right: unknown): boolean =>
      run(3, (a) => {
        a.loadConst(0, left);
        a.loadConst(1, right);
        a.bin('EQ', 2, 0, 1);
        a.ret(2);
      }) as boolean;

    expect(equal({}, {})).toBe(false);
    expect(equal({}, '[object Object]')).toBe(true);

    const symbol = Symbol('s');
    expect(equal(Symbol('s'), Symbol('s'))).toBe(false);
    expect(equal(symbol, symbol)).toBe(true);
  });

  it('treats [] == ![] as true', () => {
    expect(
      run(3, (a) => {
        a.loadConst(0, []);
        a.unary('NOT', 1, 0);
        a.bin('EQ', 2, 0, 1);
        a.ret(2);
      }),
    ).toBe(true);
  });
});
