// The live scanner's worker, and the order in which it is given things to do.
// It has one job at a time. A frame of the preview is only looked at when there
// is nothing else to do; a photo goes ahead of everything that has not begun.
// A worker that fails or hangs is replaced, a few times at most, and one that
// answers nothing but errors is given up as well. After that there is none, `onGone` is called, and nothing heavy ever runs on the page instead.
//
// No page in here: the worker comes from make(), so this runs in Node.
export const RESTARTS = 3,
  ERRORS = 5;
export const PATIENCE = { look: 4000, develop: 15000 };

export class BenchError extends Error {
  name = "BenchError";
}

export function bench(make, { onGone = () => {}, patience = PATIENCE, restarts = RESTARTS } = {}) {
  let worker = null,
    left = restarts,
    n = 0,
    // { id, message, transfer, ok, no, timer }
    current = null,
    gone = false,
    // Jobs in a row that came to nothing.
    errors = 0,
    closed = false;
  const line = [];

  const finish = (how, value) => {
    const job = current;
    if (!job) return;
    current = null;
    clearTimeout(job.timer);
    job[how](value);
  };
  const drop = () => {
    const old = worker;
    worker = null;
    if (!old) return;
    old.onmessage = old.onerror = old.onmessageerror = null;
    old.terminate();
  };
  function giveUp() {
    drop();
    gone = true;
    finish("no", new BenchError("No worker"));
    for (const job of line.splice(0)) job.no(new BenchError("No worker"));
  }
  // The worker failed or hung: only the job it had is lost.
  function failed() {
    if (gone) return;
    drop();
    if (left-- > 0) {
      finish("no", new BenchError("Worker stopped"));
      next();
    } else {
      giveUp();
      onGone();
    }
  }
  // The worker is alive, but this job came to nothing.
  function wrong(e) {
    finish("no", e);
    if (++errors < ERRORS) return next();
    giveUp();
    onGone();
  }
  function start() {
    try {
      const made = (worker = make());
      made.onerror = made.onmessageerror = () => worker === made && failed();
      made.onmessage = ({ data }) => {
        if (worker !== made || data.id !== current?.id) return;
        if (data.error) return wrong(Error(data.error));
        errors = 0;
        finish("ok", data.result);
        next();
      };
      return true;
    } catch {
      worker = null;
      return false;
    }
  }
  function next() {
    if (gone || current || !line.length) return;
    while (!worker && !start())
      if (left-- <= 0) {
        giveUp();
        return onGone();
      }
    const job = (current = line.shift());
    job.id = ++n;
    job.timer = setTimeout(failed, patience[job.message.type]);
    try {
      worker.postMessage({ ...job.message, id: job.id }, job.transfer);
    } catch (e) {
      // It never left: nothing will answer, and the worker is as good as before.
      wrong(e);
    }
  }
  const add = (message, transfer) =>
    new Promise((ok, no) => {
      if (gone) return no(new BenchError("No worker"));
      line.push({ message, transfer, ok, no });
      next();
    });
  return {
    get gone() {
      return gone;
    },
    get busy() {
      return !!current || line.length > 0;
    },
    // Resolves with null, at once, if there is anything else to do.
    look: (message, transfer = []) =>
      current || line.length || gone ? Promise.resolve(null) : add({ ...message, type: "look" }, transfer),
    develop: (message) => add({ ...message, type: "develop" }, []),
    close() {
      if (closed) return;
      closed = true;
      giveUp();
    },
  };
}
