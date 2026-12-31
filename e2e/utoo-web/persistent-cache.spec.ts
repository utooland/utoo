import { expect, test, type Page } from "@playwright/test";

const OPEN_LOG_PATTERN = /\[persistent-cache\] open: (.*)/;
const SAVED_LOG_PATTERN = /\[persistent-cache\] saved: (.*)/;
const INVALIDATED_WARN_PATTERN = /Turbopack's persistent cache has been deleted/;
const BUILD_LOG_PATTERN = /build finished in (.*)/;
const DEV_BUILD_LOG_PATTERN = /dev build finished in (.*)/;
const FATAL_CONSOLE_PATTERNS = [
  /Worker: Dependency/i,
  /Build failed/i,
  /Failed to install dependencies/i,
  /Installation failed/i,
  /Update failed/i,
  /panic/i,
];

const MARKER_V1 = "TIER_MARKER_V1";
const MARKER_V2 = "TIER_MARKER_V2";
const MARKER_V3 = "TIER_MARKER_V3";
const MARKER_DEV_V4 = "TIER_MARKER_DEV_V4";

type ProjectTier = {
  id: "simple" | "medium" | "complex";
  title: string;
  files: Record<string, string>;
  editTargetFile: string;
  lucideIconCount: number;
  expectedLucideSubstrings?: string[];
  expectedAntd?: boolean;
  timeoutMs: number;
};

type StageSnapshot = {
  stage: string;
  elapsedMs: number;
  fileCount: number;
  bundleLen: number;
  cacheVersion: string;
  activeSlotFile: string;
  slotFiles: string[];
  cacheSize: number;
  openLog: string;
  buildLog: string;
  savedLog: string;
  lucideMarkersFound: string[];
  hasAntdMarker: boolean;
};

const COMMON_TSCONFIG = JSON.stringify(
  {
    compilerOptions: {
      target: "ES2022",
      lib: ["ES2022", "DOM", "DOM.Iterable"],
      module: "ESNext",
      moduleResolution: "Bundler",
      jsx: "react-jsx",
      strict: true,
      skipLibCheck: true,
      esModuleInterop: true,
      resolveJsonModule: true,
    },
    include: ["src"],
  },
  null,
  2,
);

const createSimpleTier = (): ProjectTier => {
  const files: Record<string, string> = {
    "package.json": JSON.stringify(
      {
        name: "poc-tier-simple",
        private: true,
        version: "1.0.0",
        dependencies: {
          react: "^19.1.0",
          "react-dom": "^19.1.0",
        },
      },
      null,
      2,
    ),
    "tsconfig.json": COMMON_TSCONFIG,
    "src/index.tsx": `import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";

const container = document.getElementById("root") ?? document.body.appendChild(document.createElement("div"));
createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
`,
    "src/styles.css": `* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  background: #f5f7fa;
  color: #1f2937;
}
.app-container {
  max-width: 720px;
  margin: 32px auto;
  padding: 24px;
  display: grid;
  gap: 16px;
}
.card {
  background: #ffffff;
  border: 1px solid #e5e7eb;
  border-radius: 10px;
  padding: 16px;
}
.row {
  display: flex;
  align-items: center;
  gap: 8px;
}
button {
  cursor: pointer;
  border: 1px solid #d1d5db;
  background: #f9fafb;
  border-radius: 6px;
  padding: 6px 12px;
}
button.primary {
  background: #2563eb;
  color: #ffffff;
  border-color: #2563eb;
}
.todo-done {
  text-decoration: line-through;
  color: #6b7280;
}
`,
    "src/components/CounterCard.tsx": `import { useState } from "react";

export interface CounterCardProps {
  onCountChange?: (value: number) => void;
}

export function CounterCard({ onCountChange }: CounterCardProps) {
  const [count, setCount] = useState(0);

  const update = (next: number) => {
    setCount(next);
    onCountChange?.(next);
  };

  return (
    <section className="card" data-marker="${MARKER_V1}">
      <h2>Interactive Counter — ${MARKER_V1}</h2>
      <p>Current value: <strong>{count}</strong></p>
      <div className="row">
        <button onClick={() => update(count - 1)}>-1</button>
        <button className="primary" onClick={() => update(count + 1)}>+1</button>
        <button onClick={() => update(0)}>Reset</button>
      </div>
    </section>
  );
}
`,
    "src/components/TodoList.tsx": `import { useState } from "react";

export interface TodoItem {
  id: number;
  text: string;
  done: boolean;
}

export interface TodoListProps {
  items: TodoItem[];
  onAdd: (text: string) => void;
  onToggle: (id: number) => void;
  onRemove: (id: number) => void;
}

export function TodoList({ items, onAdd, onToggle, onRemove }: TodoListProps) {
  const [draft, setDraft] = useState("");

  const submit = () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    onAdd(trimmed);
    setDraft("");
  };

  return (
    <section className="card">
      <h2>Task Checklist</h2>
      <div className="row">
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Add a task..."
          onKeyDown={(e) => e.key === "Enter" && submit()}
        />
        <button className="primary" onClick={submit}>Add</button>
      </div>
      <ul>
        {items.map((item) => (
          <li key={item.id} className="row">
            <input
              type="checkbox"
              checked={item.done}
              onChange={() => onToggle(item.id)}
            />
            <span className={item.done ? "todo-done" : ""}>{item.text}</span>
            <button onClick={() => onRemove(item.id)}>Remove</button>
          </li>
        ))}
      </ul>
    </section>
  );
}
`,
    "src/components/SummaryFooter.tsx": `export interface SummaryFooterProps {
  count: number;
  totalTodos: number;
  completedTodos: number;
}

export function SummaryFooter({
  count,
  totalTodos,
  completedTodos,
}: SummaryFooterProps) {
  const pending = Math.max(0, totalTodos - completedTodos);
  return (
    <footer className="card row">
      <span>Counter: {count}</span>
      <span>Total Tasks: {totalTodos}</span>
      <span>Completed: {completedTodos}</span>
      <span>Pending: {pending}</span>
    </footer>
  );
}
`,
    "src/App.tsx": `import { useMemo, useState } from "react";
import { CounterCard } from "./components/CounterCard";
import { SummaryFooter } from "./components/SummaryFooter";
import { TodoList, type TodoItem } from "./components/TodoList";

const INITIAL_TODOS: TodoItem[] = [
  { id: 1, text: "Verify cold persistent cache creation", done: true },
  { id: 2, text: "Modify source offline and reload", done: false },
  { id: 3, text: "Confirm skipped write on unchanged reload", done: false },
];

export function App() {
  const [count, setCount] = useState(0);
  const [todos, setTodos] = useState<TodoItem[]>(INITIAL_TODOS);

  const completedTodos = useMemo(
    () => todos.filter((t) => t.done).length,
    [todos],
  );

  const handleAdd = (text: string) => {
    setTodos((prev) => [...prev, { id: Date.now(), text, done: false }]);
  };

  const handleToggle = (id: number) => {
    setTodos((prev) =>
      prev.map((item) => (item.id === id ? { ...item, done: !item.done } : item)),
    );
  };

  const handleRemove = (id: number) => {
    setTodos((prev) => prev.filter((item) => item.id !== id));
  };

  return (
    <main className="app-container">
      <header className="card">
        <h1>Simple React Workspace</h1>
        <p>Pure React 19 application without icon or UI libraries.</p>
      </header>
      <CounterCard onCountChange={setCount} />
      <TodoList
        items={todos}
        onAdd={handleAdd}
        onToggle={handleToggle}
        onRemove={handleRemove}
      />
      <SummaryFooter
        count={count}
        totalTodos={todos.length}
        completedTodos={completedTodos}
      />
    </main>
  );
}
`,
  };

  return {
    id: "simple",
    title: "Simple (Pure React 19)",
    files,
    editTargetFile: "src/components/CounterCard.tsx",
    lucideIconCount: 0,
    timeoutMs: 8 * 60 * 1000,
  };
};

