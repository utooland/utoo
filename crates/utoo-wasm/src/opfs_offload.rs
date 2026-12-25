use std::{io, path::Path};
use tokio_fs_ext::{offload, watch, Metadata, ReadDir};

use crate::pm::OPFS_PROJECT;
use crate::virtual_root::{
    current_real_root, is_virtual_path, real_to_virtual_with_root, resolve_virtual_path,
};

pub struct OpfsOffload;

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
        let raw_path = path.as_ref();
        let was_virtual = is_virtual_path(raw_path);
        let real_root = was_virtual.then(current_real_root).flatten();
        let real_path = resolve_virtual_path(raw_path);
        watch::watch_dir(real_path, recursive, move |mut event| {
            if let Some(ref root) = real_root {
                for p in &mut event.paths {
                    *p = real_to_virtual_with_root(p, root);
                }
            }
            cb(event);
        })
        .await
    }
}
