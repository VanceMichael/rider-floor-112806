// 金额计算：保障金额按月汇总后向下取整到分。
//
// 使用 BigInt 计算有理数，避免毫秒 × 分/小时 的乘法或累加在浮点/安全整数边界上
// 出现误差。所有输入都是非负整数。

import { MS_PER_HOUR } from './time.mjs';

const DENOMINATOR = BigInt(MS_PER_HOUR);

/** 计算切片总额的精确有理数：fen = numerator / 3_600_000。 */
export function exactGuarantee(slices) {
  let numerator = 0n;
  for (const slice of slices) {
    const ms = BigInt(slice.untilMs - slice.fromMs);
    const rate = BigInt(slice.fenPerHour);
    numerator += ms * rate;
  }
  return { numerator, denominator: DENOMINATOR, fen: Number(numerator / DENOMINATOR) };
}

/** 单片的精确值，保留 4 位小数用于展示。 */
export function sliceFenExact(slice) {
  const numerator = BigInt(slice.untilMs - slice.fromMs) * BigInt(slice.fenPerHour);
  const scaled = (numerator * 10_000n) / DENOMINATOR;
  return Number(scaled) / 10_000;
}

/** 向下取整到分。 */
export function floorFen(slices) {
  return exactGuarantee(slices).fen;
}

export function sumFen(values) {
  let total = 0;
  for (const value of values) total += value;
  if (!Number.isSafeInteger(total)) throw new RangeError('金额合计超出安全整数范围');
  return total;
}

/** 保障金额减去可抵扣报酬，最低为 0；返回未用尽的抵扣。 */
export function netPayable(guaranteeFen, deductibleFen) {
  const payable = Math.max(0, guaranteeFen - deductibleFen);
  const unusedDeductible = Math.max(0, deductibleFen - guaranteeFen);
  return { payable, unusedDeductible };
}