const createMediumTier = (): ProjectTier => {
  const files: Record<string, string> = {
    "package.json": JSON.stringify(
      {
        name: "poc-tier-medium",
        private: true,
        version: "1.0.0",
        dependencies: {
          react: "^19.1.0",
          "react-dom": "^19.1.0",
          "lucide-react": "^0.511.0",
        },
      },
      null,
      2,
    ),
    "tsconfig.json": COMMON_TSCONFIG,
    "src/index.tsx": `import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";

const container = document.getElementById("root") ?? document.body.appendChild(document.createElement("div"));
createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
`,
    "src/styles.css": `* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  background: #f1f5f9;
  color: #0f172a;
}
body.dark {
  background: #0f172a;
  color: #e2e8f0;
}
.shell {
  display: grid;
  grid-template-columns: 240px 1fr;
  min-height: 100vh;
}
.sidebar {
  background: #1e293b;
  color: #f8fafc;
  padding: 20px 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.nav-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 10px;
  border-radius: 6px;
  color: #cbd5e1;
  background: transparent;
  border: none;
  cursor: pointer;
}
.nav-item.active, .nav-item:hover {
  background: #334155;
  color: #ffffff;
}
.main {
  padding: 20px 24px;
  display: grid;
  gap: 16px;
  align-content: start;
}
.panel {
  background: #ffffff;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  padding: 16px;
}
body.dark .panel {
  background: #1e293b;
  border-color: #334155;
}
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 12px;
}
.header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.inline {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
`,
    "src/data/mockMetrics.ts": `export interface MetricRecord {
  id: string;
  title: string;
  value: string;
  delta: string;
  positive: boolean;
  icon: "zap" | "shield" | "clock";
}

export interface ActivityRecord {
  id: string;
  title: string;
  status: "done" | "warn" | "edit" | "delete";
  time: string;
}

export const INITIAL_METRICS: MetricRecord[] = [
  { id: "latency", title: "Cold Build P50", value: "1.42s", delta: "-34%", positive: true, icon: "zap" },
  { id: "integrity", title: "Cache Integrity", value: "99.98%", delta: "+0.2%", positive: true, icon: "shield" },
  { id: "hydrate", title: "Snapshot Hydrate", value: "18ms", delta: "+2ms", positive: false, icon: "clock" },
];

export const INITIAL_ACTIVITIES: ActivityRecord[] = [
  { id: "a1", title: "Snapshot flushed to OPFS", status: "done", time: "2m ago" },
  { id: "a2", title: "Detected schema mismatch on legacy key", status: "warn", time: "9m ago" },
  { id: "a3", title: "Updated MetricCards.tsx offline", status: "edit", time: "14m ago" },
  { id: "a4", title: "Pruned unreachable graph nodes", status: "delete", time: "28m ago" },
];
`,
    "src/components/Sidebar.tsx": `import {
  BarChart3,
  ChevronRight,
  FileText,
  Folder,
  Home,
  Layers,
  LogOut,
  Settings,
  Terminal,
  Users,
} from "lucide-react";

const NAV_ITEMS = [
  { id: "home", label: "Overview", Icon: Home },
  { id: "analytics", label: "Analytics", Icon: BarChart3 },
  { id: "team", label: "Team", Icon: Users },
  { id: "projects", label: "Projects", Icon: Folder },
  { id: "docs", label: "Documents", Icon: FileText },
  { id: "layers", label: "Bundles", Icon: Layers },
  { id: "logs", label: "Console", Icon: Terminal },
  { id: "settings", label: "Settings", Icon: Settings },
] as const;

export interface SidebarProps {
  activeNav: string;
  onSelect: (id: string) => void;
}

export function Sidebar({ activeNav, onSelect }: SidebarProps) {
  return (
    <aside className="sidebar">
      <div className="inline" style={{ fontWeight: 700, marginBottom: 12 }}>
        <Layers size={18} />
        <span>Icon Dashboard</span>
      </div>
      {NAV_ITEMS.map(({ id, label, Icon }) => (
        <button
          key={id}
          className={activeNav === id ? "nav-item active" : "nav-item"}
          onClick={() => onSelect(id)}
        >
          <span className="inline">
            <Icon size={16} />
            <span>{label}</span>
          </span>
          <ChevronRight size={14} />
        </button>
      ))}
      <div style={{ marginTop: "auto" }}>
        <button className="nav-item" onClick={() => onSelect("home")}>
          <span className="inline">
            <LogOut size={16} />
            <span>Sign Out</span>
          </span>
        </button>
      </div>
    </aside>
  );
}
`,
    "src/components/HeaderBar.tsx": `import { Bell, Moon, Plus, RefreshCw, Search, Sun } from "lucide-react";

export interface HeaderBarProps {
  query: string;
  dark: boolean;
  onQueryChange: (q: string) => void;
  onToggleDark: () => void;
  onRefresh: () => void;
  onAdd: () => void;
}

export function HeaderBar({
  query,
  dark,
  onQueryChange,
  onToggleDark,
  onRefresh,
  onAdd,
}: HeaderBarProps) {
  return (
    <header className="panel header">
      <div className="inline">
        <Search size={16} />
        <input
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="Search metrics..."
        />
      </div>
      <div className="inline">
        <button onClick={onRefresh} title="Refresh">
          <RefreshCw size={15} />
        </button>
        <button onClick={onAdd} title="New Entry">
          <Plus size={15} />
        </button>
        <button onClick={onToggleDark} title="Toggle Theme">
          {dark ? <Sun size={15} /> : <Moon size={15} />}
        </button>
        <button title="Notifications">
          <Bell size={15} />
        </button>
      </div>
    </header>
  );
}
`,
    "src/components/MetricCards.tsx": `import { ArrowDownRight, ArrowUpRight, Clock, Shield, Zap } from "lucide-react";
import type { MetricRecord } from "../data/mockMetrics";

const ICON_MAP = {
  zap: Zap,
  shield: Shield,
  clock: Clock,
} as const;

export interface MetricCardsProps {
  metrics: MetricRecord[];
}

export function MetricCards({ metrics }: MetricCardsProps) {
  return (
    <section className="grid" data-marker="${MARKER_V1}">
      {metrics.map((item) => {
        const Icon = ICON_MAP[item.icon];
        const Trend = item.positive ? ArrowUpRight : ArrowDownRight;
        return (
          <article key={item.id} className="panel">
            <div className="header">
              <span className="inline">
                <Icon size={16} />
                <strong>{item.title}</strong>
              </span>
              <span className="inline">
                <Trend size={14} />
                {item.delta}
              </span>
            </div>
            <div style={{ fontSize: 24, fontWeight: 700, marginTop: 8 }}>
              {item.value}
            </div>
            <small>${MARKER_V1}</small>
          </article>
        );
      })}
    </section>
  );
}
`,
    "src/components/ActivityFeed.tsx": `import { AlertTriangle, CheckCircle2, Edit3, Trash2 } from "lucide-react";
import type { ActivityRecord } from "../data/mockMetrics";

const STATUS_ICON = {
  done: CheckCircle2,
  warn: AlertTriangle,
  edit: Edit3,
  delete: Trash2,
} as const;

export interface ActivityFeedProps {
  items: ActivityRecord[];
  onDismiss: (id: string) => void;
}

export function ActivityFeed({ items, onDismiss }: ActivityFeedProps) {
  return (
    <section className="panel">
      <h3>Recent Activity</h3>
      <div style={{ display: "grid", gap: 8 }}>
        {items.map((item) => {
          const Icon = STATUS_ICON[item.status];
          return (
            <div key={item.id} className="header">
              <span className="inline">
                <Icon size={16} />
                <span>{item.title}</span>
              </span>
              <span className="inline">
                <small>{item.time}</small>
                <button onClick={() => onDismiss(item.id)}>
                  <Trash2 size={13} />
                </button>
              </span>
            </div>
          );
        })}
      </div>
    </section>
  );
}
`,
    "src/components/QuickActions.tsx": `import { Download, Filter, Upload } from "lucide-react";

export interface QuickActionsProps {
  onlyPositive: boolean;
  onToggleFilter: () => void;
  onExport: () => void;
  onImport: () => void;
}

export function QuickActions({
  onlyPositive,
  onToggleFilter,
  onExport,
  onImport,
}: QuickActionsProps) {
  return (
    <section className="panel header">
      <strong>Quick Actions</strong>
      <div className="inline">
        <button className="inline" onClick={onToggleFilter}>
          <Filter size={14} />
          <span>{onlyPositive ? "Showing Positive" : "Filter Positive"}</span>
        </button>
        <button className="inline" onClick={onExport}>
          <Download size={14} />
          <span>Export</span>
        </button>
        <button className="inline" onClick={onImport}>
          <Upload size={14} />
          <span>Import</span>
        </button>
      </div>
    </section>
  );
}
`,
    "src/App.tsx": `import { useEffect, useMemo, useState } from "react";
import { ActivityFeed } from "./components/ActivityFeed";
import { HeaderBar } from "./components/HeaderBar";
import { MetricCards } from "./components/MetricCards";
import { QuickActions } from "./components/QuickActions";
import { Sidebar } from "./components/Sidebar";
import {
  INITIAL_ACTIVITIES,
  INITIAL_METRICS,
  type ActivityRecord,
} from "./data/mockMetrics";

export function App() {
  const [activeNav, setActiveNav] = useState("home");
  const [query, setQuery] = useState("");
  const [dark, setDark] = useState(false);
  const [onlyPositive, setOnlyPositive] = useState(false);
  const [activities, setActivities] =
    useState<ActivityRecord[]>(INITIAL_ACTIVITIES);

  useEffect(() => {
    document.body.classList.toggle("dark", dark);
  }, [dark]);

  const filteredMetrics = useMemo(() => {
    return INITIAL_METRICS.filter((m) => {
      if (onlyPositive && !m.positive) return false;
      if (query && !m.title.toLowerCase().includes(query.toLowerCase())) {
        return false;
      }
      return true;
    });
  }, [onlyPositive, query]);

  return (
    <div className="shell">
      <Sidebar activeNav={activeNav} onSelect={setActiveNav} />
      <main className="main">
        <HeaderBar
          query={query}
          dark={dark}
          onQueryChange={setQuery}
          onToggleDark={() => setDark((d) => !d)}
          onRefresh={() =>
            setActivities((prev) => [
              {
                id: \`r-\${Date.now()}\`,
                title: "Refreshed dashboard metrics",
                status: "done",
                time: "just now",
              },
              ...prev,
            ])
          }
          onAdd={() =>
            setActivities((prev) => [
              {
                id: \`n-\${Date.now()}\`,
                title: "Added custom benchmark note",
                status: "edit",
                time: "just now",
              },
              ...prev,
            ])
          }
        />
        <QuickActions
          onlyPositive={onlyPositive}
          onToggleFilter={() => setOnlyPositive((v) => !v)}
          onExport={() => setQuery("")}
          onImport={() => setActiveNav("projects")}
        />
        <MetricCards metrics={filteredMetrics} />
        <ActivityFeed
          items={activities}
          onDismiss={(id) =>
            setActivities((prev) => prev.filter((item) => item.id !== id))
          }
        />
      </main>
    </div>
  );
}
`,
  };

  return {
    id: "medium",
    title: "Medium (React 19 + lucide-react, 28 icons)",
    files,
    editTargetFile: "src/components/MetricCards.tsx",
    lucideIconCount: 28,
    expectedLucideSubstrings: [
      "lucide",
      "refresh-cw",
      "alert-triangle",
      "arrow-up-right",
      "layers",
    ],
    timeoutMs: 10 * 60 * 1000,
  };
};

