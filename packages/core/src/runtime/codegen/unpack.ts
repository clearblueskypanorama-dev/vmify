import {
  FLAG_ARROW,
  FLAG_ASYNC,
  FLAG_CHAOS,
  FLAG_ENGINE,
  FLAG_EXPECTED_HASH,
  FLAG_NODES,
  FLAG_ROOT_KEY,
  NODE_FLAG_DIGEST,
  NODE_FLAG_ENGINE,
  NODE_FLAG_PERMUTATION,
  NODE_FLAG_QUIESCENT,
  NODE_FLAG_ROLLING,
  NODE_FLAG_SEALED,
  TAG_BIGINT,
  TAG_BLINDED_STRING,
  TAG_BLINDED_STRING_WTF8,
  TAG_FALSE,
  TAG_NULL,
  TAG_NUMBER,
  TAG_PALETTE_STRING,
  TAG_STRING,
  TAG_TRUE,
  TAG_UNDEFINED,
  WIRE_VERSION,
} from '../../pack/wire.js';
import type { StringBlindingMode } from '../../pack/blind.js';
import type { JsExpr, JsStmt, SymId } from '../../js-ast/nodes.js';
import type { RuntimeBuildContext, RuntimeHelperGroupDef } from '../../js-ast/context.js';
import { js } from '../../js-ast/builders.js';
import {
  HELPER_B64_DECODE,
  HELPER_UTF16_DECODE,
  HELPER_WTF8_DECODE,
  HELPER_XOR_STREAM,
} from '../../codec/runtime-helpers.js';

/**
 * Synchronous `PackedProgram` decoder (`V2-7.3`).
 *
 * The wire format mirrors `pack/serialize.ts`; the field and flag constants come
 * from `pack/wire.ts` (`docs/IR.md` §4.10) so the two readers cannot drift on bit
 * assignments. The LZSS stage is only included when `compressed` is true
 * (`BENCH_GATES.md` §3.1).
 *
 * `chaos` gates the `rq` table and the `x` field; `nodePool` gates the sealed
 * node flag. Both stay off for `fast` so its packed output keeps a minimal
 * decoder. The helper is declared as a pre-table group because `P` is built by
 * calling it before the runtime-stage helpers exist.
 */

export interface UnpackOptions {
  readonly compressed: boolean;
  readonly chaos?: boolean;
  readonly nodePool?: boolean;
  readonly stringBlinding?: StringBlindingMode;
  readonly perCall?: boolean;
  /** Read `fn.rk` and `NODE_FLAG_ROLLING` (`V2-8c`); keeps frozen bundles lean. */
  readonly rolling?: boolean;
  /** Read `NODE_FLAG_QUIESCENT` hot-slot lists (`V2-8e`). */
  readonly quiescent?: boolean;
  /** Pure-JS byte/float decoding for the security core (`V2-8a`). */
  readonly zeroIntrinsicCore?: boolean;
  /** Capture `BigInt`/`RegExp` once at boot (`V2-8a` Tier B). */
  readonly captureIntrinsics?: boolean;
  /** Palette chars for `TAG_PALETTE_STRING` records (`V2-8c`). */
  readonly palette?: string;
}

const { id, lit, bin, un, cond, call, prop, index, array, object, assign, ret, throwStmt, ifStmt, whileStmt, forRange, forInf, newExpr } = js;

const void0 = (): JsExpr => un('void', lit(0));

