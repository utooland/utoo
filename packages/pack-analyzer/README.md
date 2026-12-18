# Utoopack Bundle Analyzer UI

This private workspace packages the MIT-licensed Turbopack Bundle Analyzer from
`next.js/apps/bundle-analyzer`, first adopted at Next.js commit
`f77675fd18a3c9b3138c44eca0d053b9c44533d6`. The build uses the same checked-out
submodule as the Rust bundler. It compiles the original treemap, sidebar, import
chains, file search, and binary data readers into the static files shipped by
`@utoo/pack`. The built report includes the upstream license.

The standalone page supplies the named client and server entries written by Pack.
The environment selector filters the entry list and source modules. Its
entry picker is adapted from upstream's route picker, and its graph starts at the
exact module roots written by the native analyzer. The graph's initial and async
classifications describe import paths; they do not measure browser requests.
Server reports include traced external files using the upstream file-size reader
and import-chain graph. The **External files** filter is enabled by default;
**Initial modules only** excludes files reached through a tracing boundary.

In the Client view, **Duplicate JS** ranks modules across all browser entries by
estimated uncompressed bytes from extra copies in distinct output files.
Expand a module to inspect the files and their consuming entries. The dialog
loads `data/duplicate-modules.json` on demand. Older reports without this file
still support the treemap and import chains.

To rebuild just the static assets, initialize the `next.js` submodule, install
workspace dependencies, and run:

```sh
npm run build:analyzer --workspace=@utoo/pack
```
