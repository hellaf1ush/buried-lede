export function createJobId(): string {
  const random = crypto.randomUUID().slice(0, 8);
  return `job_${Date.now().toString(36)}_${random}`;
}
