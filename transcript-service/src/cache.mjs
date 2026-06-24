// 香港服务侧的进程内 TTL 缓存：拉取到的语言列表 / 字幕先缓存，避免重复打 YouTube。
// 进程重启即失效（worker 的 KV 是更持久的一层），对 demo 足够；如需持久可换文件/Redis。
const store = new Map();
const MAX_ENTRIES = 500;

export function cacheGet(key) {
  const entry = store.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    store.delete(key);
    return null;
  }
  // LRU：命中后移到末尾
  store.delete(key);
  store.set(key, entry);
  return entry.value;
}

export function cacheSet(key, value, ttlMs) {
  if (store.size >= MAX_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest !== undefined) store.delete(oldest);
  }
  store.set(key, { value, expiresAt: Date.now() + ttlMs });
}
