export function createJobId(): string {
  // 全 UUID（128bit 熵）→ jobId 充当不可猜的「能力令牌」：快照/事件接口无账号体系，
  // 靠这个熵防跨租户枚举（旧格式带可预测时间戳，相邻 id 易被爆破）。
  return `job_${crypto.randomUUID().replace(/-/g, "")}`;
}
