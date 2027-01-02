export class AdmissionError extends Error {
  constructor(status, message, reason) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

export class SessionAdmission {
  constructor({ limit, maxQueue, waitTimeout }) {
    this.limit = limit;
    this.maxQueue = maxQueue;
    this.waitTimeout = waitTimeout;
    this.active = 0;
    this.waiters = [];
    this.closed = false;
    this.pressureLimit = Infinity;
    this.turn = 0;
    this.served = new Map();
    this.recoveries = 0;
    this.running = new Map();
    this.borrowed = 0;
  }

  get effectiveLimit() {
    return Math.min(this.limit, this.pressureLimit);
  }

  setPressureLimit(limit) {
    this.pressureLimit = Math.max(1, limit);
    this.admit();
  }

  hasCapacity(child = false) {
    // A ready spare can serve a root immediately. A starting process
    // occupies a real seat, so wait here on the original queue deadline.
    return this.active + (this.unavailable?.(child) ?? 0) < this.effectiveLimit;
  }

  // Child work can use an immediately free seat, but must never queue while
  // its parent holds another seat and is waiting for the child's result.
  tryReserve() {
    if (this.closed || this.waiters.length || !this.hasCapacity(true)) return null;
    this.borrowed++;
    return this.lease(null);
  }

  acquire(signal, { principal = "", deadline, recovery = false } = {}) {
    if (signal.aborted) return Promise.reject(new AdmissionError(499, "Agent request cancelled"));
    if (this.closed) return Promise.reject(new AdmissionError(503, "Agent service is shutting down", "service_closing"));
    const now = Date.now();
    const expires = Math.min(now + this.waitTimeout, deadline ?? Infinity);
    if (expires <= now) return Promise.reject(queueExpired());
    if (this.hasCapacity() && !this.waiters.length) return Promise.resolve(this.lease(principal, recovery));
    if (this.waiters.length >= this.maxQueue) return Promise.reject(new AdmissionError(429, "Agent queue is full", "queue_full"));
    return new Promise((resolve, reject) => {
      const remove = error => {
        const index = this.waiters.indexOf(waiter);
        if (index < 0) return;
        this.waiters.splice(index, 1);
        waiter.dispose();
        this.forget(principal);
        reject(error);
      };
      const abort = () => remove(new AdmissionError(499, "Agent request cancelled while queued"));
      const timer = setTimeout(() => remove(queueExpired()), expires - now);
      const waiter = {
        principal, recovery, expires, agedAt: now + (expires - now) / 2,
        resolve,
        reject,
        dispose: () => { clearTimeout(timer); signal.removeEventListener("abort", abort); },
      };
      signal.addEventListener("abort", abort, { once: true });
      this.waiters.push(waiter);
    });
  }

  lease(principal, recovery = false) {
    this.active++;
    if (principal !== null) {
      this.served.set(principal, ++this.turn);
      this.running.set(principal, (this.running.get(principal) ?? 0) + 1);
      this.recoveries = recovery ? this.recoveries + 1 : 0;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      if (principal === null) this.borrowed--;
      else if (this.running.get(principal) === 1) this.running.delete(principal);
      else this.running.set(principal, this.running.get(principal) - 1);
      this.forget(principal);
      this.admit();
    };
  }

  forget(principal) {
    if (!this.running.has(principal) && !this.waiters.some(w => w.principal === principal)) this.served.delete(principal);
  }

  nextWaiter(now) {
    // Preserve order within each account. Once half of a request's own
    // deadline has elapsed, it outranks fresh arrivals including recoveries.
    const heads = new Map();
    for (const w of this.waiters) if (!heads.has(w.principal)) heads.set(w.principal, w);
    const candidates = [...heads.values()];
    const aged = candidates.find(w => now >= w.agedAt);
    if (aged) return aged;
    const preferRecovery = this.recoveries < 2;
    return candidates.reduce((a, b) => {
      const load = (this.running.get(a.principal) ?? 0) - (this.running.get(b.principal) ?? 0);
      if (load) return load < 0 ? a : b;
      if (a.recovery !== b.recovery) return a.recovery === preferRecovery ? a : b;
      const turn = (this.served.get(a.principal) ?? 0) - (this.served.get(b.principal) ?? 0);
      return turn <= 0 ? a : b;
    });
  }

  admit() {
    while (!this.closed && this.waiters.length && this.hasCapacity()) {
      const waiter = this.nextWaiter(Date.now());
      this.waiters.splice(this.waiters.indexOf(waiter), 1);
      waiter.dispose();
      if (Date.now() >= waiter.expires) {
        this.forget(waiter.principal);
        waiter.reject(queueExpired());
      } else {
        waiter.resolve(this.lease(waiter.principal, waiter.recovery));
      }
    }
    this.onChange?.();
  }

  setLimit(limit) {
    this.limit = limit;
    this.admit();
  }

  close() {
    this.closed = true;
    this.served.clear();
    for (const waiter of this.waiters.splice(0)) {
      waiter.dispose();
      waiter.reject(new AdmissionError(503, "Agent service is shutting down", "service_closing"));
    }
  }
}

function queueExpired() {
  return new AdmissionError(503, "Agent queue wait timed out", "queue_timeout");
}
