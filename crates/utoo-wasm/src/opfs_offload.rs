use std::{
    cell::RefCell,
    io,
    path::{Component, Path, PathBuf},
};

use js_sys::{Array, JsString, Object, Promise, Reflect};
use rustc_hash::FxHashMap;
use tokio_fs_ext::{offload, watch, Metadata, ReadDir};
use turbo_tasks_fs::wasm_fs_offload::WasmWatchLifecycle;
use wasm_bindgen::{
    prelude::{wasm_bindgen, Closure},
    JsCast, JsValue,
};
use wasm_bindgen_futures::JsFuture;

use crate::pm::OPFS_PROJECT;
use crate::virtual_root::{
    current_real_root, is_virtual_path, real_to_virtual_with_root, resolve_virtual_path,
};

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(extends = Object, js_name = FileSystemObserver)]
    #[derive(Clone)]
    type FileSystemObserver;

    #[wasm_bindgen(constructor, js_class = "FileSystemObserver")]
    fn new(callback: &js_sys::Function) -> FileSystemObserver;

    #[wasm_bindgen(method, structural, js_class = "FileSystemObserver", js_name = observe)]
    fn observe_dir_with_options(
        this: &FileSystemObserver,
        handle: &OpfsDirectoryHandle,
        options: &Object,
    ) -> Promise;

    #[wasm_bindgen(method, structural, js_class = "FileSystemObserver", js_name = disconnect)]
    fn disconnect(this: &FileSystemObserver);

    #[wasm_bindgen(extends = Object)]
    #[derive(Clone)]
    type OpfsHandle;

    #[wasm_bindgen(method, getter, structural, js_name = kind)]
    fn kind(this: &OpfsHandle) -> String;

    #[wasm_bindgen(extends = OpfsHandle)]
    #[derive(Clone)]
    type OpfsDirectoryHandle;

    #[wasm_bindgen(method, structural, js_name = getDirectoryHandle)]
    fn get_directory_handle_with_options(
        this: &OpfsDirectoryHandle,
        name: &str,
        options: &Object,
    ) -> Promise;

    #[wasm_bindgen(extends = Object)]
    type FileSystemChangeRecord;

    #[wasm_bindgen(method, getter, structural, js_name = type)]
    fn record_type(this: &FileSystemChangeRecord) -> String;

    #[wasm_bindgen(method, getter, structural, js_name = relativePathComponents)]
    fn relative_path_components(this: &FileSystemChangeRecord) -> Array;

    #[wasm_bindgen(method, getter, structural, js_name = changedHandle)]
    fn changed_handle(this: &FileSystemChangeRecord) -> Option<OpfsHandle>;
}

struct ActiveOpfsObserver {
    observer: FileSystemObserver,
    _closure: Closure<dyn Fn(Array)>,
}

impl Drop for ActiveOpfsObserver {
    fn drop(&mut self) {
        self.observer.disconnect();
    }
}

enum WatchSlot {
    Starting,
    CanceledBeforeReady,
    Active(ActiveOpfsObserver),
}

thread_local! {
    static WATCH_SLOTS: RefCell<FxHashMap<u64, WatchSlot>> = RefCell::new(FxHashMap::default());
}

pub(crate) fn clear_watch_slots() {
    let drained = WATCH_SLOTS.with(|slots| std::mem::take(&mut *slots.borrow_mut()));
    drop(drained);
}

fn js_to_io_error(err: JsValue) -> io::Error {
    let name = Reflect::get(&err, &JsValue::from_str("name"))
        .ok()
        .and_then(|v| v.as_string());
    let message = Reflect::get(&err, &JsValue::from_str("message"))
        .ok()
        .and_then(|v| v.as_string())
        .unwrap_or_else(|| String::from(Object::from(err).to_string()));
    match name.as_deref() {
        Some("NotFoundError") => io::Error::new(io::ErrorKind::NotFound, message),
        Some("NotAllowedError" | "SecurityError") => {
            io::Error::new(io::ErrorKind::PermissionDenied, message)
        }
        Some("NoModificationAllowedError") => io::Error::new(io::ErrorKind::WouldBlock, message),
        Some("TypeMismatchError") => io::Error::new(io::ErrorKind::InvalidData, message),
        Some("QuotaExceededError") => io::Error::new(io::ErrorKind::StorageFull, message),
        Some("InvalidStateError") => io::Error::new(io::ErrorKind::InvalidInput, message),
        Some("AbortError") => io::Error::new(io::ErrorKind::Interrupted, message),
        Some(other) => io::Error::other(format!("{other}: {message}")),
        None => io::Error::other(message),
    }
}

