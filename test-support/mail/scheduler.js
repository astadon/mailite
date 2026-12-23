// 空出一个前台名额，后台连接数由设置控制。只在握手期间占名额，IDLE 不占用。
export function createScheduler() {
  const queue = [];
  let active = 0;
  let background = 0;
  function drain() {
    while (queue.length) {
      const job = queue[0];
      if (active >= job.limit + 1 || (job.priority >= 2 && background >= job.limit)) return;
      queue.shift();
      job.signal?.removeEventListener('abort', job.abort);
      active++;
      if (job.priority >= 2) background++;
      job.resolve(() => {
        active--;
        if (job.priority >= 2) background--;
        drain();
      });
    }
  }
  async function schedule(task, { priority = 1, concurrency = 2, signal } = {}) {
    signal?.throwIfAborted();
    const release = await new Promise((resolve, reject) => {
      const job = { priority, limit: concurrency, signal, resolve };
      job.abort = () => {
        queue.splice(queue.indexOf(job), 1);
        reject(signal.reason);
        drain();
      };
      signal?.addEventListener('abort', job.abort, { once: true });
      queue.push(job);
      queue.sort((a,b) => a.priority - b.priority);
      drain();
    });
    try {
      signal?.throwIfAborted();
      return await task();
    } finally { release(); }
  }
  schedule.promote = (signal, priority) => {
    const job = queue.find(item => item.signal === signal);
    if (!job || job.priority <= priority) return;
    job.priority = priority;
    queue.sort((a, b) => a.priority - b.priority);
    drain();
  };
  return schedule;
}

export const scheduleConnection = createScheduler();