const COMPLEX_MODULE_SPECS: Array<{
  num: string;
  title: string;
  group: "overview" | "projects" | "analytics" | "settings";
  icons: [string, string, string];
  baseValue: number;
  tag: string;
}> = [
  { num: "01", title: "Build Pipeline", group: "overview", icons: ["Zap", "Activity", "CheckCircle2"], baseValue: 94, tag: "CI" },
  { num: "02", title: "Security Audit", group: "overview", icons: ["Shield", "Lock", "Key"], baseValue: 98, tag: "SEC" },
  { num: "03", title: "User Directory", group: "overview", icons: ["Users", "Mail", "Phone"], baseValue: 82, tag: "IAM" },
  { num: "04", title: "Region Health", group: "overview", icons: ["Globe", "MapPin", "Wifi"], baseValue: 99, tag: "NET" },
  { num: "05", title: "Release Velocity", group: "overview", icons: ["TrendingUp", "TrendingDown", "Target"], baseValue: 76, tag: "REL" },
  { num: "06", title: "Cluster Capacity", group: "overview", icons: ["Server", "Cpu", "HardDrive"], baseValue: 68, tag: "INFRA" },
  { num: "07", title: "Alert Stream", group: "overview", icons: ["AlertTriangle", "AlertCircle", "Bell"], baseValue: 89, tag: "OPS" },
  { num: "08", title: "Repository Index", group: "projects", icons: ["GitBranch", "Code", "Terminal"], baseValue: 91, tag: "GIT" },
  { num: "09", title: "Package Registry", group: "projects", icons: ["Package", "Layers", "Archive"], baseValue: 87, tag: "PKG" },
  { num: "10", title: "Document Vault", group: "projects", icons: ["Folder", "FileText", "Clipboard"], baseValue: 73, tag: "DOC" },
  { num: "11", title: "Review Queue", group: "projects", icons: ["Inbox", "Send", "Share2"], baseValue: 64, tag: "PR" },
  { num: "12", title: "Asset Manager", group: "projects", icons: ["Copy", "Download", "Upload"], baseValue: 79, tag: "CDN" },
  { num: "13", title: "Bookmark Hub", group: "projects", icons: ["Star", "Heart", "Bookmark"], baseValue: 85, tag: "UX" },
  { num: "14", title: "Issue Triage", group: "projects", icons: ["Flag", "Hash", "MessageSquare"], baseValue: 71, tag: "BUG" },
  { num: "15", title: "Traffic Funnel", group: "analytics", icons: ["BarChart2", "BarChart3", "PieChart"], baseValue: 88, tag: "BI" },
  { num: "16", title: "Query Profiler", group: "analytics", icons: ["Database", "Search", "Filter"], baseValue: 92, tag: "SQL" },
  { num: "17", title: "SLA Tracker", group: "analytics", icons: ["Clock", "Calendar", "Award"], baseValue: 96, tag: "SLA" },
  { num: "18", title: "Billing Metrics", group: "analytics", icons: ["ShoppingCart", "CreditCard", "DollarSign"], baseValue: 81, tag: "FIN" },
  { num: "19", title: "Runtime Tuning", group: "settings", icons: ["Sliders", "Wrench", "RefreshCw"], baseValue: 74, tag: "CFG" },
  { num: "20", title: "Access Controls", group: "settings", icons: ["Unlock", "Eye", "EyeOff"], baseValue: 90, tag: "RBAC" },
];