fn normalize_watch_base_path(path: &Path) -> io::Result<PathBuf> {
    let abs = if path.starts_with("/") {
        path.to_path_buf()
    } else {
        tokio_fs_ext::current_dir()?.join(path)
    };
    let mut out = Vec::new();
    for comp in abs.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => match out.last() {
                Some(Component::RootDir) => {}
                Some(Component::Normal(_)) => {
                    out.pop();
                }
                _ => out.push(comp),
            },
            other => out.push(other),
        }
    }
    if out.is_empty() {
        Ok(PathBuf::from("/"))
    } else {
        Ok(out.into_iter().collect())
    }
}

async fn open_opfs_dir_for_watch(virt_path: &Path) -> io::Result<OpfsDirectoryHandle> {
    let global = js_sys::global();
    let navigator =
        Reflect::get(&global, &JsValue::from_str("navigator")).map_err(js_to_io_error)?;
    let storage =
        Reflect::get(&navigator, &JsValue::from_str("storage")).map_err(js_to_io_error)?;
    let get_dir_fn: js_sys::Function = Reflect::get(&storage, &JsValue::from_str("getDirectory"))
        .map_err(js_to_io_error)?
        .dyn_into()
        .map_err(js_to_io_error)?;
    let root_promise: Promise = get_dir_fn
        .call0(&storage)
        .map_err(js_to_io_error)?
        .dyn_into()
        .map_err(js_to_io_error)?;
    let mut dir_handle: OpfsDirectoryHandle = JsFuture::from(root_promise)
        .await
        .map_err(js_to_io_error)?
        .unchecked_into();

    let cwd = tokio_fs_ext::current_dir().ok();
    let mut cur_virt = PathBuf::from("/");
    for comp in virt_path.components() {
        if let Component::Normal(seg) = comp {
            cur_virt.push(seg);
            let create = cwd.as_ref().is_some_and(|c| c.starts_with(&cur_virt));
            let opts = Object::new();
            let _ = Reflect::set(
                &opts,
                &JsValue::from_str("create"),
                &JsValue::from_bool(create),
            );
            let seg_str = seg.to_string_lossy();
            dir_handle =
                JsFuture::from(dir_handle.get_directory_handle_with_options(&seg_str, &opts))
                    .await
                    .map_err(js_to_io_error)?
                    .unchecked_into();
        }
    }

    Ok(dir_handle)
}

fn record_to_watch_event(record: &FileSystemChangeRecord, base_path: &Path) -> watch::event::Event {
    use watch::event::{
        CreateKind, DataChange, Event, EventKind, MetadataKind, ModifyKind, RemoveKind, RenameMode,
    };

    let handle_kind = record.changed_handle().map(|h| h.kind());
    let kind = match record.record_type().as_str() {
        "appeared" => EventKind::Create(match handle_kind.as_deref() {
            Some("file") => CreateKind::File,
            Some("directory") => CreateKind::Folder,
            _ => CreateKind::Any,
        }),
        "disappeared" => EventKind::Remove(match handle_kind.as_deref() {
            Some("file") => RemoveKind::File,
            Some("directory") => RemoveKind::Folder,
            _ => RemoveKind::Any,
        }),
        "modified" => match handle_kind.as_deref() {
            Some("file") => EventKind::Modify(ModifyKind::Data(DataChange::Any)),
            Some("directory") => EventKind::Modify(ModifyKind::Metadata(MetadataKind::Any)),
            _ => EventKind::Modify(ModifyKind::Any),
        },
        "moved" => EventKind::Modify(ModifyKind::Name(RenameMode::Any)),
        _ => EventKind::Other,
    };
    let rel_path: PathBuf = record
        .relative_path_components()
        .iter()
        .map(|part| String::from(part.unchecked_ref::<JsString>()))
        .collect();

    Event {
        kind,
        paths: vec![base_path.join(rel_path)],
        ..Default::default()
    }
}

