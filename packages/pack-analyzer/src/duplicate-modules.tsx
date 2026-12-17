import useSWR from "swr";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { formatBytes } from "@/lib/utils";

type DuplicateModule = {
  module: string;
  id: number | string;
  files: string[];
  entries: string[];
  size: number;
  duplicate_bytes: number;
};

async function fetchDuplicates(url: string): Promise<DuplicateModule[] | null> {
  const response = await fetch(url);
  // Reports generated before duplicate tracking have no additional data file.
  if (response.status === 404) return null;
  if (!response.ok) throw new Error("Could not load duplicate modules.");
  const rows = await response.json();
  if (
    !Array.isArray(rows) ||
    rows.some(
      (row) =>
        typeof row?.module !== "string" ||
        (typeof row.id !== "number" && typeof row.id !== "string") ||
        !Array.isArray(row.files) ||
        !row.files.every((file: unknown) => typeof file === "string") ||
        !Array.isArray(row.entries) ||
        !row.entries.every((entry: unknown) => typeof entry === "string") ||
        !Number.isSafeInteger(row.size) ||
        row.size < 0 ||
        !Number.isSafeInteger(row.duplicate_bytes) ||
        row.duplicate_bytes < 0,
    )
  ) {
    throw new Error("Invalid duplicate module data.");
  }
  return rows.sort((a, b) => b.duplicate_bytes - a.duplicate_bytes);
}

export function DuplicateModules({ url }: { url: string }) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">
          Duplicate JS
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] grid-rows-[auto_minmax(0,1fr)] sm:max-w-[min(60rem,95vw)]">
        <DialogHeader className="pr-6">
          <DialogTitle>Duplicate JavaScript modules</DialogTitle>
          <DialogDescription>
            Across all client entries, each copy after the first in a distinct
            file adds to the estimated uncompressed bytes. Expand a module to
            see its files and entries.
          </DialogDescription>
        </DialogHeader>
        <DuplicateTable url={url} />
      </DialogContent>
    </Dialog>
  );
}

// DialogContent mounts its children only when opened.
function DuplicateTable({ url }: { url: string }) {
  const { data: rows, error } = useSWR(url, fetchDuplicates, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    revalidateIfStale: false,
    shouldRetryOnError: false,
  });
  if (error) return <p role="alert">Could not load duplicate module data.</p>;
  if (rows === undefined) return <p role="status">Loading modules…</p>;
  if (rows === null) return <p>This report has no duplicate module data.</p>;
  if (rows.length === 0) return <p>No duplicate JavaScript modules found.</p>;
  const total = rows.reduce((sum, row) => sum + row.duplicate_bytes, 0);
  return (
    <div className="min-w-0 overflow-auto">
      <table className="w-full min-w-[36rem] text-right text-sm tabular-nums">
        <caption className="pb-3 text-left font-medium">
          {formatBytes(total)} estimated duplicate bytes
        </caption>
        <thead className="sticky top-0 bg-background text-xs text-muted-foreground">
          <tr className="border-b [&>th]:p-2">
            <th className="text-left">Module</th>
            <th>Files</th>
            <th>Entries</th>
            <th className="whitespace-nowrap">Per copy</th>
            <th className="whitespace-nowrap" aria-sort="descending">
              Duplicate bytes
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr
              key={JSON.stringify([row.module, row.id, row.files[0]])}
              className="border-b align-top [&>td]:p-2"
            >
              <td className="break-all text-left">
                <details>
                  <summary className="cursor-pointer font-mono text-xs leading-5">
                    {row.module}
                  </summary>
                  <dl className="mt-2 grid gap-1 rounded bg-muted p-3 text-xs [&>dt]:font-medium [&>dd]:whitespace-pre-line [&>dd]:font-mono">
                    <dt>Module ID</dt>
                    <dd>{row.id}</dd>
                    <dt>Output files</dt>
                    <dd>{row.files.join("\n")}</dd>
                    <dt>Client entries</dt>
                    <dd>{row.entries.join("\n")}</dd>
                  </dl>
                </details>
              </td>
              <td>{row.files.length}</td>
              <td>{row.entries.length}</td>
              <td className="whitespace-nowrap">{formatBytes(row.size)}</td>
              <td className="whitespace-nowrap font-medium">
                {formatBytes(row.duplicate_bytes)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