const createComplexTier = (): ProjectTier => {
  const uniqueIcons = new Set<string>();
  const files: Record<string, string> = {
    "package.json": JSON.stringify(
      {
        name: "poc-tier-complex",
        private: true,
        version: "1.0.0",
        dependencies: {
          react: "^19.1.0",
          "react-dom": "^19.1.0",
          "lucide-react": "^0.511.0",
          antd: "^5.24.0",
        },
      },
      null,
      2,
    ),
    "tsconfig.json": COMMON_TSCONFIG,
    "src/index.tsx": `import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";

const container = document.getElementById("root") ?? document.body.appendChild(document.createElement("div"));
createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
`,
    "src/styles.css": `body {
  margin: 0;
  background: #f5f5f5;
}
.module-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 16px;
}
.icon-row {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
`,
  };

  for (const spec of COMPLEX_MODULE_SPECS) {
    const [i1, i2, i3] = spec.icons;
    uniqueIcons.add(i1);
    uniqueIcons.add(i2);
    uniqueIcons.add(i3);
    const markerLine =
      spec.num === "01"
        ? `      <Tag color="blue">${MARKER_V1}</Tag>`
        : `      <Tag color="geekblue">${spec.tag}</Tag>`;
    const markerAttr = spec.num === "01" ? ` data-marker="${MARKER_V1}"` : "";

    files[`src/modules/FeatureModule${spec.num}.tsx`] = `import { useState } from "react";
import { Button, Card, Progress, Space, Statistic, Switch, Tag } from "antd";
import { ${i1}, ${i2}, ${i3} } from "lucide-react";

export function FeatureModule${spec.num}() {
  const [enabled, setEnabled] = useState(true);
  const [score, setScore] = useState(${spec.baseValue});

  return (
    <Card
      size="small"${markerAttr}
      title={
        <span className="icon-row">
          <${i1} size={15} />
          <span>${spec.title}</span>
        </span>
      }
      extra={
        <Switch size="small" checked={enabled} onChange={setEnabled} />
      }
    >
      <Space direction="vertical" style={{ width: "100%" }} size="small">
        <Statistic
          title="Health Score"
          value={score}
          suffix="%"
          prefix={<${i2} size={14} />}
        />
        <Progress percent={score} status={enabled ? "active" : "exception"} size="small" />
        <Space wrap>
${markerLine}
          <Button
            size="small"
            icon={<${i3} size={13} />}
            onClick={() => setScore((v) => (v >= 100 ? ${spec.baseValue} : v + 1))}
          >
            Bump
          </Button>
        </Space>
      </Space>
    </Card>
  );
}
`;
  }

  for (const extraIcon of [
    "Home",
    "Settings",
    "Plus",
    "Minus",
    "Trash2",
    "Edit3",
    "Check",
    "Info",
    "Sun",
    "Moon",
    "ChevronRight",
    "ChevronDown",
    "LogOut",
    "Compass",
    "ArrowUpRight",
    "ArrowDownRight",
    "ExternalLink",
    "Menu",
    "X",
    "MoreHorizontal",
  ]) {
    uniqueIcons.add(extraIcon);
  }

  files["src/layout/AppShell.tsx"] = `import type { ReactNode } from "react";
import { Badge, Button, Input, Layout, Menu, Space, Tooltip } from "antd";
import {
  BarChart3,
  Bell,
  Compass,
  Folder,
  Home,
  LogOut,
  Menu as MenuIcon,
  Moon,
  Search,
  Settings,
  Sun,
} from "lucide-react";

const { Header, Sider, Content } = Layout;

export interface AppShellProps {
  activePage: string;
  collapsed: boolean;
  dark: boolean;
  onSelectPage: (page: string) => void;
  onToggleCollapsed: () => void;
  onToggleDark: () => void;
  children: ReactNode;
}

export function AppShell({
  activePage,
  collapsed,
  dark,
  onSelectPage,
  onToggleCollapsed,
  onToggleDark,
  children,
}: AppShellProps) {
  return (
    <Layout style={{ minHeight: "100vh" }}>
      <Sider collapsible collapsed={collapsed} onCollapse={onToggleCollapsed}>
        <div style={{ color: "#fff", padding: 16, fontWeight: 700 }} className="icon-row">
          <Compass size={18} />
          {!collapsed && <span>Ops Console</span>}
        </div>
        <Menu
          theme="dark"
          mode="inline"
          selectedKeys={[activePage]}
          onClick={(e) => onSelectPage(e.key)}
          items={[
            { key: "overview", icon: <Home size={15} />, label: "Overview" },
            { key: "projects", icon: <Folder size={15} />, label: "Projects" },
            { key: "analytics", icon: <BarChart3 size={15} />, label: "Analytics" },
            { key: "settings", icon: <Settings size={15} />, label: "Settings" },
          ]}
        />
      </Sider>
      <Layout>
        <Header
          style={{
            background: dark ? "#141414" : "#fff",
            padding: "0 20px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <Space>
            <Button icon={<MenuIcon size={15} />} onClick={onToggleCollapsed} />
            <Input
              prefix={<Search size={14} />}
              placeholder="Global search..."
              style={{ width: 220 }}
            />
          </Space>
          <Space>
            <Tooltip title="Toggle theme">
              <Button icon={dark ? <Sun size={15} /> : <Moon size={15} />} onClick={onToggleDark} />
            </Tooltip>
            <Badge count={3}>
              <Button icon={<Bell size={15} />} />
            </Badge>
            <Button icon={<LogOut size={15} />}>Exit</Button>
          </Space>
        </Header>
        <Content style={{ padding: 20 }}>{children}</Content>
      </Layout>
    </Layout>
  );
}
`;

  files["src/pages/OverviewPage.tsx"] = `import { Alert, Card, Col, Progress, Row, Statistic, Tag } from "antd";
import { ArrowDownRight, ArrowUpRight, Check, Info } from "lucide-react";
import { FeatureModule01 } from "../modules/FeatureModule01";
import { FeatureModule02 } from "../modules/FeatureModule02";
import { FeatureModule03 } from "../modules/FeatureModule03";
import { FeatureModule04 } from "../modules/FeatureModule04";
import { FeatureModule05 } from "../modules/FeatureModule05";
import { FeatureModule06 } from "../modules/FeatureModule06";
import { FeatureModule07 } from "../modules/FeatureModule07";

export function OverviewPage() {
  return (
    <div style={{ display: "grid", gap: 16 }}>
      <Alert
        type="info"
        showIcon
        icon={<Info size={16} />}
        message="Persistent cache active across cold reloads"
        action={<Tag color="green" icon={<Check size={12} />}>Synced</Tag>}
      />
      <Row gutter={[16, 16]}>
        <Col xs={24} sm={12} lg={8}>
          <Card>
            <Statistic title="Cache Hit Rate" value={96.4} suffix="%" prefix={<ArrowUpRight size={15} />} />
          </Card>
        </Col>
        <Col xs={24} sm={12} lg={8}>
          <Card>
            <Statistic title="Build Delta" value={-42} suffix="%" prefix={<ArrowDownRight size={15} />} />
          </Card>
        </Col>
        <Col xs={24} sm={24} lg={8}>
          <Card>
            <div style={{ marginBottom: 8 }}>Snapshot Compression</div>
            <Progress percent={62} />
          </Card>
        </Col>
      </Row>
      <div className="module-grid">
        <FeatureModule01 />
        <FeatureModule02 />
        <FeatureModule03 />
        <FeatureModule04 />
        <FeatureModule05 />
        <FeatureModule06 />
        <FeatureModule07 />
      </div>
    </div>
  );
}
`;

  files["src/pages/ProjectsPage.tsx"] = `import { useState } from "react";
import { Button, Input, Modal, Select, Space, Table, Tag } from "antd";
import { ChevronDown, Edit3, ExternalLink, MoreHorizontal, Plus, Trash2, X } from "lucide-react";
import { FeatureModule08 } from "../modules/FeatureModule08";
import { FeatureModule09 } from "../modules/FeatureModule09";
import { FeatureModule10 } from "../modules/FeatureModule10";
import { FeatureModule11 } from "../modules/FeatureModule11";
import { FeatureModule12 } from "../modules/FeatureModule12";
import { FeatureModule13 } from "../modules/FeatureModule13";
import { FeatureModule14 } from "../modules/FeatureModule14";

const ROWS = [
  { key: "1", name: "web-portal", env: "prod", status: "healthy" },
  { key: "2", name: "design-system", env: "staging", status: "building" },
  { key: "3", name: "metrics-ui", env: "dev", status: "healthy" },
];

export function ProjectsPage() {
  const [modalOpen, setModalOpen] = useState(false);
  const [envFilter, setEnvFilter] = useState("all");

  const data = ROWS.filter((r) => envFilter === "all" || r.env === envFilter);

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <Space wrap>
        <Input placeholder="Filter projects..." style={{ width: 200 }} />
        <Select
          value={envFilter}
          onChange={setEnvFilter}
          suffixIcon={<ChevronDown size={14} />}
          style={{ width: 140 }}
          options={[
            { value: "all", label: "All Envs" },
            { value: "prod", label: "Production" },
            { value: "staging", label: "Staging" },
            { value: "dev", label: "Dev" },
          ]}
        />
        <Button type="primary" icon={<Plus size={14} />} onClick={() => setModalOpen(true)}>
          New Project
        </Button>
      </Space>
      <Table
        size="small"
        dataSource={data}
        pagination={false}
        columns={[
          { title: "Project", dataIndex: "name" },
          { title: "Env", dataIndex: "env", render: (v: string) => <Tag>{v}</Tag> },
          { title: "Status", dataIndex: "status" },
          {
            title: "Actions",
            render: () => (
              <Space>
                <Button size="small" icon={<Edit3 size={13} />} />
                <Button size="small" icon={<ExternalLink size={13} />} />
                <Button size="small" danger icon={<Trash2 size={13} />} />
                <Button size="small" icon={<MoreHorizontal size={13} />} />
              </Space>
            ),
          },
        ]}
      />
      <Modal
        title="Create Project"
        open={modalOpen}
        closeIcon={<X size={15} />}
        onCancel={() => setModalOpen(false)}
        onOk={() => setModalOpen(false)}
      >
        <Input placeholder="Project name" />
      </Modal>
      <div className="module-grid">
        <FeatureModule08 />
        <FeatureModule09 />
        <FeatureModule10 />
        <FeatureModule11 />
        <FeatureModule12 />
        <FeatureModule13 />
        <FeatureModule14 />
      </div>
    </div>
  );
}
`;

  files["src/pages/AnalyticsPage.tsx"] = `import { useState } from "react";
import { Card, Descriptions, Progress, Segmented, Tabs } from "antd";
import { ChevronRight, Minus, Plus } from "lucide-react";
import { FeatureModule15 } from "../modules/FeatureModule15";
import { FeatureModule16 } from "../modules/FeatureModule16";
import { FeatureModule17 } from "../modules/FeatureModule17";
import { FeatureModule18 } from "../modules/FeatureModule18";

export function AnalyticsPage() {
  const [range, setRange] = useState<string>("7d");
  const [delta, setDelta] = useState(72);

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <Segmented value={range} onChange={(v) => setRange(String(v))} options={["24h", "7d", "30d"]} />
      <Tabs
        items={[
          {
            key: "summary",
            label: "Summary",
            children: (
              <Card>
                <Descriptions title={\`Window: \${range}\`} bordered size="small">
                  <Descriptions.Item label="Cold P50">1.9s</Descriptions.Item>
                  <Descriptions.Item label="Warm-Cold P50">0.4s</Descriptions.Item>
                  <Descriptions.Item label="Modules">28</Descriptions.Item>
                </Descriptions>
                <div style={{ marginTop: 12, display: "flex", gap: 8, alignItems: "center" }}>
                  <Minus size={14} onClick={() => setDelta((d) => Math.max(0, d - 5))} />
                  <Progress percent={delta} style={{ flex: 1 }} />
                  <Plus size={14} onClick={() => setDelta((d) => Math.min(100, d + 5))} />
                  <ChevronRight size={14} />
                </div>
              </Card>
            ),
          },
          { key: "detail", label: "Breakdown", children: <Card>Snapshot delta telemetry</Card> },
        ]}
      />
      <div className="module-grid">
        <FeatureModule15 />
        <FeatureModule16 />
        <FeatureModule17 />
        <FeatureModule18 />
      </div>
    </div>
  );
}
`;

  files["src/pages/SettingsPage.tsx"] = `import { Button, Card, Divider, Form, Input, Select, Switch } from "antd";
import { FeatureModule19 } from "../modules/FeatureModule19";
import { FeatureModule20 } from "../modules/FeatureModule20";

export function SettingsPage() {
  return (
    <div style={{ display: "grid", gap: 16 }}>
      <Card title="Cache Configuration">
        <Form layout="vertical" initialValues={{ dir: ".turbopack", mode: "fast", enabled: true }}>
          <Form.Item label="Cache Directory" name="dir">
            <Input />
          </Form.Item>
          <Form.Item label="Compression Mode" name="mode">
            <Select
              options={[
                { value: "fast", label: "Deflate Fast" },
                { value: "balanced", label: "Balanced" },
              ]}
            />
          </Form.Item>
          <Form.Item label="Enable Persistent Caching" name="enabled" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Button type="primary" htmlType="submit">Save Preferences</Button>
        </Form>
        <Divider />
      </Card>
      <div className="module-grid">
        <FeatureModule19 />
        <FeatureModule20 />
      </div>
    </div>
  );
}
`;

  files["src/App.tsx"] = `import { useState } from "react";
import { ConfigProvider, theme } from "antd";
import { AppShell } from "./layout/AppShell";
import { AnalyticsPage } from "./pages/AnalyticsPage";
import { OverviewPage } from "./pages/OverviewPage";
import { ProjectsPage } from "./pages/ProjectsPage";
import { SettingsPage } from "./pages/SettingsPage";

export function App() {
  const [activePage, setActivePage] = useState("overview");
  const [collapsed, setCollapsed] = useState(false);
  const [dark, setDark] = useState(false);

  return (
    <ConfigProvider
      theme={{
        algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm,
      }}
    >
      <AppShell
        activePage={activePage}
        collapsed={collapsed}
        dark={dark}
        onSelectPage={setActivePage}
        onToggleCollapsed={() => setCollapsed((v) => !v)}
        onToggleDark={() => setDark((v) => !v)}
      >
        <div hidden={activePage !== "overview"}><OverviewPage /></div>
        <div hidden={activePage !== "projects"}><ProjectsPage /></div>
        <div hidden={activePage !== "analytics"}><AnalyticsPage /></div>
        <div hidden={activePage !== "settings"}><SettingsPage /></div>
      </AppShell>
    </ConfigProvider>
  );
}
`;

  return {
    id: "complex",
    title: "Complex (React 19 + lucide-react + antd + 28 source files)",
    files,
    editTargetFile: "src/modules/FeatureModule01.tsx",
    lucideIconCount: uniqueIcons.size,
    expectedLucideSubstrings: [
      "lucide",
      "shield",
      "database",
      "bar-chart-3",
      "refresh-cw",
    ],
    expectedAntd: true,
    timeoutMs: 12 * 60 * 1000,
  };
};

const TIERS: ProjectTier[] = [
  createSimpleTier(),
  createMediumTier(),
  createComplexTier(),
];