async fn register_managed_opfs_watch(
    watch_id: u64,
    raw_path: &Path,
    recursive: bool,
    cb: Box<dyn Fn(watch::event::Event) + Send + Sync + 'static>,
) -> io::Result<()> {
    let canceled_before_poll = WATCH_SLOTS.with(|slots| {
        let mut map = slots.borrow_mut();
        if matches!(map.get(&watch_id), Some(WatchSlot::Starting)) {
            false
        } else {
            map.remove(&watch_id);
            true
        }
    });
    if canceled_before_poll {
        return Ok(());
    }

    let was_virtual = is_virtual_path(raw_path);
    let real_root = was_virtual.then(current_real_root).flatten();
    let real_path = resolve_virtual_path(raw_path);
    let base_path = match normalize_watch_base_path(&real_path) {
        Ok(base) => base,
        Err(err) => {
            WATCH_SLOTS.with(|slots| {
                slots.borrow_mut().remove(&watch_id);
            });
            return Err(err);
        }
    };

    let dir_handle = match open_opfs_dir_for_watch(&base_path).await {
        Ok(handle) => handle,
        Err(err) => {
            WATCH_SLOTS.with(|slots| {
                slots.borrow_mut().remove(&watch_id);
            });
            return Err(err);
        }
    };

    let already_canceled = WATCH_SLOTS.with(|slots| {
        let mut map = slots.borrow_mut();
        if matches!(map.get(&watch_id), Some(WatchSlot::Starting)) {
            false
        } else {
            map.remove(&watch_id);
            true
        }
    });
    if already_canceled {
        return Ok(());
    }

    let closure = Closure::<dyn Fn(Array)>::new(move |records: Array| {
        for item in records.iter() {
            let record: FileSystemChangeRecord = item.unchecked_into();
            let mut event = record_to_watch_event(&record, &base_path);
            if let Some(ref root) = real_root {
                for p in &mut event.paths {
                    *p = real_to_virtual_with_root(p, root);
                }
            }
            cb(event);
        }
    });

    let observer = FileSystemObserver::new(closure.as_ref().unchecked_ref());
    let options = Object::new();
    let _ = Reflect::set(
        &options,
        &JsValue::from_str("recursive"),
        &JsValue::from_bool(recursive),
    );
    if let Err(err) = JsFuture::from(observer.observe_dir_with_options(&dir_handle, &options)).await
    {
        WATCH_SLOTS.with(|slots| {
            slots.borrow_mut().remove(&watch_id);
        });
        observer.disconnect();
        drop(closure);
        return Err(js_to_io_error(err));
    }

    let active_observer = ActiveOpfsObserver {
        observer,
        _closure: closure,
    };
    let evicted = WATCH_SLOTS.with(|slots| {
        let mut map = slots.borrow_mut();
        if matches!(map.get(&watch_id), Some(WatchSlot::Starting)) {
            map.insert(watch_id, WatchSlot::Active(active_observer));
            None
        } else {
            map.remove(&watch_id);
            Some(active_observer)
        }
    });
    drop(evicted);

    Ok(())
}

pub struct OpfsOffload;

impl WasmWatchLifecycle for OpfsOffload {
    fn watch_dir(
        &self,
        watch_id: u64,
        path: PathBuf,
        recursive: bool,
        cb: Box<dyn Fn(watch::event::Event) + Send + Sync + 'static>,
    ) -> impl std::future::Future<Output = io::Result<()>> {
        // Record `WatchSlot::Starting` synchronously when `Watch` is dequeued from the FIFO
        // lifecycle channel so any trailing `Unwatch` processed before the first poll of the
        // returned future transitions the slot to `CanceledBeforeReady` instead of missing it.
        WATCH_SLOTS.with(|slots| {
            slots.borrow_mut().insert(watch_id, WatchSlot::Starting);
        });
        async move { register_managed_opfs_watch(watch_id, &path, recursive, cb).await }
    }