export function unpackHelper(
  options: UnpackOptions,
): RuntimeHelperGroupDef<{ readonly fn: SymId }> {
  return {
    id: 'unpack',
    stage: 'pre-table',
    build(ctx) {
      const fresh = (hint: string): SymId => ctx.freshSym(hint);
      const decl = (
        sym: SymId,
        init?: JsExpr,
        declKind: 'const' | 'let' = 'const',
      ): JsStmt =>
        declKind === 'let' ? js.letDecl(sym, init) : js.constDecl(sym, init);
      const set = (
        target: JsExpr,
        value: JsExpr,
        op: '=' | '+=' | '-=' | '|=' | '^=' = '=',
      ): JsStmt => js.assignStmt(target, value, op);
      const step = (sym: SymId): JsExpr => assign(id(sym), lit(1), '+=');
      const increment = (sym: SymId, amount: number): JsStmt =>
        set(id(sym), lit(amount), '+=');
      const zero = options.zeroIntrinsicCore === true;
      const records = options.palette !== undefined;
      const push = (target: SymId, value: JsExpr): JsStmt =>
        zero
          ? set(index(id(target), prop(id(target), 'length')), value)
          : js.exprStmt(call(prop(id(target), 'push'), [value]));
      const copyInto = (target: SymId, source: JsExpr): JsStmt[] => {
        const j = fresh('j');
        return [
          forRange(
            j,
            lit(0),
            bin('<', id(j), prop(source, 'length')),
            step(j),
            [set(index(id(target), id(j)), index(source, id(j)))],
          ),
        ];
      };

      const b64 = ctx.useHelper(HELPER_B64_DECODE);
      const xor = ctx.useHelper(HELPER_XOR_STREAM);
      const bigintRef: JsExpr =
        zero && options.captureIntrinsics === true
          ? { kind: 'id', sym: ctx.captureIntrinsic(['BigInt']) }
          : global('BigInt');
      const regexpRef: JsExpr =
        zero && options.captureIntrinsics === true
          ? { kind: 'id', sym: ctx.captureIntrinsic(['RegExp']) }
          : global('RegExp');
      const stringDecode =
        options.stringBlinding === undefined || options.palette !== undefined
          ? undefined
          : ctx.useHelper(
              options.stringBlinding === 'utf16' ? HELPER_UTF16_DECODE : HELPER_WTF8_DECODE,
            );

      const u = fresh('u');
      const s = fresh('s');
      const key = fresh('key');
      const b = fresh('b');
      const src = fresh('src');
      const p = fresh('p');
      const body: JsStmt[] = [
        decl(b, call(id(b64), [id(s)])),
        js.exprStmt(call(id(xor), [id(b), id(key), lit(1831565813)])),
        ...(zero
          ? [
              decl(
                src,
                newExpr(global('Uint8Array'), [prop(id(b), 'length')]),
                'let',
              ),
              ...copyInto(src, id(b)),
            ]
          : [decl(src, call(prop(global('Uint8Array'), 'from'), [id(b)]), 'let')]),
      ];

      if (options.compressed) body.push(...lzss());

      body.push(decl(p, lit(0), 'let'));

      const rv = fresh('rv');
      body.push(decl(rv, js.fn([], readVarint(), { isArrow: true })));

      const rs = fresh('rs');
      body.push(decl(rs, js.fn([], readString(rv), { isArrow: true })));

      const rc = fresh('rc');
      body.push(
        decl(
          rc,
          js.fn(
            [],
            readConstants(
              rs,
              rv,
              stringDecode,
              options.palette === undefined ? options.stringBlinding : undefined,
              options.perCall === true,
              records,
            ),
            { isArrow: true },
          ),
        ),
      );

      const rcode = fresh('rcode');
      body.push(decl(rcode, js.fn([], readCode(rv), { isArrow: true })));

      const rb = fresh('rb');
      body.push(decl(rb, js.fn([], readBlock(rv), { isArrow: true })));

      const rh = fresh('rh');
      body.push(decl(rh, js.fn([], readHandler(rv), { isArrow: true })));

      const rn = fresh('rn');
      body.push(
        decl(rn, js.fn([], readNode(rv, rc, rcode, rb, rh, options.nodePool === true, options.rolling === true, options.quiescent === true), { isArrow: true })),
      );

      let rq: SymId | undefined;
      let rqKey: SymId | undefined;
      if (options.chaos === true) {
        rq = fresh('rq');
        body.push(decl(rq, js.fn([], readChaos(rv, false), { isArrow: true })));
        if (options.rolling === true) {
          rqKey = fresh('rqk');
          body.push(decl(rqKey, js.fn([], readChaos(rv, true), { isArrow: true })));
        }
      }

      const rf = fresh('rf');
      body.push(
        decl(
          rf,
          js.fn(
            [],
            readFunction(
              rv,
              rc,
              rcode,
              rb,
              rh,
              rn,
              rq,
              rqKey,
              options.chaos === true,
              options.rolling === true,
            ),
            { isArrow: true },
          ),
        ),
      );

      const fc = fresh('fc');
      const fs = fresh('fs');
      const i = fresh('i');
      body.push(
        ifStmt(bin('!==', call(id(rv)), lit(WIRE_VERSION)), [
          throwStmt(newExpr(global('RangeError'), [lit('unsupported packed version')])),
        ]),
        decl(fc, call(id(rv))),
        decl(fs, array([])),
        forRange(i, lit(0), bin('<', id(i), id(fc)), step(i), [push(fs, call(id(rf)))]),
        ret(id(fs)),
      );

      return {
        exports: { fn: u },
        stmts: [decl(u, js.fn([s, key], body, { isArrow: true }))],
      };

      function lzss(): JsStmt[] {
        const o = fresh('o');
        const i = fresh('i');
        const f = fresh('f');
        const k = fresh('k');
        const lo = fresh('lo');
        const hi = fresh('hi');
        const off = fresh('off');
        const len = fresh('len');
        const j = fresh('j');
        return [
          decl(o, array([])),
          decl(i, lit(0), 'let'),
          whileStmt(bin('<', id(i), prop(id(src), 'length')), [
            decl(f, index(id(src), id(i))),
            increment(i, 1),
            forRange(
              k,
              lit(0),
              bin('&&', bin('<', id(k), lit(8)), bin('<', id(i), prop(id(src), 'length'))),
              step(k),
              [
                ifStmt(bin('&', id(f), bin('<<', lit(1), id(k))), [
                  push(o, index(id(src), id(i))),
                  increment(i, 1),
                ], [
                  decl(lo, index(id(src), id(i))),
                  increment(i, 1),
                  decl(hi, index(id(src), id(i))),
                  increment(i, 1),
                  decl(off, bin('|', id(lo), bin('<<', bin('>>', id(hi), lit(4)), lit(8)))),
                  decl(len, bin('+', bin('&', id(hi), lit(15)), lit(3))),
                  forRange(j, lit(0), bin('<', id(j), id(len)), step(j), [
                    push(o, index(id(o), bin('-', prop(id(o), 'length'), id(off)))),
                  ]),
                ]),
              ],
            ),
          ]),
          zero
            ? set(id(src), newExpr(global('Uint8Array'), [prop(id(o), 'length')]))
            : js.exprStmt(assign(id(src), call(prop(global('Uint8Array'), 'from'), [id(o)]))),
          ...(zero ? copyInto(src, id(o)) : []),
        ];
      }

      function readVarint(): JsStmt[] {
        const x = fresh('x');
        const sh = fresh('sh');
        const c = fresh('c');
        return [
          decl(x, lit(0), 'let'),
          decl(sh, lit(0), 'let'),
          forInf([
            decl(c, index(id(src), id(p))),
            increment(p, 1),
            set(id(x), bin('<<', bin('&', id(c), lit(127)), id(sh)), '|='),
            ifStmt(un('!', bin('&', id(c), lit(128))), [ret(bin('>>>', id(x), lit(0)))]),
            set(id(sh), lit(7), '+='),
          ]),
        ];
      }

      function readString(readVarintSym: SymId): JsStmt[] {
        const n = fresh('n');
        const a = fresh('a');
        const i = fresh('i');
        if (zero) {
          const fromCharCode = ctx.captureIntrinsic(['String', 'fromCharCode']);
          const o = fresh('o');
          return [
            decl(n, call(id(readVarintSym))),
            decl(o, lit(''), 'let'),
            forRange(i, lit(0), bin('<', id(i), id(n)), step(i), [
              js.assignStmt(
                id(o),
                call(id(fromCharCode), [call(id(readVarintSym))]),
                '+=',
              ),
            ]),
            ret(id(o)),
          ];
        }
        return [
          decl(n, call(id(readVarintSym))),
          decl(a, array([])),
          forRange(i, lit(0), bin('<', id(i), id(n)), step(i), [
            push(a, call(prop(global('String'), 'fromCharCode'), [call(id(readVarintSym))])),
          ]),
          ret(call(prop(id(a), 'join'), [lit('')])),
        ];
      }

      function readConstants(
        rsSym: SymId,
        rvSym: SymId,
        decode: SymId | undefined,
        mode: StringBlindingMode | undefined,
        perCall: boolean,
        records: boolean,
      ): JsStmt[] {
        const n = fresh('n');
        const a = fresh('a');
        const i = fresh('i');
        const t = fresh('t');
        const entries: { tag: number; stmts: JsStmt[] }[] = [
          { tag: TAG_UNDEFINED, stmts: [push(a, void0())] },
          { tag: TAG_NULL, stmts: [push(a, lit(null))] },
          { tag: TAG_FALSE, stmts: [push(a, lit(false))] },
          { tag: TAG_TRUE, stmts: [push(a, lit(true))] },
          { tag: TAG_NUMBER, stmts: readNumber(a) },
          { tag: TAG_STRING, stmts: [push(a, call(id(rsSym)))] },
        ];
        if (decode !== undefined && mode !== undefined) {
          const tag = mode === 'utf16' ? TAG_BLINDED_STRING : TAG_BLINDED_STRING_WTF8;
          entries.push({
            tag,
            stmts: perCall ? readBlindedPerCall(a, rvSym) : readBlinded(a, rvSym, decode),
          });
        }
        if (records) {
          entries.push({
            tag: TAG_PALETTE_STRING,
            stmts: perCall ? readBlindedPerCall(a, rvSym) : readPalette(a, rvSym),
          });
        }
        entries.push({ tag: TAG_BIGINT, stmts: [push(a, call(bigintRef, [call(id(rsSym))]))] });

        let chain: JsStmt[] = [
          push(a, newExpr(regexpRef, [call(id(rsSym)), call(id(rsSym))])),
        ];
        for (let index = entries.length - 1; index >= 0; index--) {
          const entry = entries[index]!;
          chain = [ifStmt(bin('===', id(t), lit(entry.tag)), entry.stmts, chain)];
        }

        return [
          decl(n, call(id(rvSym))),
          decl(a, array([])),
          forRange(i, lit(0), bin('<', id(i), id(n)), step(i), [
            decl(t, index(id(src), id(p))),
            increment(p, 1),
            ...chain,
          ]),
          ret(id(a)),
        ];
      }

      function readNumber(a: SymId): JsStmt[] {
        const d = fresh('d');
        if (!zero) {
          return [
            decl(
              d,
              newExpr(global('DataView'), [
                prop(id(src), 'buffer'),
                bin('+', prop(id(src), 'byteOffset'), id(p)),
                lit(8),
              ]),
            ),
            push(a, call(prop(id(d), 'getFloat64'), [lit(0), lit(true)])),
            increment(p, 8),
          ];
        }
        const byte = (offset: number): JsExpr =>
          index(id(src), bin('+', id(p), lit(offset)));
        const lo = fresh('lo');
        const hi = fresh('hi');
        const sign = fresh('sgn');
        const exp = fresh('exp');
        const mant = fresh('man');
        const v = fresh('num');
        const word = (base: number): JsExpr =>
          bin(
            '>>>',
            bin(
              '|',
              bin(
                '|',
                bin('|', byte(base), bin('<<', byte(base + 1), lit(8))),
                bin('<<', byte(base + 2), lit(16)),
              ),
              bin('<<', byte(base + 3), lit(24)),
            ),
            lit(0),
          );
        const signed = (magnitude: JsExpr): JsExpr =>
          cond(bin('===', id(sign), lit(1)), un('-', magnitude), magnitude);
        return [
          decl(lo, word(0)),
          decl(hi, word(4)),
          decl(sign, bin('>>>', id(hi), lit(31))),
          decl(exp, bin('&', bin('>>>', id(hi), lit(20)), lit(0x7ff))),
          decl(
            mant,
            bin(
              '+',
              bin('*', bin('&', id(hi), lit(0xfffff)), lit(4294967296)),
              id(lo),
            ),
          ),
          decl(v, lit(0), 'let'),
          ifStmt(bin('===', id(exp), lit(0x7ff)), [
            set(
              id(v),
              cond(
                bin('===', id(mant), lit(0)),
                signed(lit(Infinity)),
                lit(NaN),
              ),
            ),
          ], [
            ifStmt(bin('===', id(exp), lit(0)), [
              set(
                id(v),
                signed(bin('*', id(mant), bin('**', lit(2), lit(-1074)))),
              ),
            ], [
              set(
                id(v),
                signed(
                  bin(
                    '*',
                    bin(
                      '+',
                      lit(1),
                      bin('/', id(mant), lit(4503599627370496)),
                    ),
                    bin('**', lit(2), bin('-', id(exp), lit(1023))),
                  ),
                ),
              ),
            ]),
          ]),
          push(a, id(v)),
          increment(p, 8),
        ];
      }

      function readBlinded(a: SymId, rvSym: SymId, decode: SymId): JsStmt[] {
        const ms = fresh('ms');
        const bl = fresh('bl');
        const bb = fresh('bb');
        const k = fresh('k');
        return [
          decl(ms, maskedValue()),
          increment(p, 4),
          decl(bl, call(id(rvSym))),
          decl(bb, array([])),
          forRange(k, lit(0), bin('<', id(k), id(bl)), step(k), [
            push(bb, index(id(src), id(p))),
            increment(p, 1),
          ]),
          js.exprStmt(call(id(xor), [id(bb), id(ms), lit(0x6d2b79f5)])),
          push(a, call(id(decode), [id(bb)])),
        ];
      }

      function readPalette(a: SymId, rvSym: SymId): JsStmt[] {
        // `V2-8c` c-3: keep the masked record; the register runtime decodes it
        // through `_rc` and memoizes the text on first read.
        const ms = fresh('ms');
        const bl = fresh('bl');
        const bb = fresh('bb');
        const k = fresh('k');
        return [
          decl(ms, maskedValue()),
          increment(p, 4),
          decl(bl, call(id(rvSym))),
          decl(bb, newExpr(global('Uint8Array'), [id(bl)])),
          forRange(k, lit(0), bin('<', id(k), id(bl)), step(k), [
            set(index(id(bb), id(k)), index(id(src), id(p))),
            increment(p, 1),
          ]),
          push(
            a,
            object([
              { key: 'z', value: lit(1) },
              { key: 'm', value: bin('>>>', id(ms), lit(0)) },
              { key: 'b', value: id(bb) },
            ]),
          ),
        ];
      }

      function readBlindedPerCall(a: SymId, rvSym: SymId): JsStmt[] {
        const ms = fresh('ms');
        const bl = fresh('bl');
        const mb = fresh('mb');
        const k = fresh('k');
        return [
          decl(ms, maskedValue()),
          increment(p, 4),
          decl(bl, call(id(rvSym))),
          decl(mb, newExpr(global('Uint8Array'), [id(bl)])),
          forRange(k, lit(0), bin('<', id(k), id(bl)), step(k), [
            set(index(id(mb), id(k)), index(id(src), id(p))),
            increment(p, 1),
          ]),
          push(
            a,
            object([
              { key: 'z', value: lit(1) },
              { key: 'm', value: bin('>>>', id(ms), lit(0)) },
              { key: 'b', value: id(mb) },
            ]),
          ),
        ];
      }

      function maskedValue(): JsExpr {
        const byte = (offset: number): JsExpr =>
          offset === 0 ? index(id(src), id(p)) : index(id(src), bin('+', id(p), lit(offset)));
        let value = byte(0);
        value = bin('|', value, bin('<<', byte(1), lit(8)));
        value = bin('|', value, bin('<<', byte(2), lit(16)));
        value = bin('|', value, bin('<<', byte(3), lit(24)));
        return bin('>>>', value, lit(0));
      }

      function readCode(rvSym: SymId): JsStmt[] {
        const n = fresh('n');
        const a = fresh('a');
        const i = fresh('i');
        return [
          decl(n, call(id(rvSym))),
          decl(a, newExpr(global('Uint16Array'), [id(n)])),
          forRange(i, lit(0), bin('<', id(i), id(n)), step(i), [
            set(index(id(a), id(i)), call(id(rvSym))),
          ]),
          ret(id(a)),
        ];
      }

      function readBlock(rvSym: SymId): JsStmt[] {
        const n = fresh('n');
        const a = fresh('a');
        const i = fresh('i');
        return [
          decl(n, call(id(rvSym))),
          ifStmt(bin('===', id(n), lit(0)), [ret(void0())]),
          decl(a, array([])),
          forRange(i, lit(0), bin('<', id(i), id(n)), step(i), [
            push(a, array([call(id(rvSym)), call(id(rvSym))])),
          ]),
          ret(id(a)),
        ];
      }

      function readHandler(rvSym: SymId): JsStmt[] {
        const n = fresh('n');
        const a = fresh('a');
        const i = fresh('i');
        const e = fresh('e');
        const cn = fresh('cn');
        return [
          decl(n, call(id(rvSym))),
          ifStmt(bin('===', id(n), lit(0)), [ret(void0())]),
          decl(a, array([])),
          forRange(i, lit(0), bin('<', id(i), id(n)), step(i), [
            decl(
              e,
              array([
                call(id(rvSym)),
                call(id(rvSym)),
                call(id(rvSym)),
                bin('-', call(id(rvSym)), lit(1)),
              ]),
            ),
            decl(cn, call(id(rvSym))),
            ifStmt(id(cn), [push(e, bin('-', id(cn), lit(1)))]),
            push(a, id(e)),
          ]),
          ret(id(a)),
        ];
      }

      function readNode(
        rvSym: SymId,
        rcSym: SymId,
        rcodeSym: SymId,
        rbSym: SymId,
        rhSym: SymId,
        nodePool: boolean,
        rolling: boolean,
        quiescent: boolean,
      ): JsStmt[] {
        const o = fresh('o');
        const block = fresh('blk');
        const handlers = fresh('hd');
        const f = fresh('f');
        const yn = fresh('yn');
        const y = fresh('y');
        const i = fresh('i');
        const qn = quiescent ? fresh('qn') : undefined;
        const q = quiescent ? fresh('q') : undefined;
        const qi = quiescent ? fresh('qi') : undefined;
        const stmts: JsStmt[] = [
          decl(o, object([
            { key: 'c', value: call(id(rcodeSym)) },
            { key: 'k', value: call(id(rcSym)) },
          ])),
          decl(block, call(id(rbSym))),
          ifStmt(id(block), [set(prop(id(o), 'b'), id(block))]),
          decl(handlers, call(id(rhSym))),
          ifStmt(id(handlers), [set(prop(id(o), 'h'), id(handlers))]),
          decl(f, index(id(src), id(p))),
          increment(p, 1),
          ifStmt(bin('&', id(f), lit(NODE_FLAG_ENGINE)), [
            set(prop(id(o), 'e'), call(id(rvSym))),
          ]),
          ifStmt(bin('&', id(f), lit(NODE_FLAG_PERMUTATION)), [
            decl(yn, call(id(rvSym))),
            decl(y, array([])),
            forRange(i, lit(0), bin('<', id(i), id(yn)), step(i), [
              push(y, call(id(rvSym))),
            ]),
            set(prop(id(o), 'y'), id(y)),
          ]),
          ifStmt(bin('&', id(f), lit(NODE_FLAG_DIGEST)), [
            set(prop(id(o), 'd'), call(id(rvSym))),
          ]),
        ];
        if (rolling) {
          stmts.push(
            ifStmt(bin('&', id(f), lit(NODE_FLAG_ROLLING)), [
              set(prop(id(o), 'r'), lit(1)),
            ]),
          );
        }
        if (nodePool) {
          stmts.push(
            ifStmt(bin('&', id(f), lit(NODE_FLAG_SEALED)), [
              set(prop(id(o), 'l'), lit(1)),
            ]),
          );
        }
        if (quiescent) {
          stmts.push(
            ifStmt(bin('&', id(f), lit(NODE_FLAG_QUIESCENT)), [
              decl(qn!, call(id(rvSym))),
              decl(q!, array([])),
              forRange(qi!, lit(0), bin('<', id(qi!), id(qn!)), step(qi!), [
                push(q!, call(id(rvSym))),
              ]),
              set(prop(id(o), 'q'), id(q!)),
            ]),
          );
        }
        stmts.push(ret(id(o)));
        return stmts;
      }

      function readChaos(rvSym: SymId, withKeys: boolean): JsStmt[] {
        const ec = fresh('ec');
        const a = fresh('a');
        const i = fresh('i');
        const hc = fresh('hc');
        const e = fresh('e');
        const j = fresh('j');
        const en = fresh('en');
        const tk = fresh('tk');
        const ky = withKeys ? fresh('ky') : undefined;
        const pn = fresh('pn');
        const pg = fresh('pg');
        const k = fresh('k');
        return [
          decl(ec, call(id(rvSym))),
          decl(a, array([])),
          forRange(i, lit(0), bin('<', id(i), id(ec)), step(i), [
            decl(hc, call(id(rvSym))),
            decl(e, array([])),
            forRange(j, lit(0), bin('<', id(j), id(hc)), step(j), [
              decl(en, index(id(src), id(p))),
              increment(p, 1),
              decl(tk, call(id(rvSym))),
              ...(ky === undefined ? [] : [decl(ky, call(id(rvSym)))]),
              decl(pn, call(id(rvSym))),
              decl(pg, newExpr(global('Uint8Array'), [id(pn)])),
              forRange(k, lit(0), bin('<', id(k), id(pn)), step(k), [
                set(index(id(pg), id(k)), index(id(src), id(p))),
                increment(p, 1),
              ]),
              push(
                e,
                array(
                  ky === undefined
                    ? [id(en), id(tk), id(pg)]
                    : [id(en), id(tk), id(pg), id(ky)],
                ),
              ),
            ]),
            push(a, id(e)),
          ]),
          ret(id(a)),
        ];
      }

      function readFunction(
        rvSym: SymId,
        rcSym: SymId,
        rcodeSym: SymId,
        rbSym: SymId,
        rhSym: SymId,
        rnSym: SymId,
        rqSym: SymId | undefined,
        rqKeySym: SymId | undefined,
        chaos: boolean,
        rolling: boolean,
      ): JsStmt[] {
        const s2 = fresh('s');
        const pa = fresh('pa');
        const uCount = fresh('un');
        const u = fresh('u');
        const i = fresh('i');
        const fl = fresh('fl');
        const o = fresh('o');
        const nn = fresh('nn');
        const ns = fresh('ns');
        const j = fresh('j');
        const block = fresh('blk');
        const handlers = fresh('hd');
        const node = () => index(id(ns), lit(0));
        const stmts: JsStmt[] = [
          decl(s2, call(id(rvSym))),
          decl(pa, call(id(rvSym))),
          decl(uCount, call(id(rvSym))),
          decl(u, array([])),
          forRange(i, lit(0), bin('<', id(i), id(uCount)), step(i), [push(u, call(id(rvSym)))]),
          decl(fl, index(id(src), id(p))),
          increment(p, 1),
          decl(o, object([
            { key: 's', value: id(s2) },
            { key: 'p', value: id(pa) },
          ])),
          ifStmt(prop(id(u), 'length'), [set(prop(id(o), 'u'), id(u))]),
          ifStmt(bin('&', id(fl), lit(FLAG_ENGINE)), [set(prop(id(o), 'e'), call(id(rvSym)))]),
          ...(rolling
            ? [
                ifStmt(bin('&', id(fl), lit(FLAG_ROOT_KEY)), [
                  set(prop(id(o), 'rk'), call(id(rvSym))),
                ]),
                ifStmt(bin('&', id(fl), lit(FLAG_EXPECTED_HASH)), [
                  set(prop(id(o), 'eh'), call(id(rvSym))),
                ]),
              ]
            : []),
          ifStmt(
            bin('&', id(fl), lit(FLAG_NODES)),
            [
              decl(nn, call(id(rvSym))),
              decl(ns, array([])),
              forRange(j, lit(0), bin('<', id(j), id(nn)), step(j), [push(ns, call(id(rnSym)))]),
              set(prop(id(o), 'n'), id(ns)),
              set(prop(id(o), 'c'), prop(node(), 'c')),
              set(prop(id(o), 'k'), prop(node(), 'k')),
              ifStmt(prop(node(), 'b'), [set(prop(id(o), 'b'), prop(node(), 'b'))]),
              ifStmt(prop(node(), 'h'), [set(prop(id(o), 'h'), prop(node(), 'h'))]),
            ],
            [
              set(prop(id(o), 'c'), call(id(rcodeSym))),
              set(prop(id(o), 'k'), call(id(rcSym))),
              decl(block, call(id(rbSym))),
              ifStmt(id(block), [set(prop(id(o), 'b'), id(block))]),
              decl(handlers, call(id(rhSym))),
              ifStmt(id(handlers), [set(prop(id(o), 'h'), id(handlers))]),
            ],
          ),
          ifStmt(bin('&', id(fl), lit(FLAG_ASYNC)), [set(prop(id(o), 'a'), lit(1))]),
          ifStmt(bin('&', id(fl), lit(FLAG_ARROW)), [set(prop(id(o), 'w'), lit(1))]),
        ];
        if (chaos && rqSym !== undefined) {
          stmts.push(
            ifStmt(bin('&', id(fl), lit(FLAG_CHAOS)), [
              set(
                prop(id(o), 'x'),
                call(
                  rqKeySym === undefined
                    ? id(rqSym)
                    : cond(
                        bin(
                          '!==',
                          bin('&', id(fl), lit(FLAG_ROOT_KEY)),
                          lit(0),
                        ),
                        id(rqKeySym),
                        id(rqSym),
                      ),
                  [],
                ),
              ),
            ]),
          );
        }
        stmts.push(ret(id(o)));
        return stmts;
      }
    },
  };
}

function global(name: string): JsExpr {
  return js.global(name);
}