const collectConsoleMessages = (page: Page) => {
  const messages: string[] = [];
  page.on("console", (message) => {
    const text = message.text();
    messages.push(text);
    const prefix = `[browser:${message.type()}]`;
    if (message.type() === "error") {
      console.error(`${prefix} ${text}`);
    } else if (
      text.includes("[persistent-cache]") ||
      text.includes("persistent cache has been deleted") ||
      text.includes("build finished") ||
      text.includes("WARN") ||
      text.includes("ERROR") ||
      text.includes("panic")
    ) {
      console.log(`${prefix} ${text}`);
    }
  });
  return messages;
};

const waitForProjectReady = async (page: Page) => {
  await expect(page.getByTestId("utooweb-demo")).toBeVisible({
    timeout: 60 * 1000,
  });
  await expect
    .poll(() => page.evaluate(() => Boolean((window as any).project)), {
      timeout: 5 * 60 * 1000,
    })
    .toBe(true);
  await expect(page.getByTestId("build-project-button")).toBeEnabled({
    timeout: 5 * 60 * 1000,
  });
};

const waitForConsoleMatch = async (
  messages: string[],
  pattern: RegExp,
  startIndex: number,
  timeout = 2 * 60 * 1000,
) => {
  let matched = "";
  await expect
    .poll(
      () => {
        const hit = messages.slice(startIndex).find((m) => pattern.test(m));
        if (hit) {
          matched = hit;
          return true;
        }
        return false;
      },
      {
        message: `waiting for console matching ${pattern}`,
        timeout,
      },
    )
    .toBe(true);
  return matched;
};

const cleanProjectRoot = async (page: Page) => {
  await page.evaluate(async () => {
    const project = (window as any).project;
    const entries = await project.readdir(".");
    for (const entry of entries) {
      try {
        await project.rm(entry.name, { recursive: true, force: true });
      } catch {
        // ignore missing entries
      }
    }
  });
};

const writeProjectFilesAndInstall = async (page: Page, tier: ProjectTier) => {
  return page.evaluate(
    async ({ files, registry }) => {
      const project = (window as any).project;
      if (!project) {
        throw new Error("window.project is not initialized");
      }

      const createdDirs = new Set<string>();
      for (const [filePath, content] of Object.entries(files)) {
        const lastSlash = filePath.lastIndexOf("/");
        if (lastSlash !== -1) {
          const dirPath = filePath.slice(0, lastSlash);
          if (!createdDirs.has(dirPath)) {
            await project.mkdir(dirPath, { recursive: true });
            createdDirs.add(dirPath);
          }
        }
        await project.writeFile(filePath, content, "utf8");
      }

      const installStart = performance.now();
      const lockfile: string = await project.deps({
        registry,
        concurrency: 20,
      });
      await project.writeFile("package-lock.json", lockfile, "utf8");
      await project.install(lockfile, { maxConcurrentDownloads: 20 });
      return {
        installMs: Math.round(performance.now() - installStart),
        lockfileLen: lockfile.length,
      };
    },
    {
      files: tier.files,
      registry:
        process.env.UTOO_E2E_REGISTRY || "https://registry.npmjs.org",
    },
  );
};

const replaceMarkerInFile = async (
  page: Page,
  filePath: string,
  fromMarker: string,
  toMarker: string,
) => {
  await page.evaluate(
    async ({ targetPath, prev, next }) => {
      const project = (window as any).project;
      const original: string = await project.readFile(targetPath, "utf8");
      if (!original.includes(prev)) {
        throw new Error(`Expected marker ${prev} in ${targetPath}`);
      }
      const updated = original.split(prev).join(next);
      await project.writeFile(targetPath, updated, "utf8");
    },
    { targetPath: filePath, prev: fromMarker, next: toMarker },
  );
};

const readDistAndCache = async (
  page: Page,
  expectedLucideSubstrings: string[] = [],
  distDir = ".poc-dist",
) => {
  return page.evaluate(
    async ({ lucideChecks, outDir }) => {
      const project = (window as any).project;
      const files: string[] = [];
      let bundleJs = "";
      const walk = async (dir: string): Promise<void> => {
        const entries = await project.readdir(dir);
        for (const entry of entries) {
          const fullPath = `${dir}/${entry.name}`;
          if (entry.isDirectory()) {
            await walk(fullPath);
          } else {
            files.push(fullPath.replace(new RegExp(`^${outDir}/`), ""));
            if (entry.name.endsWith(".js")) {
              bundleJs += `\n${await project.readFile(fullPath, "utf8")}`;
            }
          }
        }
      };
      await walk(outDir);
      files.sort();

      let statsLen = 0;
      try {
        const stats = await project.readFile(`${outDir}/stats.json`, "utf8");
        statsLen = stats.length;
      } catch {
        // dev mode may omit stats
      }

      const versions: string[] = [];
      try {
        const versionEntries = await project.readdir(".turbopack/.cache/turbopack");
        for (const entry of versionEntries) {
          if (entry.isDirectory()) {
            versions.push(entry.name);
          }
        }
      } catch {
        // no persistent cache directory
      }

      let cacheVersion = "";
      let slotFiles: string[] = [];
      let activeSlotFile = "";
      let cacheSize = 0;
      let cacheMagic = "";
      let manifestGeneration = 0;

      if (versions.length > 0) {
        cacheVersion = versions[0];
        const versionDir = `.turbopack/.cache/turbopack/${cacheVersion}`;
        const entries = await project.readdir(versionDir);
        slotFiles = entries
          .map((e: { name: string }) => e.name)
          .filter((name: string) => name.startsWith("slot-") && name.endsWith(".bin"))
          .sort();
        const manifestRaw: string = await project.readFile(
          `${versionDir}/manifest.json`,
          "utf8",
        );
        const manifest = JSON.parse(manifestRaw) as {
          activeSlot: "a" | "b";
          generation: number;
        };
        activeSlotFile = `slot-${manifest.activeSlot}.bin`;
        manifestGeneration = manifest.generation;
        const cacheBytes: Uint8Array = await project.readFile(
          `${versionDir}/${activeSlotFile}`,
        );
        cacheSize = cacheBytes.byteLength;
        cacheMagic = String.fromCharCode(...cacheBytes.slice(0, 16));
      }

      const lucideMarkersFound = lucideChecks.filter((needle) =>
        bundleJs.includes(needle),
      );

      return {
        statsLen,
        bundleLen: bundleJs.length,
        files,
        hasV1Marker: bundleJs.includes("TIER_MARKER_V1"),
        hasV2Marker: bundleJs.includes("TIER_MARKER_V2"),
        hasV3Marker: bundleJs.includes("TIER_MARKER_V3"),
        hasDevV4Marker: bundleJs.includes("TIER_MARKER_DEV_V4"),
        lucideMarkersFound,
        hasAntdMarker:
          bundleJs.includes("ant-design") ||
          bundleJs.includes("antd") ||
          bundleJs.includes("getPrefixCls") ||
          bundleJs.includes("anticon"),
        cacheVersions: versions,
        cacheVersion,
        slotFiles,
        activeSlotFile,
        manifestGeneration,
        cacheSize,
        cacheMagic,
      };
    },
    { lucideChecks: expectedLucideSubstrings, outDir: distDir },
  );
};

const runBuildAndInspect = async (
  page: Page,
  options: {
    persistentCaching?: boolean;
    configPersistentCaching?: boolean;
    ignorePersistentCache?: boolean;
    cleanup?: boolean;
    mode?: "development" | "production";
    outputPath?: string;
    expectedLucideSubstrings?: string[];
  } = {},
) => {
  const outPath = options.outputPath ?? ".poc-dist";
  const buildMeta = await page.evaluate(
    async ({
      persistentCaching,
      configPersistentCaching,
      ignorePersistentCache,
      cleanup,
      mode,
      outputPath,
    }) => {
      const project = (window as any).project;
      if (!project) {
        throw new Error("window.project is not initialized");
      }
      const start = performance.now();
      const res = await project.build({
        ...(persistentCaching === undefined ? {} : { persistentCaching }),
        ...(ignorePersistentCache === undefined
          ? {}
          : { ignorePersistentCache }),
        ...(cleanup === undefined ? {} : { cleanup }),
        config: {
          entry: [{ import: "./src/index.tsx", name: "index" }],
          output: {
            path: outputPath,
            publicPath: `/preview/${outputPath}`,
            clean: true,
          },
          ...(mode === undefined ? {} : { mode }),
          ...(configPersistentCaching === undefined
            ? {}
            : { persistentCaching: configPersistentCaching }),
          nodePolyFill: true,
          stats: true,
        },
      });
      const elapsedMs = Math.round(performance.now() - start);
      const issues: Array<{ severity?: string; title?: unknown; filePath?: string }> =
        Array.isArray(res?.issues) ? res.issues : [];
      const fatalIssues = issues.filter(
        (issue) =>
          issue.severity === "error" ||
          issue.severity === "fatal" ||
          issue.severity === "bug",
      );
      return {
        elapsedMs,
        issuesCount: issues.length,
        fatalIssues,
      };
    },
    {
      persistentCaching: options.persistentCaching,
      configPersistentCaching: options.configPersistentCaching,
      ignorePersistentCache: options.ignorePersistentCache,
      cleanup: options.cleanup,
      mode: options.mode,
      outputPath: outPath,
    },
  );
  const inspect = await readDistAndCache(
    page,
    options.expectedLucideSubstrings ?? [],
    outPath,
  );
  return { ...buildMeta, ...inspect };
};

const disablePersistentCache = process.env.POC_DISABLE_CACHE === "1";

