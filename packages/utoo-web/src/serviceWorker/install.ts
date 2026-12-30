import { SWMessageType } from "../message";

const HEARTBEAT_INTERVAL = 10000;

let activeHeartbeatWorker: ServiceWorker | null = null;
let lastHeartbeat = 0;
let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
let attachedContainer: ServiceWorkerContainer | null = null;

function onServiceWorkerMessage(event: MessageEvent) {
  if (event.data && event.data[SWMessageType.HeartbeatPong] === true) {
    lastHeartbeat = Date.now();
  }
}

function startHeartbeat(sw: ServiceWorker) {
  activeHeartbeatWorker = sw;
  lastHeartbeat = Date.now();

  if (
    typeof navigator !== "undefined" &&
    navigator.serviceWorker &&
    attachedContainer !== navigator.serviceWorker
  ) {
    attachedContainer?.removeEventListener("message", onServiceWorkerMessage);
    navigator.serviceWorker.addEventListener("message", onServiceWorkerMessage);
    attachedContainer = navigator.serviceWorker;
  }

  if (heartbeatTimer !== undefined) {
    return;
  }

  heartbeatTimer = setInterval(() => {
    if (!activeHeartbeatWorker) {
      return;
    }
    activeHeartbeatWorker.postMessage({
      [SWMessageType.HeartbeatPing]: true,
    });

    if (Date.now() - lastHeartbeat > HEARTBEAT_INTERVAL * 2) {
      console.error("Service Worker Heartbeat Timeout");
    }
  }, HEARTBEAT_INTERVAL);
}

export function stopServiceWorkerHeartbeat() {
  if (heartbeatTimer !== undefined) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = undefined;
  }
  if (attachedContainer) {
    attachedContainer.removeEventListener("message", onServiceWorkerMessage);
    attachedContainer = null;
  }
  activeHeartbeatWorker = null;
}

export async function installServiceWorker(
  url: string,
  scope: string,
  targetDirToCwd?: string,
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
      sw.postMessage({
        [SWMessageType.HandShake]: true,
      });
      startHeartbeat(sw);
      resolve();
    }

    function listenForActivation(sw: ServiceWorker) {
      sw.addEventListener("statechange", () => {
        if (sw.state === "activated") {
          sendMessage(sw);
        }
      });
    }

    function checkSWState(registration: ServiceWorkerRegistration) {
      if (registration.active) {
        sendMessage(registration.active);
      } else if (registration.installing) {
        listenForActivation(registration.installing);
      }

      registration.addEventListener("updatefound", () => {
        if (registration.installing) {
          listenForActivation(registration.installing);
        }
      });
    }

    checkSWState(registration);
  });
}
