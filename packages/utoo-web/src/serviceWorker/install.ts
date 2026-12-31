import { SWMessageType } from "../message";

const HEARTBEAT_INTERVAL = 10000;

interface InstallWaiter {
  signal: AbortSignal;
  resolve: () => void;
}

let stopHeartbeat: (() => void) | undefined;
let stopListening: (() => void) | undefined;
let latestConnectedWorker: ServiceWorker | undefined;
const liveSignals = new Set<AbortSignal>();
const pendingWaiters = new Set<InstallWaiter>();

function pickLatestLiveSignal(): AbortSignal | undefined {
  let latest: AbortSignal | undefined;
  for (const sig of liveSignals) {
    if (!sig.aborted) {
      latest = sig;
    }
  }
  return latest;
}

function settlePendingWaiters() {
  const waiters = [...pendingWaiters];
  pendingWaiters.clear();
  for (const waiter of waiters) {
    waiter.resolve();
  }
}

function startHeartbeat(sw: ServiceWorker, signal: AbortSignal) {
  // The page talks to one Service Worker at a time.
  stopHeartbeat?.();
  if (signal.aborted) {
    return;
  }
  latestConnectedWorker = sw;

  let lastHeartbeat = Date.now();

  const onMessage = (event: MessageEvent) => {
    if (event.data && event.data[SWMessageType.HeartbeatPong] === true) {
      lastHeartbeat = Date.now();
    }
  };
  navigator.serviceWorker.addEventListener("message", onMessage);

  const timer = setInterval(() => {
    sw.postMessage({
      [SWMessageType.HeartbeatPing]: true,
    });

    if (Date.now() - lastHeartbeat > HEARTBEAT_INTERVAL * 2) {
      console.error("Service Worker Heartbeat Timeout");
    }
  }, HEARTBEAT_INTERVAL);

  const stop = () => {
    clearInterval(timer);
    navigator.serviceWorker.removeEventListener("message", onMessage);
    signal.removeEventListener("abort", onHeartbeatSignalAbort);
    if (stopHeartbeat === stop) {
      stopHeartbeat = undefined;
    }
  };

  const onHeartbeatSignalAbort = () => {
    stop();
    const fallbackSignal = pickLatestLiveSignal();
    if (fallbackSignal && latestConnectedWorker) {
      startHeartbeat(latestConnectedWorker, fallbackSignal);
    }
  };

  signal.addEventListener("abort", onHeartbeatSignalAbort);
  stopHeartbeat = stop;
}

export async function installServiceWorker(
  url: string,
  scope: string,
  targetDirToCwd: string | undefined,
  signal: AbortSignal,
) {
  if (signal.aborted) {
    return;
  }

  const swUrl = new URL(url, window.location.href);
  swUrl.searchParams.set("scope", scope);
  if (targetDirToCwd) {
    swUrl.searchParams.set("targetDirToCwd", targetDirToCwd);
  }

  const registration = await navigator.serviceWorker.register(
    swUrl.toString(),
    {
      scope: "/",
    },
  );

  if (signal.aborted) {
    return;
  }

  return new Promise<void>((resolve) => {
    const waiter: InstallWaiter = { signal, resolve };
    pendingWaiters.add(waiter);

    if (!liveSignals.has(signal)) {
      liveSignals.add(signal);
      signal.addEventListener(
        "abort",
        () => {
          liveSignals.delete(signal);
          for (const pending of [...pendingWaiters]) {
            if (pending.signal === signal) {
              pendingWaiters.delete(pending);
              pending.resolve();
            }
          }
          if (liveSignals.size === 0) {
            latestConnectedWorker = undefined;
            stopListening?.();
          }
        },
        { once: true },
      );
    }

    // Only the latest install listens on the registration; earlier active
    // waiters stay in `pendingWaiters` and `liveSignals` keeps `stopListening`
    // active until every live caller's AbortSignal aborts.
    stopListening?.();

    const listeners = new AbortController();
    stopListening = () => {
      listeners.abort();
      stopListening = undefined;
    };

    function sendMessage(sw: ServiceWorker) {
      const targetSignal = !signal.aborted ? signal : pickLatestLiveSignal();
      if (!targetSignal) {
        settlePendingWaiters();
        return;
      }
      sw.postMessage({
        [SWMessageType.HandShake]: true,
      });
      startHeartbeat(sw, targetSignal);
      settlePendingWaiters();
    }

    function onStateChange(event: Event) {
      const sw = event.target as ServiceWorker;
      if (sw.state === "activated") {
        sendMessage(sw);
      }
    }

    // Adding the same listener to a worker again has no effect.
    function listenForActivation(sw: ServiceWorker | null) {
      sw?.addEventListener("statechange", onStateChange, {
        signal: listeners.signal,
      });
    }

    function checkSWState(registration: ServiceWorkerRegistration) {
      if (registration.active) {
        sendMessage(registration.active);
      }
      listenForActivation(registration.waiting);
      listenForActivation(registration.installing);

      registration.addEventListener(
        "updatefound",
        () => listenForActivation(registration.installing),
        { signal: listeners.signal },
      );
    }

    checkSWState(registration);
  });
}