for (const tier of TIERS) {
  const perfTag = tier.id === "simple" ? "" : " @perf";
  test(`persistent cache [${tier.id}]${perfTag}: ${tier.title}`, async ({ page }) => {
    test.setTimeout(tier.timeoutMs);

    const consoleMessages = collectConsoleMessages(page);
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));

    await page.goto("/?e2eEmptyProject=1");
    await waitForProjectReady(page);
    await cleanProjectRoot(page);

    const sourceFileCount = Object.keys(tier.files).filter((p) =>
      p.startsWith("src/"),
    ).length;
    const { installMs, lockfileLen } = await writeProjectFilesAndInstall(
      page,
      tier,
    );
    console.log(`[CACHE ${tier.id}] setup complete`, {
      sourceFileCount,
      lucideIconCount: tier.lucideIconCount,
      installMs,
      lockfileLen,
      persistentCaching: !disablePersistentCache,
    });

    const summaries: StageSnapshot[] = [];

    const captureStage = async (
      stage: string,
      startIndex: number,
      result: Awaited<ReturnType<typeof runBuildAndInspect>>,
    ) => {
      const openLog = disablePersistentCache
        ? ""
        : await waitForConsoleMatch(
            consoleMessages,
            OPEN_LOG_PATTERN,
            startIndex,
            15 * 1000,
          );
      const buildLog = await waitForConsoleMatch(
        consoleMessages,
        BUILD_LOG_PATTERN,
        startIndex,
        15 * 1000,
      );
      const savedLog = disablePersistentCache
        ? ""
        : await waitForConsoleMatch(
            consoleMessages,
            SAVED_LOG_PATTERN,
            startIndex,
            15 * 1000,
          );
      const snapshot: StageSnapshot = {
        stage,
        elapsedMs: result.elapsedMs,
        fileCount: result.files.length,
        bundleLen: result.bundleLen,
        cacheVersion: result.cacheVersion,
        activeSlotFile: result.activeSlotFile,
        slotFiles: result.slotFiles,
        cacheSize: result.cacheSize,
        openLog: openLog.trim(),
        buildLog: buildLog.trim(),
        savedLog: savedLog.trim(),
        lucideMarkersFound: result.lucideMarkersFound,
        hasAntdMarker: result.hasAntdMarker,
      };
      summaries.push(snapshot);
      console.log(`[CACHE ${tier.id} ${stage}]`, snapshot);
      return snapshot;
    };

    const assertValid = (
      result: Awaited<ReturnType<typeof runBuildAndInspect>>,
      stage: string,
    ) => {
      if (result.fatalIssues.length > 0) {
        console.error(
          `[CACHE ${tier.id} ${stage}] fatal issues:`,
          JSON.stringify(result.fatalIssues, null, 2),
        );
      }
      expect(result.fatalIssues, `${tier.id} ${stage} fatal issues`).toEqual([]);
      if (disablePersistentCache) {
        expect(result.cacheVersions).toEqual([]);
      } else {
        expect(result.cacheVersions).toHaveLength(1);
        expect(result.slotFiles).toEqual([result.activeSlotFile]);
        expect(result.cacheMagic).toBe("UTOO_WASM_CACHE2");
        expect(result.cacheSize).toBeGreaterThan(1024);
      }
      if (tier.expectedLucideSubstrings?.length) {
        expect(result.lucideMarkersFound.length).toBeGreaterThanOrEqual(
          Math.min(3, tier.expectedLucideSubstrings.length),
        );
      }
      if (tier.expectedAntd) {
        expect(result.hasAntdMarker).toBe(true);
      }
    };

    // Stage 1: Cold build #1
    const s1Start = consoleMessages.length;
    const s1Result = await runBuildAndInspect(page, {
      persistentCaching: !disablePersistentCache,
      expectedLucideSubstrings: tier.expectedLucideSubstrings,
    });
    assertValid(s1Result, "Stage 1");
    const s1 = await captureStage("Stage 1 Cold", s1Start, s1Result);
    if (!disablePersistentCache) {
      expect(s1.openLog).toContain("hit=false");
      expect(s1.openLog).toContain("state=no_cache");
      expect(s1.savedLog).toContain("skipped_write=false");
      expect(s1Result.activeSlotFile).toBe("slot-a.bin");
      expect(s1Result.manifestGeneration).toBe(1);
    }
    expect(s1Result.hasV1Marker).toBe(true);
    expect(s1Result.hasV2Marker).toBe(false);

    // Stage 2: Offline edit V1 -> V2 BEFORE full page.reload()
    await replaceMarkerInFile(page, tier.editTargetFile, MARKER_V1, MARKER_V2);
    await page.reload();
    await waitForProjectReady(page);
    const s2Start = consoleMessages.length;
    const s2Result = await runBuildAndInspect(page, {
      persistentCaching: !disablePersistentCache,
      expectedLucideSubstrings: tier.expectedLucideSubstrings,
    });
    assertValid(s2Result, "Stage 2");
    const s2 = await captureStage(
      "Stage 2 Reload + Offline Edit V2",
      s2Start,
      s2Result,
    );
    if (!disablePersistentCache) {
      expect(s2.openLog).toContain("hit=true");
      expect(s2.openLog).toContain("state=cached");
      expect(s2.savedLog).toContain("had_new_data=true");
      expect(s2.savedLog).toContain("skipped_write=false");
      expect(s2Result.activeSlotFile).toBe("slot-b.bin");
      expect(s2Result.manifestGeneration).toBe(2);
    }
    expect(s2Result.hasV2Marker).toBe(true);
    expect(s2Result.hasV1Marker).toBe(false);

    // Stage 3: Full page.reload() with NO code changes
    await page.reload();
    await waitForProjectReady(page);
    const s3Start = consoleMessages.length;
    const s3Result = await runBuildAndInspect(page, {
      persistentCaching: !disablePersistentCache,
      expectedLucideSubstrings: tier.expectedLucideSubstrings,
    });
    assertValid(s3Result, "Stage 3");
    const s3 = await captureStage("Stage 3 Reload No Edit", s3Start, s3Result);
    if (!disablePersistentCache) {
      expect(s3.openLog).toContain("hit=true");
      expect(s3.openLog).toContain("state=cached");
      expect(s3.savedLog).toContain("had_new_data=false");
      expect(s3.savedLog).toContain("skipped_write=true");
      expect(s3Result.activeSlotFile).toBe("slot-b.bin");
      expect(s3Result.manifestGeneration).toBe(2);
    }
    expect(s3Result.hasV2Marker).toBe(true);
    expect(s3Result.files).toEqual(s2Result.files);

    // Stage 4: Second offline edit V2 -> V3 BEFORE full page.reload()
    await replaceMarkerInFile(page, tier.editTargetFile, MARKER_V2, MARKER_V3);
    await page.reload();
    await waitForProjectReady(page);
    const s4Start = consoleMessages.length;
    const s4Result = await runBuildAndInspect(page, {
      persistentCaching: !disablePersistentCache,
      expectedLucideSubstrings: tier.expectedLucideSubstrings,
    });
    assertValid(s4Result, "Stage 4");
    const s4 = await captureStage(
      "Stage 4 Reload + Offline Edit V3",
      s4Start,
      s4Result,
    );
    if (!disablePersistentCache) {
      expect(s4.openLog).toContain("hit=true");
      expect(s4.openLog).toContain("state=cached");
      expect(s4.savedLog).toContain("had_new_data=true");
      expect(s4.savedLog).toContain("skipped_write=false");
      expect(s4Result.activeSlotFile).toBe("slot-a.bin");
      expect(s4Result.manifestGeneration).toBe(3);
    }
    expect(s4Result.hasV3Marker).toBe(true);
    expect(s4Result.hasV2Marker).toBe(false);

    console.log(
      `[CACHE SUMMARY ${tier.id}]`,
      JSON.stringify({
        tier: tier.id,
        title: tier.title,
        persistentCaching: !disablePersistentCache,
        sourceFileCount,
        lucideIconCount: tier.lucideIconCount,
        installMs,
        stages: summaries,
      }),
    );

    const fatalConsoleMessages = consoleMessages.filter((message) =>
      FATAL_CONSOLE_PATTERNS.some((pattern) => pattern.test(message)),
    );
    expect(fatalConsoleMessages).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
}

