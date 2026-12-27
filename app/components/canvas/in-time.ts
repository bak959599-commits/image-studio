/** 网络卡死时请求可以一直不成功也不失败，所以每个请求都要有超时。到时间就中断请求，并当作没有收到答复 */
export function inTime<T>(timeoutMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("等待超时"));
      controller.abort();
    }, timeoutMs);
    run(controller.signal).then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
