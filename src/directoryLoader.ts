// Each placeholder is also the identity of its request. A refresh or a new
// scan of the same path replaces it, so late replies can be discarded.
export interface PendingDirectory {
  path: string;
  openedFilePath?: string;
}

export interface DirectoryResult {
  request: PendingDirectory;
  files: MarkdownFile[];
  children: PendingDirectory[];
  skippedFiles: number;
}

export function createDirectoryLoader(
  read: (request: PendingDirectory) => Promise<MarkdownDirectory>,
  publish: (results: DirectoryResult[]) => void
) {
  const concurrency = 4;
  const started = new Set<PendingDirectory>();
  let running = 0;
  let queue: PendingDirectory[] = [];
  let results: DirectoryResult[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (!results.length) return;
    const batch = results.filter(({ request }) => started.has(request));
    results = [];
    if (batch.length) publish(batch);
  }

  async function run(request: PendingDirectory) {
    started.add(request);
    running++;
    const level = await read(request).catch(() => null);
    running--;
    startNext();
    if (!started.has(request)) return;
    results.push({
      request,
      files: level?.files ?? [],
      children: level?.directories.map((path) => ({ path })) ?? [],
      skippedFiles: level?.skippedFiles ?? 0
    });
    // Batch fast replies so a large tree doesn't render once per folder.
    if (!running || request.openedFilePath) flush();
    else timer ??= setTimeout(flush, 50);
  }

  function startNext() {
    const request = queue.pop();
    if (request) void run(request);
  }

  return {
    update(pending: PendingDirectory[]) {
      const current = new Set(pending);
      for (const request of started) {
        if (!current.has(request)) started.delete(request);
      }
      // A newly opened document's first level takes precedence over prefetches.
      const waiting = pending.filter((request) => !started.has(request));
      queue = [...waiting.filter((item) => item.openedFilePath), ...waiting.filter((item) => !item.openedFilePath)].reverse();
      while (running < concurrency && queue.length) startNext();
    },
    prioritize(request: PendingDirectory) {
      const index = queue.indexOf(request);
      if (index === -1) return;
      queue.splice(index, 1);
      queue.push(request);
    },
    dispose() {
      queue = [];
      started.clear();
      results = [];
      clearTimeout(timer);
      timer = undefined;
    }
  };
}
