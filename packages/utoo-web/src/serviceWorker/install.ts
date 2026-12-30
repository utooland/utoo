import { SWMessageType } from "../message";

const HEARTBEAT_INTERVAL = 10000;

let stopHeartbeat: (() => void) | undefined;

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

  return new Promise<void>((resolve) => {
    function sendMessage(sw: ServiceWorker) {
      if (signal.aborted) {
        return;
      }
      sw.postMessage({
        [SWMessageType.HandShake]: true,
      });
      startHeartbeat(sw, signal);
      resolve();
    }

    function listenForActivation(sw: ServiceWorker) {
      sw.addEventListener(
        "statechange",
        () => {
          if (sw.state === "activated") {
            sendMessage(sw);
          }
        },
        { signal },
      );
    }

    function checkSWState(registration: ServiceWorkerRegistration) {
      if (registration.active) {
        sendMessage(registration.active);
      } else if (registration.installing) {
        listenForActivation(registration.installing);
      }

      registration.addEventListener(
        "updatefound",
        () => {
          if (registration.installing) {
            listenForActivation(registration.installing);
          }
        },
        { signal },
      );
    }

    checkSWState(registration);
  });
}
