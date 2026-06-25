// 常量时间字符串比较：避免用 `===` 比对密钥时的计时侧信道（按字符短路 → 可被逐位爆破）。
// 长度不同也跑满循环，长度差异并入结果，不因长度提前返回。
export function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ba = enc.encode(a);
  const bb = enc.encode(b);
  let diff = ba.length ^ bb.length;
  const n = Math.max(ba.length, bb.length);
  for (let i = 0; i < n; i++) {
    diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

// 校验请求里的 admin/eval token 是否匹配（常量时间）。secret 未配置时一律拒绝。
export function checkAdminToken(secret: string | undefined, presented: string | undefined): boolean {
  if (!secret || !presented) return false;
  return timingSafeEqual(secret, presented);
}
