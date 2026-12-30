import { SWMessageType } from "../message";

const HEARTBEAT_INTERVAL = 10000;

let stopHeartbeat: (() => void) | undefined;
let stopListening: (() => void) | undefined;
const pendingInstalls: Array<() => void> = [];

function settleInstalls() {
  for (const settle of pendingInstalls.splice(0)) {
    settle();
  }
}

function startHeartbeat(sw: ServiceWorker, signal: AbortSignal) {
  // The page talks to one Service Worker at a time.
  stopHeartbeat?.();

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
    signal.removeEventListener("abort", stop);
  };
  signal.addEventListener("abort", stop);
  stopHeartbeat = stop;
}

export async function installServiceWorker(
  url: string,
  scope: string,
  targetDirToCwd: string | undefined,
  signal: AbortSignal,
) {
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
    // Only the latest install listens. Earlier ones settle together with it.
    stopListening?.();
    pendingInstalls.push(resolve);

    const listeners = new AbortController();
    stopListening = () => listeners.abort();
    signal.addEventListener(
      "abort",
      () => {
        listeners.abort();
        settleInstalls();
      },
      { signal: listeners.signal },
    );

    function sendMessage(sw: ServiceWorker) {
      sw.postMessage({
        [SWMessageType.HandShake]: true,
      });
      startHeartbeat(sw, signal);
      settleInstalls();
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
