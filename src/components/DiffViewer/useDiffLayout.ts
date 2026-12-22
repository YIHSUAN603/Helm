import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ParsedDiff } from "../../diff/parseUnifiedDiff";
import { layoutRows } from "./layoutRows";

export const MAX_RENDERED_LINES = 2000;

export function jumpHunk(body: HTMLElement | null, dir: 1 | -1) {
  if (!body) return;
  const margin = 8;
  const bodyTop = body.getBoundingClientRect().top;
  const tops = Array.from(body.querySelectorAll<HTMLElement>(".diff-hunk")).map(
    (el) => el.getBoundingClientRect().top - bodyTop + body.scrollTop - margin,
  );
  // Allow for rounding so the current hunk doesn't count as still ahead.
  const dest = dir === 1
    ? tops.find((y) => y > body.scrollTop + 1)
    : tops.reverse().find((y) => y < body.scrollTop - 1);
  if (dest !== undefined) body.scrollTo({ top: Math.max(0, dest) });
}

// Keep just the last reading position across close/reopen, never file data.
let lastPosition: { key: string; top: number; left: number } | undefined;

export function useDiffLayout(key: string, parsed?: ParsedDiff) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(() => window.matchMedia("(min-width: 1000px)").matches);
  const [preference, setSplit] = useState<boolean>();
  const [expanded, setExpanded] = useState<string>();
  const split = preference ?? wide;
  const showAll = expanded === key;
  const ready = !!parsed && !parsed.binary;

  useEffect(() => {
    const query = window.matchMedia("(min-width: 1000px)");
    const update = () => setWide(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!ready || !body) return;
    if (lastPosition?.key === key) body.scrollTo(lastPosition.left, lastPosition.top);
    return () => {
      lastPosition = { key, top: body.scrollTop, left: body.scrollLeft };
    };
  }, [key, ready]);

  const { rows, capped } = useMemo(
    () => layoutRows(parsed?.hunks ?? [], split, showAll ? Infinity : MAX_RENDERED_LINES),
    [parsed, split, showAll],
  );
  return { bodyRef, split, setSplit, rows, capped, showAll: () => setExpanded(key) };
}
