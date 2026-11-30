# Tailwind CSS 4 with Utoopack

This example uses the official `@tailwindcss/turbopack` loader. The
`module.rules` entry in `utoopack.json` applies the loader to CSS files.
`src/main.css` imports Tailwind and defines the `ocean` theme color used by
the React component.

After setting up the repository, run the example from the repository root.

```sh
npm run dev --workspace with-tailwind-v4
```

Change `--color-ocean` in `src/main.css` or add a utility class to
`src/App.jsx` to see the styles update in the browser. For a production build,
run `npm run build --workspace with-tailwind-v4`.

The [Tailwind CSS 3 example](../with-tailwind) uses PostCSS.
