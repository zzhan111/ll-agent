import { useCallback, useState } from "react";
import type { TaskRef } from "../types";
import { TAB_IDS, type TabId } from "../components/Tabs";

/** Selected task + tab live in the query string (`?task=finance:ap-123&tab=memory`) so states are linkable. */
function read(): { task: TaskRef | null; tab: TabId } {
  const q = new URLSearchParams(location.search);
  const raw = q.get("task");
  const i = raw?.indexOf(":") ?? -1;
  const task = raw && i > 0 ? { domain: raw.slice(0, i), taskId: raw.slice(i + 1) } : null;
  const t = q.get("tab") as TabId | null;
  return { task, tab: t && TAB_IDS.includes(t) ? t : "approvals" };
}

function write(task: TaskRef | null, tab: TabId) {
  const q = new URLSearchParams(location.search);
  if (task) q.set("task", `${task.domain}:${task.taskId}`);
  else q.delete("task");
  q.set("tab", tab);
  history.replaceState(null, "", `${location.pathname}?${q.toString()}`);
}

export function useUrlState() {
  const [state, setState] = useState(read);
  const setTask = useCallback((task: TaskRef | null) => {
    setState((s) => {
      write(task, s.tab);
      return { ...s, task };
    });
  }, []);
  const setTab = useCallback((tab: TabId) => {
    setState((s) => {
      write(s.task, tab);
      return { ...s, tab };
    });
  }, []);
  return { task: state.task, tab: state.tab, setTask, setTab };
}