test("persistent cache controls, version cleanup, dual-slot recovery, and dev sharing", async ({
  page,
}) => {
  test.setTimeout(10 * 60 * 1000);
  const simple = createSimpleTier();
  const consoleMessages = collectConsoleMessages(page);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  await page.goto("/?e2eEmptyProject=1");
  await waitForProjectReady(page);
  await cleanProjectRoot(page);
  await writeProjectFilesAndInstall(page, simple);

  // 1. Default OFF: omitting persistentCaching must NOT create .turbopack/.cache/turbopack
  const defaultRes = await runBuildAndInspect(page, {});
  expect(defaultRes.fatalIssues).toEqual([]);
  expect(defaultRes.cacheVersions).toEqual([]);
  expect(defaultRes.hasV1Marker).toBe(true);

  // 2. Inject stale version dir and enable persistentCaching via dedicated switch
  await page.evaluate(async () => {
    const project = (window as any).project;
    await project.mkdir(".turbopack/.cache/turbopack/0.0.0-stale", { recursive: true });
    await project.writeFile(
      ".turbopack/.cache/turbopack/0.0.0-stale/slot-a.bin",
      new Uint8Array([1, 2, 3, 4]),
    );
  });

  const c1Start = consoleMessages.length;
  const c1 = await runBuildAndInspect(page, { persistentCaching: true });
  const c1Open = await waitForConsoleMatch(
    consoleMessages,
    OPEN_LOG_PATTERN,
    c1Start,
    15 * 1000,
  );
  expect(c1.fatalIssues).toEqual([]);
  expect(c1Open).toContain("hit=false");
  expect(c1.cacheVersions).toHaveLength(1);
  expect(c1.cacheVersions).not.toContain("0.0.0-stale");
  expect(c1.cacheMagic).toBe("UTOO_WASM_CACHE2");
  expect(c1.slotFiles).toEqual(["slot-a.bin"]);

  // 3. cleanup: true only clears in-memory compiler instances, preserving OPFS persistent cache
  const c2Start = consoleMessages.length;
  const c2 = await runBuildAndInspect(page, {
    persistentCaching: true,
    cleanup: true,
  });
  const c2Open = await waitForConsoleMatch(
    consoleMessages,
    OPEN_LOG_PATTERN,
    c2Start,
    15 * 1000,
  );
  expect(c2.fatalIssues).toEqual([]);
  expect(c2Open).toContain("hit=true");
  expect(c2Open).toContain("state=cached");
  expect(c2.hasV1Marker).toBe(true);

  // 4a. Failed cold build with ignorePersistentCache: true must preserve the previous valid cache
  const originalTarget = await page.evaluate(async (filePath) => {
    return (await (window as any).project.readFile(filePath, "utf8")) as string;
  }, simple.editTargetFile);
  await page.evaluate(async (filePath) => {
    await (window as any).project.writeFile(filePath, "export const broken = (", "utf8");
  }, simple.editTargetFile);
  const failedIgnoreRes = await runBuildAndInspect(page, {
    persistentCaching: true,
    ignorePersistentCache: true,
  });
  expect(failedIgnoreRes.fatalIssues.length).toBeGreaterThan(0);
  expect(failedIgnoreRes.slotFiles).toEqual(["slot-a.bin"]);
  expect(failedIgnoreRes.manifestGeneration).toBe(1);

  // Restore source and reload: old valid cache must still be intact and usable
  await page.evaluate(
    async ({ filePath, content }) => {
      await (window as any).project.writeFile(filePath, content, "utf8");
    },
    { filePath: simple.editTargetFile, content: originalTarget },
  );
  await page.reload();
  await waitForProjectReady(page);
  const preservedStart = consoleMessages.length;
  const preserved = await runBuildAndInspect(page, { persistentCaching: true });
  const preservedOpen = await waitForConsoleMatch(
    consoleMessages,
    OPEN_LOG_PATTERN,
    preservedStart,
    15 * 1000,
  );
  expect(preserved.fatalIssues).toEqual([]);
  expect(preservedOpen).toContain("hit=true");
  expect(preservedOpen).toContain("state=cached");
  expect(preserved.activeSlotFile).toBe("slot-a.bin");
  expect(preserved.manifestGeneration).toBe(1);

  // 4b. Successful ignorePersistentCache: true bypasses old cache and atomically swaps to next slot
  const c3Start = consoleMessages.length;
  const c3 = await runBuildAndInspect(page, {
    persistentCaching: true,
    ignorePersistentCache: true,
  });
  const c3Open = await waitForConsoleMatch(
    consoleMessages,
    OPEN_LOG_PATTERN,
    c3Start,
    15 * 1000,
  );
  const c3Warn = await waitForConsoleMatch(
    consoleMessages,
    INVALIDATED_WARN_PATTERN,
    c3Start,
    15 * 1000,
  );
  expect(c3.fatalIssues).toEqual([]);
  expect(c3Open).toContain("hit=false");
  expect(c3Open).toContain("state=invalidated");
  expect(c3Warn).toContain("user request");
  expect(c3.slotFiles).toEqual(["slot-b.bin"]);
  expect(c3.activeSlotFile).toBe("slot-b.bin");
  expect(c3.manifestGeneration).toBe(2);

  // 5. Corrupt manifest.json while keeping valid slot -> slot-scan recovery hits and self-heals manifest
  await page.evaluate(async (version) => {
    const project = (window as any).project;
    await project.writeFile(
      `.turbopack/.cache/turbopack/${version}/manifest.json`,
      "{corrupt-json",
      "utf8",
    );
  }, c3.cacheVersion);
  await page.reload();
  await waitForProjectReady(page);
  const c4Start = consoleMessages.length;
  const c4 = await runBuildAndInspect(page, { persistentCaching: true });
  const c4Open = await waitForConsoleMatch(
    consoleMessages,
    OPEN_LOG_PATTERN,
    c4Start,
    15 * 1000,
  );
  expect(c4.fatalIssues).toEqual([]);
  expect(c4Open).toContain("hit=true");
  expect(c4Open).toContain("state=cached");
  const healedManifest = await page.evaluate(async (version) => {
    const raw = (await (window as any).project.readFile(
      `.turbopack/.cache/turbopack/${version}/manifest.json`,
      "utf8",
    )) as string;
    return JSON.parse(raw) as { activeSlot: string; generation: number; checksum: string };
  }, c4.cacheVersion);
  expect(healedManifest.activeSlot).toBe("b");
  expect(healedManifest.generation).toBe(2);
  expect(healedManifest.checksum).toMatch(/^[0-9a-f]{16}$/);

  // 6. Corrupt ALL slots -> UNREADABLE warning, cold fallback, rebuild valid cache
  await page.evaluate(async ({ version, slotFile }) => {
    const project = (window as any).project;
    await project.writeFile(
      `.turbopack/.cache/turbopack/${version}/${slotFile}`,
      new Uint8Array([0xde, 0xad, 0xbe, 0xef, 1, 2, 3]),
    );
  }, { version: c4.cacheVersion, slotFile: c4.activeSlotFile });
  await page.reload();
  await waitForProjectReady(page);
  const c5Start = consoleMessages.length;
  const c5 = await runBuildAndInspect(page, { persistentCaching: true });
  const c5Open = await waitForConsoleMatch(
    consoleMessages,
    OPEN_LOG_PATTERN,
    c5Start,
    15 * 1000,
  );
  const c5Warn = await waitForConsoleMatch(
    consoleMessages,
    INVALIDATED_WARN_PATTERN,
    c5Start,
    15 * 1000,
  );
  expect(c5.fatalIssues).toEqual([]);
  expect(c5Open).toContain("hit=false");
  expect(c5Open).toContain("state=invalidated");
  expect(c5Warn).toContain("could not be read");
  expect(c5.cacheMagic).toBe("UTOO_WASM_CACHE2");

  // 7. config.persistentCaching: true enables caching, and options.persistentCaching: false overrides it off
  await page.reload();
  await waitForProjectReady(page);
  const cfgOnStart = consoleMessages.length;
  const cfgOn = await runBuildAndInspect(page, {
    configPersistentCaching: true,
    cleanup: true,
  });
  const cfgOnOpen = await waitForConsoleMatch(
    consoleMessages,
    OPEN_LOG_PATTERN,
    cfgOnStart,
    15 * 1000,
  );
  expect(cfgOn.fatalIssues).toEqual([]);
  expect(cfgOnOpen).toContain("hit=true");

  const overrideOffStart = consoleMessages.length;
  const overrideOff = await runBuildAndInspect(page, {
    configPersistentCaching: true,
    persistentCaching: false,
    cleanup: true,
  });
  expect(overrideOff.fatalIssues).toEqual([]);
  expect(
    consoleMessages.slice(overrideOffStart).some((m) => OPEN_LOG_PATTERN.test(m)),
  ).toBe(false);

  // 8. mode: "development" works with persistentCaching
  const devModeRes = await runBuildAndInspect(page, {
    persistentCaching: true,
    mode: "development",
    outputPath: ".poc-mode-dev",
  });
  expect(devModeRes.fatalIssues).toEqual([]);
  expect(devModeRes.hasV1Marker).toBe(true);

  // 9. Concurrent dual build() stays isolated and does not corrupt persistent cache
  const concurrentResults = await page.evaluate(async () => {
    const project = (window as any).project;
    const makeCfg = (outDir: string) => ({
      entry: [{ import: "./src/index.tsx", name: "index" }],
      output: { path: outDir, publicPath: `/preview/${outDir}`, clean: true },
      nodePolyFill: true,
    });
    const [r1, r2] = await Promise.all([
      project.build({ persistentCaching: true, config: makeCfg(".poc-conc-a") }),
      project.build({ persistentCaching: true, config: makeCfg(".poc-conc-b") }),
    ]);
    return [r1?.issues ?? [], r2?.issues ?? []];
  });
  for (const issues of concurrentResults) {
    const fatal = (issues as Array<{ severity?: string }>).filter(
      (i) => i.severity === "error" || i.severity === "fatal" || i.severity === "bug",
    );
    expect(fatal).toEqual([]);
  }

  // 10. dev() shares persistent cache with build(), emits onUpdate before debounced persist, and flushes on close()
  await page.reload();
  await waitForProjectReady(page);
  const dev1Start = consoleMessages.length;
  await page.evaluate(async () => {
    const project = (window as any).project;
    let startPromise: Promise<{ close: () => Promise<void> }>;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) reject(new Error("dev1 initial build timed out"));
      }, 60_000);
      startPromise = project.dev({
        persistentCaching: true,
        config: {
          entry: [{ import: "./src/index.tsx", name: "index" }],
          output: {
            path: ".poc-dev-dist",
            publicPath: "/preview/.poc-dev-dist",
            clean: true,
          },
          nodePolyFill: true,
        },
        onUpdate: (res: { issues?: Array<{ severity?: string }> }) => {
          const fatal = (res.issues ?? []).filter(
            (i) => i.severity === "error" || i.severity === "fatal",
          );
          if (fatal.length > 0) {
            clearTimeout(timer);
            settled = true;
            reject(new Error(`dev1 fatal issues: ${JSON.stringify(fatal)}`));
            return;
          }
          if (!settled) {
            clearTimeout(timer);
            settled = true;
            resolve();
          }
        },
      });
      startPromise.catch((err: unknown) => {
        clearTimeout(timer);
        if (!settled) reject(err);
      });
    });
    const session = await startPromise!;
    (window as any).__activeDevSession = session;
  });
  const savedBeforeClose = consoleMessages
    .slice(dev1Start)
    .some((m) => SAVED_LOG_PATTERN.test(m));
  expect(savedBeforeClose).toBe(false);
  const dev1Open = await waitForConsoleMatch(
    consoleMessages,
    OPEN_LOG_PATTERN,
    dev1Start,
    15 * 1000,
  );
  await waitForConsoleMatch(
    consoleMessages,
    DEV_BUILD_LOG_PATTERN,
    dev1Start,
    15 * 1000,
  );
  expect(dev1Open).toContain("hit=true");
  expect(dev1Open).toContain("state=cached");
  await page.evaluate(async () => {
    await (window as any).__activeDevSession?.close();
  });
  await waitForConsoleMatch(
    consoleMessages,
    SAVED_LOG_PATTERN,
    dev1Start,
    15 * 1000,
  );

  // Edit source while dev() is NOT running (after reload), then reopen dev(), verify cache hit + new marker + flush on close()
  await page.reload();
  await waitForProjectReady(page);
  await replaceMarkerInFile(page, simple.editTargetFile, MARKER_V1, MARKER_DEV_V4);
  const dev2Start = consoleMessages.length;
  await page.evaluate(async () => {
    const project = (window as any).project;
    let sessionRef: { close: () => Promise<void> } | undefined;
    const startPromise = project.dev({
      persistentCaching: true,
      config: {
        entry: [{ import: "./src/index.tsx", name: "index" }],
        output: {
          path: ".poc-dev-dist",
          publicPath: "/preview/.poc-dev-dist",
          clean: true,
        },
        nodePolyFill: true,
      },
      onUpdate: (res: { issues?: Array<{ severity?: string }> }) => {
        const fatal = (res.issues ?? []).filter(
          (i) => i.severity === "error" || i.severity === "fatal",
        );
        if (fatal.length > 0) {
          (window as any).__dev2Reject?.(
            new Error(`dev2 fatal issues: ${JSON.stringify(fatal)}`),
          );
          return;
        }
        (window as any).__dev2Resolve?.();
      },
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("dev2 build timed out")), 60_000);
      (window as any).__dev2Resolve = () => {
        clearTimeout(timer);
        resolve();
      };
      (window as any).__dev2Reject = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      startPromise
        .then((s: { close: () => Promise<void> }) => {
          sessionRef = s;
        })
        .catch((err: unknown) => {
          clearTimeout(timer);
          reject(err);
        });
    });
    sessionRef ??= await startPromise;
    await sessionRef?.close();
  });
  const dev2Open = await waitForConsoleMatch(
    consoleMessages,
    OPEN_LOG_PATTERN,
    dev2Start,
    15 * 1000,
  );
  await waitForConsoleMatch(
    consoleMessages,
    SAVED_LOG_PATTERN,
    dev2Start,
    15 * 1000,
  );
  expect(dev2Open).toContain("hit=true");
  const dev2Dist = await readDistAndCache(page, [], ".poc-dev-dist");
  expect(dev2Dist.hasDevV4Marker).toBe(true);
  expect(dev2Dist.hasV1Marker).toBe(false);
  expect(dev2Dist.slotFiles).toEqual([dev2Dist.activeSlotFile]);

  const fatalConsoleMessages = consoleMessages.filter(
    (message) =>
      // Exclude the intentional syntax error triggered in step 4a to verify failed cold builds
      // preserve the previous valid cache slot.
      !(
        message.includes("CounterCard.tsx") &&
        message.includes("export const broken = (")
      ) &&
      FATAL_CONSOLE_PATTERNS.some((pattern) => pattern.test(message)),
  );
  expect(fatalConsoleMessages).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test("nested cache options report onSave and budget-exceeded details in build() and dev()", async ({
  page,
}) => {
  test.setTimeout(5 * 60 * 1000);
  const simple = createSimpleTier();
  const consoleMessages = collectConsoleMessages(page);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  await page.goto("/?e2eEmptyProject=1");
  await waitForProjectReady(page);
  await cleanProjectRoot(page);
  await writeProjectFilesAndInstall(page, simple);

  // 1. Check both budgets, including the serialized result crossing the Worker boundary.
  const [raw, compressed] = await page.evaluate(async () => {
    const project = (window as any).project;
    const config = {
      entry: [{ import: "./src/index.tsx", name: "index" }],
      output: {
        path: ".cache-api-dist",
        publicPath: "/preview/.cache-api-dist",
        clean: true,
      },
      nodePolyFill: true,
    };
    const raw = await project.build({
      config,
      cache: { enabled: true, maxRawBytes: 64 },
    });
    const compressed = await project.build({
      config,
      persistentCaching: false,
      cache: { enabled: true, maxCompressedBytes: 64 },
    });
    return [raw.persistentCacheStats, compressed.persistentCacheStats];
  });
  for (const stats of [raw, compressed]) {
    expect(stats.saveStatus).toBe("budget-exceeded");
    expect(stats.attemptedRawBytes).toBeGreaterThan(64);
    expect(stats.budgetLimitBytes).toBe(64);
    expect(stats.saveReason).toContain("exceeds limit");
  }
  expect(raw.attemptedCompressedBytes).toBeUndefined();
  expect(compressed.attemptedCompressedBytes).toBeGreaterThan(64);

  // 2. dev() with cache.onSave receives written stats.
  const devWritten = await page.evaluate(async () => {
    const project = (window as any).project;
    const events: any[] = [];
    let resolveSave!: () => void;
    const saveDone = new Promise<void>((resolve) => {
      resolveSave = resolve;
    });
    const session = await project.dev({
      cache: {
        enabled: true,
        onSave: (event: any) => {
          events.push(event);
          resolveSave();
        },
      },
      config: {
        entry: [{ import: "./src/index.tsx", name: "index" }],
        output: {
          path: ".cache-api-dev-written",
          publicPath: "/preview/.cache-api-dev-written",
          clean: true,
        },
        nodePolyFill: true,
      },
    });
    await Promise.race([
      saveDone,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("dev written onSave timed out")), 30_000),
      ),
    ]);
    await session.close();
    return events;
  });
  expect(devWritten.length).toBeGreaterThanOrEqual(1);
  expect(devWritten[0].saveStatus).toBe("written");
  expect(devWritten[0].savedRawBytes).toBeGreaterThan(0);
  expect(devWritten[0].savedCompressedBytes).toBeGreaterThan(0);
  expect(["a", "b"]).toContain(devWritten[0].slot);
  expect(devWritten[0].generation).toBeGreaterThanOrEqual(1);

  // 3. dev() with tiny maxRawBytes fires onSave with budget-exceeded and reports it on next onUpdate.
  const devBudgetResult = await page.evaluate(async (targetFile: string) => {
    const project = (window as any).project;
    const saveEvents: any[] = [];
    const updateStats: any[] = [];
    let resolveSave!: () => void;
    const firstSave = new Promise<void>((resolve) => {
      resolveSave = resolve;
    });
    let resolveUpdate!: () => void;
    let seenFirstUpdate = false;
    const secondUpdate = new Promise<void>((resolve) => {
      resolveUpdate = resolve;
    });

    const session = await project.dev({
      cache: {
        enabled: true,
        ignore: true,
        maxRawBytes: 64,
        onSave: (event: any) => {
          saveEvents.push(event);
          resolveSave();
        },
      },
      config: {
        entry: [{ import: "./src/index.tsx", name: "index" }],
        output: {
          path: ".cache-api-dev-budget",
          publicPath: "/preview/.cache-api-dev-budget",
          clean: true,
        },
        nodePolyFill: true,
      },
      onUpdate: (res: any) => {
        updateStats.push(res.persistentCacheStats);
        if (seenFirstUpdate) {
          resolveUpdate();
        }
        seenFirstUpdate = true;
      },
    });

    await Promise.race([
      firstSave,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("dev budget onSave timed out")), 30_000),
      ),
    ]);

    const prevContent = await project.readFile(targetFile, "utf8");
    await project.writeFile(
      targetFile,
      `${prevContent}\n// trigger second dev update\n`,
      "utf8",
    );

    await Promise.race([
      secondUpdate,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("second dev onUpdate timed out")), 30_000),
      ),
    ]);

    // Wait past the 1500ms debounce window to verify the open budget circuit
    // does not re-schedule a redundant `onSave` event after the second edit.
    await new Promise((resolve) => setTimeout(resolve, 2_000));

    await session.close();
    return { saveEvents, updateStats };
  }, simple.editTargetFile);

  expect(devBudgetResult.saveEvents).toHaveLength(1);
  expect(devBudgetResult.saveEvents[0].saveStatus).toBe("budget-exceeded");
  expect(devBudgetResult.saveEvents[0].attemptedRawBytes).toBeGreaterThan(64);
  expect(devBudgetResult.saveEvents[0].budgetLimitBytes).toBe(64);
  expect(devBudgetResult.saveEvents[0].saveReason).toContain("exceeds limit");
  expect(devBudgetResult.updateStats.length).toBeGreaterThanOrEqual(2);
  expect(devBudgetResult.updateStats[1]?.saveStatus).toBe("budget-exceeded");
  expect(devBudgetResult.updateStats[1]?.attemptedRawBytes).toBeGreaterThan(64);
  expect(devBudgetResult.updateStats[1]?.budgetLimitBytes).toBe(64);

  const fatalConsoleMessages = consoleMessages.filter((message) =>
    FATAL_CONSOLE_PATTERNS.some((pattern) => pattern.test(message)),
  );
  expect(fatalConsoleMessages).toEqual([]);
  expect(pageErrors).toEqual([]);
});
