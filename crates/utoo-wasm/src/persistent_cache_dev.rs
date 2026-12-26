use std::sync::Arc;

use pack_api::turbo_tasks::UtooTurboTasks;
use wasm_bindgen::{JsCast, JsValue};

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
    latest_save_stats: parking_lot::Mutex<Option<PersistentCacheSaveStats>>,
    notify: tokio::sync::Notify,
    done_tx: tokio::sync::watch::Sender<bool>,
    done_rx: tokio::sync::watch::Receiver<bool>,
}

struct ClearTimeoutGuard {
    global: js_sys::Object,
    timer_id: JsValue,
    active: bool,
}

impl Drop for ClearTimeoutGuard {
    fn drop(&mut self) {
        if !self.active || self.timer_id.is_undefined() || self.timer_id.is_null() {
            return;
        }
        if let Ok(clear_timeout) =
            js_sys::Reflect::get(&self.global, &JsValue::from_str("clearTimeout"))
        {
            if let Some(clear_timeout) = clear_timeout.dyn_ref::<js_sys::Function>() {
                let _ = clear_timeout.call1(&self.global, &self.timer_id);
            }
        }
    }
}

async fn sleep_ms_local(ms: u32) {
    let global = js_sys::global();
    let Ok(set_timeout) = js_sys::Reflect::get(&global, &JsValue::from_str("setTimeout")) else {
        return;
    };
    let Some(set_timeout) = set_timeout.dyn_ref::<js_sys::Function>() else {
        return;
    };
    let mut timer_id = JsValue::UNDEFINED;
    let promise = js_sys::Promise::new(&mut |resolve, _| {
        if let Ok(id) = set_timeout.call2(&global, &resolve, &JsValue::from_f64(ms as f64)) {
            timer_id = id;
        }
    });
    let mut guard = ClearTimeoutGuard {
        global,
        timer_id,
        active: true,
    };
    let _ = wasm_bindgen_futures::JsFuture::from(promise).await;
    guard.active = false;
}

impl DevPersistHandle {
    pub(crate) fn spawn(
        store: Arc<PersistentCacheStore>,
        turbo_tasks: UtooTurboTasks,
        cache_epoch: u64,
        cache_limits: PersistentCacheLimits,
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
            latest_save_stats: parking_lot::Mutex::new(None),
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
                match runner
                    .store
                    .save_snapshot(&runner.turbo_tasks, runner.cache_epoch, runner.cache_limits)
                    .await
                {
                    Ok(stats) => {
                        *runner.latest_save_stats.lock() = Some(stats);
                    }
                    Err(err) => {
                        tracing::warn!("[persistent-cache] failed to save dev snapshot: {err:?}");
                        *runner.latest_save_stats.lock() =
                            Some(PersistentCacheSaveStats::status_only("failed"));
                    }
                }
            }
            let _ = runner.done_tx.send(true);
        });
        handle
    }

    pub(crate) fn latest_save_stats(&self) -> Option<PersistentCacheSaveStats> {
        self.latest_save_stats.lock().clone()
    }

    pub(crate) fn mark_dirty(&self) {
        let mut st = self.state.lock();
        if st.stopped {
            return;
        }
        st.dirty = true;
        st.revision = st.revision.wrapping_add(1);
        drop(st);
        self.notify.notify_one();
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
