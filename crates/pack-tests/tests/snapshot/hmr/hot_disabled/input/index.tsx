export function App() {
  return <div>hot disabled</div>;
}

if (module.hot) {
  module.hot.accept();
}
