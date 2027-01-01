use std::{rc::Rc, sync::Arc};

use pack_api::turbo_tasks::UtooTurboTasks;
use wasm_bindgen::prelude::{wasm_bindgen, Closure, JsValue};

use crate::persistent_cache::{
    PersistentCacheLimits, PersistentCacheSaveStats, PersistentCacheStore,
};

const DEV_PERSIST_DEBOUNCE_MS: u32 = 1500;

struct DevPersistState {
    dirty: bool,
    stopped: bool,
    revision: u64,
}

pub(crate) struct DevPersistHandle {
    store: Arc<PersistentCacheStore>,
    turbo_tasks: UtooTurboTasks,
    cache_epoch: u64,
    cache_limits: PersistentCacheLimits,
    state: parking_lot::Mutex<DevPersistState>,
    notify: tokio::sync::Notify,
    done_tx: tokio::sync::watch::Sender<bool>,
    done_rx: tokio::sync::watch::Receiver<bool>,
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(catch, js_name = setTimeout)]
    fn set_timeout(callback: &Closure<dyn FnMut()>, ms: u32) -> Result<i32, JsValue>;

    #[wasm_bindgen(js_name = clearTimeout)]
    fn clear_timeout(id: i32);
}

struct LocalTimeout {
    id: i32,
    _callback: Closure<dyn FnMut()>,
}

impl Drop for LocalTimeout {
    fn drop(&mut self) {
        // Unregister the timer before wasm-bindgen releases its callback.
        clear_timeout(self.id);
    }
}

pub(crate) async fn sleep_ms_local(ms: u32) {
    // Clearing a timer leaves a Promise-backed JsFuture pending forever, retaining
    // both of its callbacks. Keep the callback owned by this cancellable sleep.
    let fired = Rc::new(tokio::sync::Notify::new());
    let signal = Rc::clone(&fired);
    let callback = Closure::once(move || signal.notify_one());
    let id = match set_timeout(&callback, ms) {
        Ok(id) => id,
        Err(err) => {
            tracing::warn!("Failed to schedule worker timeout: {err:?}");
            return;
        }
    };
    let _timer = LocalTimeout {
        id,
        _callback: callback,
    };
    fired.notified().await;
}

impl DevPersistHandle {
    pub(crate) fn spawn(
        store: Arc<PersistentCacheStore>,
        turbo_tasks: UtooTurboTasks,
        cache_epoch: u64,
        cache_limits: PersistentCacheLimits,
        on_save: Option<js_sys::Function>,
    ) -> Arc<Self> {
        let (done_tx, done_rx) = tokio::sync::watch::channel(false);
        let handle = Arc::new(Self {
            store,
            turbo_tasks,
            cache_epoch,
            cache_limits,
            state: parking_lot::Mutex::new(DevPersistState {
                dirty: false,
                stopped: false,
                revision: 0,
            }),
            notify: tokio::sync::Notify::new(),
            done_tx,
            done_rx,
        });
        let runner = handle.clone();
        wasm_bindgen_futures::spawn_local(async move {
            loop {
                let (should_wait, stopped) = {
                    let st = runner.state.lock();
                    (st.dirty, st.stopped)
                };
                if !should_wait {
                    if stopped {
                        break;
                    }
                    runner.notify.notified().await;
                    continue;
                }
                loop {
                    let (rev, stopped) = {
                        let st = runner.state.lock();
                        (st.revision, st.stopped)
                    };
                    if stopped {
                        break;
                    }
                    {
                        let sleep_fut = std::pin::pin!(sleep_ms_local(DEV_PERSIST_DEBOUNCE_MS));
                        let notify_fut = std::pin::pin!(runner.notify.notified());
                        let _ = futures::future::select(sleep_fut, notify_fut).await;
                    }
                    let st = runner.state.lock();
                    if st.stopped || st.revision == rev {
                        break;
                    }
                }
                {
                    let mut st = runner.state.lock();
                    st.dirty = false;
                }
                let save_stats = match runner
                    .store
                    .save_snapshot(&runner.turbo_tasks, runner.cache_epoch, runner.cache_limits)
                    .await
                {
                    Ok(stats) => stats,
                    Err(err) => {
                        let reason = err.to_string();
                        tracing::warn!("[persistent-cache] failed to save dev snapshot: {err:?}");
                        PersistentCacheSaveStats::failed(reason)
                    }
                };
                if let Some(ref callback) = on_save {
                    // Closing still flushes dirty snapshots, but the JS listener is gone.
                    if runner.state.lock().stopped {
                        continue;
                    }
                    if let Ok(json_str) = serde_json::to_string(&save_stats) {
                        if let Ok(js_val) = js_sys::JSON::parse(&json_str) {
                            let _ = callback.call1(&JsValue::NULL, &js_val);
                        }
                    }
                }
            }
            let _ = runner.done_tx.send(true);
        });
        handle
    }

    pub(crate) fn schedule_save(&self) -> PersistentCacheSaveStats {
        // Report the prior failure without waking the debounce loop on every edit.
        if let Some(stats) = self.store.open_circuit_save_stats(self.cache_limits) {
            return stats;
        }
        let mut st = self.state.lock();
        if st.stopped {
            return PersistentCacheSaveStats::status_only("skipped");
        }
        st.dirty = true;
        st.revision = st.revision.wrapping_add(1);
        drop(st);
        self.notify.notify_one();
        PersistentCacheSaveStats::status_only("pending-async")
    }

    pub(crate) async fn flush_and_stop(&self) {
        {
            let mut st = self.state.lock();
            st.stopped = true;
        }
        self.notify.notify_one();
        let mut done_rx = self.done_rx.clone();
        while !*done_rx.borrow() {
            if done_rx.changed().await.is_err() {
                break;
            }
        }
    }
}