    fn unwatch_dir(&self, watch_id: u64) {
        let removed = WATCH_SLOTS.with(|slots| {
            let mut map = slots.borrow_mut();
            match map.remove(&watch_id) {
                Some(WatchSlot::Starting) => {
                    map.insert(watch_id, WatchSlot::CanceledBeforeReady);
                    None
                }
                other => other,
            }
        });
        drop(removed);
    }
}

impl offload::FsOffload for OpfsOffload {
    async fn read(&self, path: impl AsRef<Path>) -> io::Result<Vec<u8>> {
        let project = OPFS_PROJECT
            .read()
            .as_ref()
            .cloned()
            .ok_or_else(|| io::Error::other("OpfsProject not initialised"))?;
        let real_path = resolve_virtual_path(path);
        project.read(real_path).await.map(|b| b.to_vec())
    }

    async fn write(&self, path: impl AsRef<Path>, content: impl AsRef<[u8]>) -> io::Result<()> {
        let real_path = resolve_virtual_path(path);
        tokio_fs_ext::write(real_path, content).await
    }

    async fn copy(&self, from: impl AsRef<Path>, to: impl AsRef<Path>) -> io::Result<u64> {
        let real_from = resolve_virtual_path(from);
        let real_to = resolve_virtual_path(to);
        tokio_fs_ext::copy(real_from, real_to).await
    }

    async fn read_dir(&self, path: impl AsRef<Path>) -> io::Result<ReadDir> {
        let project = OPFS_PROJECT
            .read()
            .as_ref()
            .cloned()
            .ok_or_else(|| io::Error::other("OpfsProject not initialised"))?;
        let real_path = resolve_virtual_path(path);
        project.read_dir(real_path).await.map(ReadDir::from_iter)
    }

    async fn create_dir(&self, path: impl AsRef<Path>) -> io::Result<()> {
        let real_path = resolve_virtual_path(path);
        tokio_fs_ext::create_dir(real_path).await
    }

    async fn create_dir_all(&self, path: impl AsRef<Path>) -> io::Result<()> {
        let real_path = resolve_virtual_path(path);
        tokio_fs_ext::create_dir_all(real_path).await
    }

    async fn remove_file(&self, path: impl AsRef<Path>) -> io::Result<()> {
        let real_path = resolve_virtual_path(path);
        tokio_fs_ext::remove_file(real_path).await
    }

    async fn remove_dir(&self, path: impl AsRef<Path>) -> io::Result<()> {
        let real_path = resolve_virtual_path(path);
        tokio_fs_ext::remove_dir(real_path).await
    }

    async fn remove_dir_all(&self, path: impl AsRef<Path>) -> io::Result<()> {
        let real_path = resolve_virtual_path(path);
        tokio_fs_ext::remove_dir_all(real_path).await
    }

    async fn metadata(&self, path: impl AsRef<Path>) -> io::Result<Metadata> {
        let project = OPFS_PROJECT
            .read()
            .as_ref()
            .cloned()
            .ok_or_else(|| io::Error::other("OpfsProject not initialised"))?;
        let real_path = resolve_virtual_path(path);
        project.metadata(real_path).await
    }

    async fn watch_dir(
        &self,
        path: impl AsRef<Path>,
        recursive: bool,
        cb: impl Fn(watch::event::Event) + Send + Sync + 'static,
    ) -> io::Result<()> {
        let watch_id = {
            use std::sync::atomic::{AtomicU64, Ordering};
            static FALLBACK_WATCH_ID: AtomicU64 = AtomicU64::new(1 << 62);
            FALLBACK_WATCH_ID.fetch_add(1, Ordering::Relaxed)
        };
        WATCH_SLOTS.with(|slots| {
            slots.borrow_mut().insert(watch_id, WatchSlot::Starting);
        });
        register_managed_opfs_watch(watch_id, path.as_ref(), recursive, Box::new(cb)).await
    }
}
